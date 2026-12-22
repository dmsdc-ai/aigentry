// E06 — the reader behind `aigentry context select` (verb word provisional).
//
// It turns a project's stored items into the `context` op's payload, asks the local
// engine once, and reports the op's own answer together with what nobody observed.
//
// The one rule it exists to keep: an absent fact is never upgraded. The op packs an
// item whose `visibility` key is missing (the permission check runs only when the key
// is present, and the same shape holds for `revoked` and `generation`), so this reader
// marks such an item `permission_not_observed` in its own answer rather than inheriting
// "included". It is not allowed to be more confident than its input was.
//
// Nothing here writes: no cache, no temp file, no store. An interrupted selection
// therefore cannot leave a partial result behind for anyone else to read.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** The provider manifest is read from beside the items document. Named once, here. */
export const PROVIDER_MANIFEST = 'provider.json';

/** The field in that manifest that carries the provider's context limit. */
export const LIMIT_FIELD = 'context_limit_tokens';

/** The op this reader asks. Deliberately the only one. */
export const OP = 'context';

/** Every refusal word this reader can produce, namespaced, named once. */
export const REFUSALS = Object.freeze([
  'context_select/limit_not_observed',
  'context_select/items_not_observed',
  'context_select/project_not_stated',
  'context_select/role_not_stated',
  'context_select/items_in_argv',
  'context_select/estimate_presented_as_billing',
  // Two beyond the spec's list, because the hostile item cases have no honest word
  // in it: an estimate that is not a usable count, and an item too large to pack.
  'context_select/item_estimate_unusable',
  'context_select/item_too_large'
]);

/** How a per-item permission fact can read. An absent fact gets its own word. */
export const PERMISSION = Object.freeze({
  OBSERVED_PERMITTED: 'observed_permitted',
  OBSERVED_WITHHELD: 'observed_withheld',
  NOT_OBSERVED: 'permission_not_observed'
});

/** The three facts the op treats as absent-means-fine. Each must be observed to be used. */
export const SCOPE_FACTS = Object.freeze(['visibility', 'revoked', 'generation']);

/** An item body never reaches a message: only ids and fact names do. */
export class SelectRefused extends Error {
  constructor(refusal, detail = {}) {
    super(refusal);
    this.name = 'SelectRefused';
    this.refusal = refusal;
    this.detail = detail;
  }
}

/** The largest item text this verb will hand to the op, in bytes. */
export const MAX_ITEM_BYTES = 1024 * 1024;

/**
 * Read the items document. Unreadable, not an object, or without the scope it must
 * carry => refused: never an empty item set, which would read as "nothing to pack".
 * @returns {{doc:object, revision:string, bytes:number}}
 */
export function readItems(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new SelectRefused('context_select/items_not_observed', { fact: 'items_file' });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SelectRefused('context_select/items_not_observed', { fact: 'items_json' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SelectRefused('context_select/items_not_observed', { fact: 'items_document' });
  }
  if (!Array.isArray(parsed.items)) {
    throw new SelectRefused('context_select/items_not_observed', { fact: 'items_array' });
  }
  for (const fact of ['project', 'owner']) {
    if (typeof parsed[fact] !== 'string' || parsed[fact] === '') {
      throw new SelectRefused('context_select/items_not_observed', { fact: `items_${fact}` });
    }
  }
  // The revision of this attempt's input, fixed here: the document's own revision when
  // it states one, and the digest of the bytes that were read either way.
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
  const stated = typeof parsed.revision === 'string' && parsed.revision !== '' ? parsed.revision : null;
  return {
    doc: parsed,
    revision: stated === null ? `sha256:${digest}` : `${stated}+sha256:${digest}`,
    bytes: Buffer.byteLength(text)
  };
}

/**
 * The provider's context limit, read from the manifest beside the items document.
 * It is never guessed and never taken from the caller: a stated `--limit` is a
 * stated number, and a verb that packed long originals on one would be sending
 * them on a figure nobody observed.
 * @returns {{observed:boolean, limit:number|null, reason:string|null}}
 */
export function readProviderLimit(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, PROVIDER_MANIFEST), 'utf8');
  } catch {
    return { observed: false, limit: null, reason: 'manifest_unreadable' };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { observed: false, limit: null, reason: 'manifest_unparsable' };
  }
  const value = manifest && typeof manifest === 'object' ? manifest[LIMIT_FIELD] : undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { observed: false, limit: null, reason: 'limit_absent' };
  }
  return { observed: true, limit: value, reason: null };
}

/**
 * What was actually observed about one item's scope facts.
 * A key that is absent — or null, which the op treats the same way — is `not_observed`.
 * @returns {{id:string, notObserved:string[], permission:string}}
 */
export function observeItem(raw) {
  const id = raw && typeof raw.id === 'string' ? raw.id : '';
  const notObserved = SCOPE_FACTS.filter(
    (fact) => !raw || raw[fact] === undefined || raw[fact] === null
  );
  let permission;
  if (notObserved.includes('visibility')) permission = PERMISSION.NOT_OBSERVED;
  else if (raw.visibility === 'permitted') permission = PERMISSION.OBSERVED_PERMITTED;
  else permission = PERMISSION.OBSERVED_WITHHELD;
  return { id, notObserved, permission };
}

/** An item this verb will not hand on, with the reason named and no body quoted. */
export function checkItem(raw) {
  const est = raw ? raw.estimated_tokens : undefined;
  if (!Number.isSafeInteger(est) || est < 0) {
    throw new SelectRefused('context_select/item_estimate_unusable', { id: raw && raw.id });
  }
  const text = raw && typeof raw.text === 'string' ? raw.text : '';
  if (Buffer.byteLength(text) > MAX_ITEM_BYTES) {
    throw new SelectRefused('context_select/item_too_large', { id: raw && raw.id });
  }
}


/**
 * Ask the local engine once. The engine is the fixed package-local build the CLI
 * route already uses, reached through the same no-symlink assertion; the digest
 * handed to the client is computed from those same bytes, so it is an integrity
 * check on the read, not a claim that anybody vouched for them.
 */
export async function askContext({ payload, metaRoot, run }) {
  // Each specifier is written as one expression rather than built by a helper:
  // a URL held in a variable is invisible to the packaging walk, which then
  // cannot see that this module reaches the two adapter files and reports the
  // edge as unresolvable. Same import, same path, same behaviour.
  const { assertUnlinkedPath, enginePath } =
    await import(pathToFileURL(path.join(metaRoot, 'runtime', 'adapter', 'cli.mjs')).href);
  const { requestBatch } =
    await import(pathToFileURL(path.join(metaRoot, 'runtime', 'adapter', 'client.mjs')).href);
  await assertUnlinkedPath(metaRoot);
  const file = enginePath(metaRoot);
  const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const artifact = { path: file, platform: process.platform, arch: process.arch, sha256 };
  const { settlements } = await requestBatch({
    artifact,
    cwd: metaRoot,
    requests: [{ version: 1, id: '1', op: OP, payload }],
    ...(run ? { run } : {})
  });
  const settlement = settlements[0];
  if (!settlement || settlement.status !== 'ok') {
    const status = settlement ? settlement.status : 'missing';
    throw new SelectRefused('context_select/items_not_observed', {
      fact: status === 'error' ? `engine_${settlement.error}` : `engine_${status}`
    });
  }
  return JSON.parse(settlement.resultText);
}

/** The verb's own exit codes, named once. */
export const EXIT = Object.freeze({ OK: 0, USAGE: 2, REFUSED: 4, INCONCLUSIVE: 7 });

/**
 * Select a context for one attempt and say, per item, on what ground it is in it.
 *
 * @param {object} q
 * @param {string} q.itemsFile   the staged items document, read-only
 * @param {string} q.project     stated by the caller, never observed
 * @param {string} q.role        stated by the caller, never observed
 * @param {number|null} q.statedLimit  `--limit N`: recorded, never used as the budget
 * @param {string} q.metaRoot    the package root holding the engine
 * @returns {Promise<object>} the answer, including its own exit code
 */
export async function selectContext(q) {
  const { itemsFile, project, role, statedLimit = null, task = '', metaRoot, run } = q;
  const stated = { project, role, limit_tokens: statedLimit, note: 'stated by the caller; not observed' };
  const { doc, revision } = readItems(itemsFile);
  for (const raw of doc.items) checkItem(raw);

  const limit = readProviderLimit(path.dirname(itemsFile));
  if (!limit.observed) {
    // The limit is not known, so the originals are not sent. The
    // convenient implementation picks a default; this one answers instead.
    return answer({
      state: 'refused',
      exit: EXIT.REFUSED,
      refusals: ['context_select/limit_not_observed'],
      revision,
      stated,
      observed: { limit: null, limit_reason: limit.reason },
      included: [],
      excluded: [],
      estimate: null
    });
  }

  const observed = new Map(doc.items.map((raw) => [raw.id, observeItem(raw)]));
  const result = await askContext({
    metaRoot,
    run,
    payload: {
      project: doc.project,
      owner: doc.owner,
      task: task || doc.task || '',
      current_generation: doc.current_generation ?? 0,
      budget_tokens: limit.limit,
      items: doc.items
    }
  });
  return fromOp({ result, observed, revision, stated, limit });
}

/** The answer shape. One place, so no caller invents a field. */
function answer(parts) {
  return {
    schema: 'aigentry.context-select/v1',
    verb: 'context select',
    provisional: true,
    provisional_note: 'the verb word is provisional and may be renamed',
    read_only: true,
    state: parts.state,
    exit: parts.exit,
    refusals: parts.refusals,
    input_revision: parts.revision,
    stated: parts.stated,
    observed: parts.observed,
    included: parts.included,
    excluded: parts.excluded,
    estimate: parts.estimate
  };
}

/**
 * The op's answer, plus what nobody observed. An item the op packed whose permission
 * fact was never observed is reported as such and makes the whole answer
 * inconclusive: the verb does not present it as permitted.
 *
 * When the open engine fix lands — an absent `visibility` becoming its own exclusion
 * reason — such an item arrives in `excluded` with the op's own reason instead, this
 * list is empty, and the answer is `selected` again.
 */
function fromOp({ result, observed, revision, stated, limit }) {
  const unobserved = [];
  const included = (result.included || []).map((inc) => {
    const seen = observed.get(inc.id) || { notObserved: SCOPE_FACTS.slice(), permission: PERMISSION.NOT_OBSERVED };
    if (seen.permission === PERMISSION.NOT_OBSERVED || seen.notObserved.length > 0) unobserved.push(inc.id);
    return {
      id: inc.id,
      ground: inc.reason,
      order: inc.order,
      relevance: inc.relevance,
      estimated_tokens: inc.estimated_tokens,
      permission: seen.permission,
      facts_not_observed: seen.notObserved
    };
  });
  // An excluded item carries this reader's own reading of its permission fact too:
  // the op's ground says why it is out, and this says what was actually observed.
  const excluded = (result.excluded || []).map((ex) => {
    const seen = observed.get(ex.id);
    return { id: ex.id, ground: ex.reason, permission: seen ? seen.permission : PERMISSION.NOT_OBSERVED };
  });
  const estimate = {
    total_estimated_tokens: result.estimate ? result.estimate.total_estimated_tokens : null,
    basis: result.estimate ? result.estimate.basis : null,
    is_estimate: true,
    is_billing: false,
    note: 'an estimate, never a billing figure'
  };
  return answer({
    state: unobserved.length > 0 ? 'inconclusive' : 'selected',
    exit: unobserved.length > 0 ? EXIT.INCONCLUSIVE : EXIT.OK,
    refusals: [],
    revision,
    stated,
    observed: { limit: limit.limit, op_status: result.status, items_with_unobserved_facts: unobserved },
    included,
    excluded,
    estimate
  });
}
