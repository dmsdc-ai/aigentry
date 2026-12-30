/**
 * modules/knowledge/append.mjs — storing a memory, once.
 *
 * The write path already exists: `importer.mjs` opens the store
 * (`openKnowledgeStore:55`) and upserts records (`upsertRecords:130`), and
 * `mapping.mjs` derives a deterministic change id. What did not exist is the
 * one rule the requirement states and the importer cannot enforce by itself:
 *
 *   > 동일 프로필의 변경을 직렬 처리한다. id 생략 생성 요청은 응답 유실 시
 *   > 자동 반복하지 않는다.
 *
 * An append with **no caller-supplied id** whose answer was lost must not be
 * retried automatically, or one memory is stored twice. This module is that
 * rule, in front of `upsertRecords`. It writes through the importer's store
 * only, owns no state of its own, and decides no policy.
 *
 * It does NOT read or search memories (a reader does that), does not decide
 * the storage policy (that verdict is an input here), and makes no claim
 * about a real Brain profile: a synthetic one is used for now.
 */
import { openKnowledgeStore, upsertRecords } from './importer.mjs';
import { randomUUID } from 'node:crypto';

import { changeIdFor } from './mapping.mjs';

/**
 * EVERY PROVISIONAL PUBLIC NAME OF THIS UNIT LIVES HERE AND NOWHERE ELSE.
 * Verbs, fields and refusal codes are the user's decision before any release.
 */
export const PROVISIONAL = Object.freeze({
  verb: 'memory',
  subverb: 'append',
  /** The store's namespace for a memory. Both are closed sets the store owns:
   *  `store.mjs:128` SOURCES and `:129` KINDS. A memory is a `note` in the
   *  `current` namespace and carries its category IN THE BODY — `category` is
   *  not, and cannot be, the record `kind`. */
  source: 'current',
  kind: 'note',
  bodyFields: Object.freeze(['category', 'content', 'source', 'confidence', 'tags']),
});

/** Refusals, namespaced. A closed set of fixed words: no path, no content and
 *  no caller text ever appears in one (`privacy.mjs` applies). */
export const REFUSALS = Object.freeze({
  retryRequiresId: 'memory_append/retry_requires_id',
  policyNotObserved: 'memory_append/policy_not_observed',
  scopeRefused: 'memory_append/scope_refused',
  storeUnavailable: 'memory_append/store_unavailable',
  invalidRequest: 'memory_append/invalid_request',
});

/**
 * The exit code each answer carries, in the entry's own `EXIT_FOR` shape.
 *
 * The code is part of the answer, not a detail of whoever prints it. A script
 * reads `$?`: a refusal printed with a 0 is a success for a write that did not
 * happen, and the held answer below is the EXPECTED one until the storage
 * policy can be observed — so it must never read as a stored append.
 *
 * **0 is reserved for an append that is in the store.** A replay is such an
 * append: the entry is there, written by the attempt whose answer was lost.
 * Codes are the entry's own closed set (`lib/registry.js` `EXIT`): 1 failed,
 * 2 usage, 4 refused, 7 inconclusive.
 */
export const EXIT_FOR = Object.freeze({
  /** created, updated or a replay of either: the memory is in the store. */
  stored: 0,
  /** The verdict was never read, so whether this may be stored is UNKNOWN —
   *  7, not 4: nothing refused it. */
  held: 7,
  /** A verdict that was read and said no. */
  refused: 4,
  /** The retry named no entry, so there is no ground to check and nothing was
   *  written. The request as made is refused; what the earlier attempt did
   *  stays unknown, which is what the answer's own `outcome` says. */
  retryRequiresId: 4,
  /** Fail closed: the store could not be opened, so nothing is known about it. */
  storeUnavailable: 1,
  /** The caller's request could not be read at all. */
  invalidRequest: 2,
  /** A planned write is not a write (`--dry-run`). Non-zero by the rule above;
   *  7 is the closest word in the entry's closed set, and this is the one row
   *  the entry owner may want to argue with. */
  planned: 7,
  byRefusal: Object.freeze({
    'memory_append/policy_not_observed': 7,
    'memory_append/scope_refused': 4,
    'memory_append/retry_requires_id': 4,
    'memory_append/store_unavailable': 1,
    'memory_append/invalid_request': 2,
  }),
});

/**
 * One answer's exit code. Nothing is guessed: an answer carrying a refusal
 * this module does not know is NOT reported as a success.
 *
 * @param {object} answer what {@link appendMemory} returned
 * @returns {number} exit code
 */
export function exitFor(answer) {
  if (answer.refusal !== undefined) {
    const known = EXIT_FOR.byRefusal[answer.refusal];
    return known === undefined ? EXIT_FOR.storeUnavailable : known;
  }
  if (answer.planned === true) return EXIT_FOR.planned;
  return answer.stored === true || answer.replay === true
    ? EXIT_FOR.stored
    : EXIT_FOR.storeUnavailable;
}

/** The record this append writes, in the importer's own record shape. */
function recordFor(request) {
  const body = {};
  for (const field of PROVISIONAL.bodyFields) {
    // Absent stays absent: nothing is defaulted into a value the caller did
    // not say (case 7).
    if (request[field] !== undefined) body[field] = request[field];
  }
  return {
    source: PROVISIONAL.source,
    kind: PROVISIONAL.kind,
    id: request.id,
    body,
    withheld: [],
    links: [],
  };
}

/**
 * Append one memory.
 *
 * @param {object} call
 * @param {string} call.data      the private data directory; the store lives under it
 * @param {object} call.request   category, content, source, and optional id/confidence/tags/scope
 * @param {object} call.policy    the storage-protection verdict, as observed
 */
export async function appendMemory({ data, request, policy, retryOf, dryRun = false, onPhase = () => {} }) {
  // A caller repeating an attempt whose answer it
  // never received must say WHICH entry it means. Without an id there is no
  // ground to check against — "확인할 유일한 근거가 없으면" — so the attempt is
  // left UNKNOWN and no new entry is made. This is neither a success nor
  // "observed absent": nothing was looked at, because nothing could be.
  if (retryOf !== undefined && request.id === undefined) {
    return {
      stored: false,
      outcome: 'unknown',
      refusal: REFUSALS.retryRequiresId,
      requires: 'id',
      records: countRecords(data),
    };
  }

  // The storage-policy check PRECEDES the write, and that verdict
  // is the authority; nothing is re-decided here. A verdict nobody observed is
  // its own answer: the write is HELD, which is neither a success nor the same
  // as a verdict that was read and said no. (A key nobody looked for must not
  // read as confirmed protection — so `not_observed` must never pass through
  // here.)
  const verdict = policyAnswer(policy);
  if (verdict !== undefined) {
    return { stored: false, outcome: verdict.outcome, refusal: verdict.refusal, records: countRecords(data) };
  }

  // Everything that touches the store runs inside the profile's own queue.
  return serialise(data, async () => {
    onPhase('open');
    // A store that cannot be opened is a refusal, never an exception carrying
    // the path it failed on. `privacy.mjs` is the rule: a refusal names no
    // path, no content and no caller text — only what happened.
    let store;
    try {
      store = openKnowledgeStore(data);
    } catch {
      return { stored: false, outcome: 'refused', refusal: REFUSALS.storeUnavailable, records: 0 };
    }
    // An id the caller did not supply is MINTED here and handed back as the
    // attempt's only evidence. It is deliberately not derived from the content:
    // two genuinely different memories may read alike, and content-addressing
    // would merge them silently — the opposite defect to the one that rule names.
    const minted = request.id === undefined ? mintId() : undefined;
    const record = recordFor(minted === undefined ? request : { ...request, id: minted });
    onPhase('write');
    // `dryRun` is the importer's own (`upsertRecords:130`): it classifies and
    // writes nothing. It is carried, not reimplemented.
    const outcomes = await upsertRecords(store, [record], { dryRun });
    onPhase('done');
    return answerFor(outcomes[0], record, store, minted, dryRun);
  });
}

/**
 * What the storage-policy verdict says, or `undefined` when the write may proceed.
 *
 * Three answers that must stay three:
 *   * observed and permitting            -> `undefined`, the write proceeds
 *   * observed and refusing              -> `scope_refused`, nothing stored
 *   * absent, unread, or `observed:false` -> `policy_not_observed`, HELD
 *
 * The third is the one this tranche keeps finding collapsed into the first.
 * `{ allowed: true }` without `observed: true` is **not** a permission: nobody
 * said they looked.
 */
function policyAnswer(policy) {
  if (policy === null || typeof policy !== 'object' || policy.observed !== true) {
    return { outcome: 'held', refusal: REFUSALS.policyNotObserved };
  }
  if (policy.allowed !== true) {
    return { outcome: 'refused', refusal: REFUSALS.scopeRefused };
  }
  return undefined;
}

/**
 * One tail per profile, so changes to a profile run one at a time
 * (동일 프로필의 변경을 직렬 처리한다). The second caller WAITS; it is
 * never refused for being second and its phases never interleave with the
 * first's.
 *
 * The profile is the data directory: that is what "one profile" means to this
 * module, and nothing here invents a profile identity of its own.
 *
 * **Stated limit.** This serialises the callers inside ONE process. Two
 * processes are excluded by the store's own writer discipline, not by this map,
 * and this unit proves nothing about that.
 */
const TAILS = new Map();

function serialise(profile, work) {
  const previous = TAILS.get(profile) ?? Promise.resolve();
  // Settled either way: one caller's refusal must not strand the queue.
  const mine = previous.then(work, work);
  TAILS.set(profile, mine.then(() => {}, () => {}));
  return mine;
}

/** A fresh memory id. Slug-shaped, so the store accepts it as canonical
 *  (`store.mjs:134 SLUG_ID`) without anything being rewritten. */
function mintId() {
  return `memory-${randomUUID().replace(/-/g, '')}`;
}

/** The store's record count, read without opening a store that may not exist:
 *  a refusal must not create one. */
function countRecords(data) {
  try {
    return openKnowledgeStore(data).snapshot().records.length;
  } catch {
    return 0;
  }
}

/**
 * The importer's outcome, rendered as this unit's answer.
 *
 * `unchanged` and a store receipt marked `duplicate` are the same fact seen
 * from two places: **this exact change is already stored**. It is reported as a
 * replay and never as a creation — a replay that reads as a creation is how one
 * memory becomes two in a caller's count.
 */
function answerFor(outcome, record, store, minted, dryRun = false) {
  const replay = outcome.outcome === 'unchanged' || outcome.duplicate === true;
  const wrote = outcome.outcome === 'created' || outcome.outcome === 'updated';
  return {
    // A planned write is not a write. `stored` stays false for a dry run even
    // though the classification says `created`.
    stored: wrote && !dryRun,
    ...(dryRun ? { planned: true } : {}),
    outcome: outcome.outcome,
    replay,
    entry: { id: record.id, body: record.body, revision: outcome.revision },
    // The attempt's evidence. When the id was minted here this is the ONLY
    // ground a later attempt can name, which is exactly why a retry without it
    // is refused rather than repeated.
    attempt: { id: record.id, minted: minted !== undefined },
    records: store.snapshot().records.length,
  };
}

/** Keep the verdict parameter honest while it is still unused by Green 1. */
void REFUSALS;
void changeIdFor;
