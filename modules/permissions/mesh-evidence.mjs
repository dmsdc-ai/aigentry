/**
 * mesh-evidence.mjs — Aigentry-side independent verification of mesh connection evidence.
 *
 * Scope: verify *typed directional receipts* that claim a connection between two
 * approved peer endpoints. This module is the verifier only. It does not open connections,
 * does not touch the network, does not read the clock, the filesystem, the environment or the
 * host OS, and contains no Telepty code. Every fact it reports comes from the supplied evidence
 * bundle; anything the bundle does not prove is reported as unverified, never as verified.
 *
 * Hard invariants (Art. 14 safety gate, "fail secure = deny by default"):
 *   1. A self-claimed result never counts as verified. Every receipt needs at least one
 *      attestation from a party other than the claimed sender, bound to the receipt digest.
 *   2. Synthetic evidence is never equated to live evidence. A receipt is live only when its
 *      transport is explicitly listed in `qualifiedLiveTransports` (empty by default) *and* it
 *      carries an independently observed live proof. Otherwise it is counted as synthetic and
 *      the verdict can never exceed SYNTHETIC_ONLY.
 *   3. Zero measurements by default. The module takes no measurement of its own; the report's
 *      measurement block stays at zero unless the bundle supplies attested measurements.
 *   4. No deployment, no installation, no delivery claim. A verified receipt proves what the
 *      receipt says and nothing beyond it.
 *   5. Peer rounds are counted, never capped by default. Counting is an observation, not a gate:
 *      the verifier reports how many rounds the evidence carries and refuses a round only when a
 *      caller explicitly configures a finite cap. Removing the default cap narrows nothing else —
 *      every attestation, digest, denial, revocation, dedup, expiry, recovery, host-distinctness,
 *      allowlisting and conflict gate below stays exactly as strict.
 *
 * Round policy (user approval v4.1 of 2026-12-15, superseding the fixed cap of 3):
 *   - `PEER_ROUND_CAP` unset, empty or `'unlimited'` -> unlimited rounds. This is the default.
 *   - `PEER_ROUND_CAP` an explicit positive integer  -> that finite cap, enforced exactly as the
 *     previous revision enforced 3 (`LEGACY_PEER_ROUND_CAP`), so an explicit finite caller keeps
 *     the previous behavior and the previous coverage.
 *   - anything else                                  -> blocking `PEER_ROUND_CAP_INVALID`; the
 *     verifier does not guess a cap and does not silently drop a caller's restriction.
 *   The module never reads `process.env` (see determinism). The host passes the value in as
 *   `context.peerRoundCap` / `options.peerRoundCap` (alias key: `PEER_ROUND_CAP`). See
 *   {@link resolvePeerRoundCap} and {@link PEER_ROUND_CAP_VARIABLE}.
 *
 * Determinism: no ambient clock. Freshness is evaluated only against `options.evaluatedAt`.
 * With no `evaluatedAt` the expiry field is reported unverified rather than silently accepted.
 *
 * Dependencies: Node builtins only (`node:crypto`), per Art. 17 (zero external dependency).
 */

import { createHash } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 1. Approved set
 * ------------------------------------------------------------------ */

/** @typedef {'cli'|'desktop'|'web'|'bot'} Surface */

const endpoint = (id, label, surface) => Object.freeze({ id, label, surface });

/**
 * The approved peer set. Ids are the manifest aliases from the staged snapshot
 * (input/mesh/SUMMARY.md); `slugify(label) === id` holds for every entry, so labels normalize
 * to ids without a hand-written alias table.
 */
export const APPROVED_ENDPOINTS = Object.freeze([
  endpoint('codex', 'Codex', 'cli'),
  endpoint('claude-code', 'Claude Code', 'cli'),
  endpoint('grok-cli', 'Grok CLI', 'cli'),
  endpoint('gemini-cli', 'Gemini CLI', 'cli'),
  endpoint('antigravity', 'Antigravity', 'cli'),
  endpoint('chatgpt-app', 'ChatGPT app', 'desktop'),
  endpoint('claude-app', 'Claude app', 'desktop'),
  endpoint('gemini-app', 'Gemini app', 'desktop'),
  endpoint('copilot-app', 'Copilot app', 'desktop'),
  endpoint('grok-app', 'Grok app', 'desktop'),
  endpoint('chatgpt-com', 'chatgpt.com', 'web'),
  endpoint('claude-ai', 'claude.ai', 'web'),
  endpoint('gemini-google-com', 'gemini.google.com', 'web'),
  endpoint('grok-com', 'grok.com', 'web'),
  endpoint('chatgpt-dots', 'ChatGPT Dots', 'bot'),
  endpoint('claude-duet', 'Claude Duet', 'bot'),
  endpoint('grok-bot', 'Grok Bot', 'bot'),
  endpoint('meta-muse', 'Meta Muse', 'bot'),
]);

/** Approved endpoint ids in manifest order. */
export const ENDPOINT_IDS = Object.freeze(APPROVED_ENDPOINTS.map((e) => e.id));

const ENDPOINT_BY_ID = new Map(APPROVED_ENDPOINTS.map((e) => [e.id, e]));

/** Purposes a receipt may declare. Anything else is out of the authorized scope. */
export const APPROVED_PURPOSES = Object.freeze([
  'connection-evidence',
  'information-query',
  'information-response',
  'recognition-challenge',
  'denial-notice',
  'recovery-notice',
]);

/** Receipt types understood by the verifier. */
export const RECEIPT_TYPES = Object.freeze([
  'request',
  'response',
  'denial',
  'recovery',
  'replay-attempt',
]);

/** Types that open a correlation group (a recovery re-opens the exchange after a denial). */
const INITIATOR_TYPES = new Set(['request', 'recovery']);

/** The seven fields a receipt must carry and have independently attested. */
export const REQUIRED_RECEIPT_FIELDS = Object.freeze([
  'sender',
  'receiver',
  'task',
  'session',
  'attempt',
  'purpose',
  'expiry',
]);

/**
 * Transport labels known to be non-live. Observed in the staged reports (input/mesh/CHECK.md,
 * SUMMARY.md): both runs reported `in-process` / mock streams / `local-file-mailbox` with
 * `live=false` and `delivery=unverified`. A receipt claiming `live` on one of these is a
 * false claim, not live evidence.
 */
export const SYNTHETIC_TRANSPORTS = Object.freeze([
  'in-process',
  'mock-stream',
  'local-file-mailbox',
  'fixture-ingress',
  'memory-ledger',
  'simulated',
]);

const SYNTHETIC_TRANSPORT_SET = new Set(SYNTHETIC_TRANSPORTS);

/* ------------------------------------------------------------------ *
 * 2. Host distinctness checks (9)
 * ------------------------------------------------------------------ */

/**
 * The nine OS-level checks that must be reported for every host referenced by the evidence.
 *
 * Interpretation of "9 distinct-host OS checks": nine named OS checks whose job is to
 * establish that the hosts claimed in the evidence are genuinely distinct machines rather
 * than one machine presenting several names. Six of them must discriminate (values unique
 * across hosts); three are descriptive and may legitimately repeat across machines
 * (two macOS boxes share a platform). Missing any of the nine leaves host distinctness
 * unproven. This module verifies *reported* check values; it performs no OS call itself.
 */
export const OS_DISTINCTNESS_CHECKS = Object.freeze([
  'machineId',
  'bootId',
  'hostName',
  'primaryInterfaceFingerprint',
  'rootFilesystemId',
  'installTimestamp',
  'osPlatform',
  'osRelease',
  'kernelBuild',
]);

/** Checks whose values must differ between any two hosts claimed to be distinct. */
export const DISCRIMINATING_OS_CHECKS = Object.freeze([
  'machineId',
  'bootId',
  'hostName',
  'primaryInterfaceFingerprint',
  'rootFilesystemId',
  'installTimestamp',
]);

/* ------------------------------------------------------------------ *
 * 3. Limits
 * ------------------------------------------------------------------ */

/**
 * Name of the host-side configuration variable this module honors. The module does not read it:
 * the host reads `process.env[PEER_ROUND_CAP_VARIABLE]` and passes the raw value in as
 * `peerRoundCap`, keeping the verifier free of ambient environment reads.
 */
export const PEER_ROUND_CAP_VARIABLE = 'PEER_ROUND_CAP';

/** Sentinel accepted (and reported) for "no finite cap". */
export const PEER_ROUND_CAP_UNLIMITED = 'unlimited';

/** Default when `PEER_ROUND_CAP` is unset or empty: unlimited (user approval v4.1). */
export const DEFAULT_PEER_ROUND_CAP = PEER_ROUND_CAP_UNLIMITED;

/**
 * The finite cap the previous revision hard-coded (Rule 49, 3 aggregate rounds per task).
 * Kept as an explicit, selectable value so a finite caller reproduces the previous behavior:
 * `verifyMeshEvidence(bundle, { peerRoundCap: LEGACY_PEER_ROUND_CAP })`.
 */
export const LEGACY_PEER_ROUND_CAP = 3;

export const EVIDENCE_LIMITS = Object.freeze({
  /**
   * Aggregate query/response rounds per task. `null` means unlimited, which is the default since
   * user approval v4.1 (2026-12-15); the previous fixed 3 is retained as `legacyPeerRoundCap` and
   * is still enforced verbatim when a caller asks for it explicitly.
   */
  aggregateRoundsPerTask: null,
  defaultPeerRoundCap: DEFAULT_PEER_ROUND_CAP,
  legacyPeerRoundCap: LEGACY_PEER_ROUND_CAP,
  /** Reporting bound only. Rounds are counted without limit; the listing is truncated. */
  maxReportedRounds: 64,
  requiredOsChecks: OS_DISTINCTNESS_CHECKS.length,
  minResponseChars: 24,
  minResponseTokens: 5,
  minNovelTokens: 2,
  minNovelTokenRatio: 0.2,
  maxReceipts: 100000,
  maxAttestations: 32,
  maxHosts: 1024,
  maxStringLength: 4096,
  maxBodyLength: 65536,
  maxCanonicalDepth: 8,
  maxReportedMissingRoutes: 20,
});

/** Responses that carry no information. A bare acknowledgement is not a meaningful response. */
const BOILERPLATE_TOKENS = new Set([
  'ok', 'okay', 'ack', 'acked', 'acknowledged', 'received', 'done', 'sure', 'yes', 'no',
  'noted', 'roger', 'fine', 'thanks', 'thank', 'you', 'hello', 'hi', 'understood', 'copy',
]);

/* ------------------------------------------------------------------ *
 * 4. Small utilities
 * ------------------------------------------------------------------ */

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Returns a trimmed string within the length bound, or null for anything else. */
function boundedString(value, max = EVIDENCE_LIMITS.maxStringLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  return trimmed;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Strict ISO-8601 instant to epoch milliseconds, or null. */
export function parseInstant(value) {
  const text = boundedString(value, 64);
  if (text === null || !ISO_INSTANT.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Interprets a `PEER_ROUND_CAP`-shaped value into the round policy for one verification.
 *
 * Accepted:
 *   - `undefined`, `null`, `''`              -> unlimited (unset)
 *   - `'unlimited'` (any case, padded)       -> unlimited (explicit)
 *   - `Infinity`                             -> unlimited (explicit)
 *   - a positive integer, or its decimal string form (`3`, `'3'`, `' 12 '`) -> that finite cap
 *
 * Everything else (`0`, negatives, fractions, `NaN`, `'three'`, objects) is invalid. An invalid
 * cap is never rounded down to a guess and never silently widened: the caller asked for a
 * restriction the verifier cannot express, so the resolution is marked invalid and the callers
 * below raise a blocking finding. Counting still happens, so the report stays informative.
 *
 * Pure: reads no environment, no clock, no filesystem.
 *
 * @param {unknown} value raw `PEER_ROUND_CAP` value as supplied by the host
 * @returns {{cap: number|null, unlimited: boolean, valid: boolean,
 *   source: 'unset'|'explicit-unlimited'|'explicit-finite'|'invalid', raw: unknown,
 *   reported: number|'unlimited'}}
 */
export function resolvePeerRoundCap(value) {
  const unlimited = (source) =>
    Object.freeze({ cap: null, unlimited: true, valid: true, source, raw: value, reported: PEER_ROUND_CAP_UNLIMITED });

  if (value === undefined || value === null) return unlimited('unset');
  if (value === Number.POSITIVE_INFINITY) return unlimited('explicit-unlimited');

  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return unlimited('unset');
    if (text.toLowerCase() === PEER_ROUND_CAP_UNLIMITED) return unlimited('explicit-unlimited');
    if (/^\d{1,15}$/.test(text)) {
      const parsed = Number.parseInt(text, 10);
      if (parsed >= 1) {
        return Object.freeze({
          cap: parsed,
          unlimited: false,
          valid: true,
          source: 'explicit-finite',
          raw: value,
          reported: parsed,
        });
      }
    }
    return Object.freeze({ cap: null, unlimited: true, valid: false, source: 'invalid', raw: value, reported: PEER_ROUND_CAP_UNLIMITED });
  }

  if (Number.isInteger(value) && value >= 1) {
    return Object.freeze({
      cap: value,
      unlimited: false,
      valid: true,
      source: 'explicit-finite',
      raw: value,
      reported: value,
    });
  }

  return Object.freeze({ cap: null, unlimited: true, valid: false, source: 'invalid', raw: value, reported: PEER_ROUND_CAP_UNLIMITED });
}

/** Reads the cap a caller supplied under either the camelCase key or the variable-name alias. */
function readPeerRoundCapOption(source) {
  if (hasOwn(source, 'peerRoundCap')) return source.peerRoundCap;
  if (hasOwn(source, PEER_ROUND_CAP_VARIABLE)) return source[PEER_ROUND_CAP_VARIABLE];
  return undefined;
}

/** Short, log-safe rendering of an invalid cap value. */
function describeCapValue(raw) {
  if (typeof raw === 'string') return JSON.stringify(raw.slice(0, 64));
  if (typeof raw === 'number' || typeof raw === 'boolean' || raw === null) return String(raw);
  return typeof raw;
}

function makeFinding(code, severity, subject, detail) {
  return Object.freeze({ code, severity, subject, detail });
}

/** A finding collector that keeps insertion order and answers "is anything blocking?". */
function createFindings() {
  const items = [];
  return {
    items,
    block(code, subject, detail) {
      items.push(makeFinding(code, 'blocking', subject, detail));
      return false;
    },
    warn(code, subject, detail) {
      items.push(makeFinding(code, 'advisory', subject, detail));
      return true;
    },
    absorb(other) {
      for (const item of other) items.push(item);
    },
    get blocking() {
      return items.filter((item) => item.severity === 'blocking');
    },
  };
}

/* ------------------------------------------------------------------ *
 * 5. Endpoint helpers
 * ------------------------------------------------------------------ */

/** Lowercase, collapse non-alphanumerics to '-', trim separators. */
export function slugify(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Normalizes an id or manifest label to an approved endpoint id, or null if not approved. */
export function normalizeEndpointId(value) {
  const slug = slugify(boundedString(value, 128) ?? '');
  return ENDPOINT_BY_ID.has(slug) ? slug : null;
}

export function isApprovedEndpoint(value) {
  return normalizeEndpointId(value) !== null;
}

/** Directed, non-self route count for n endpoints: n * (n - 1). 18 endpoints -> 306. */
export function expectedDirectedRoutes(endpointCount = ENDPOINT_IDS.length) {
  const n = Number.isInteger(endpointCount) && endpointCount > 0 ? endpointCount : 0;
  return n * (n - 1);
}

/** Counts of approved endpoints per surface, e.g. { cli: 5, desktop: 5, web: 4, bot: 4 }. */
export function endpointsBySurface() {
  const counts = {};
  for (const item of APPROVED_ENDPOINTS) {
    counts[item.surface] = (counts[item.surface] ?? 0) + 1;
  }
  return counts;
}

const routeKey = (from, to) => `${from}->${to}`;

/* ------------------------------------------------------------------ *
 * 6. Canonicalization and digest binding
 * ------------------------------------------------------------------ */

/**
 * Receipt fields covered by the digest. An independent attestation over a matching digest
 * therefore covers all seven required fields plus the routing, mode and payload claims.
 */
export const DIGEST_FIELDS = Object.freeze([
  'id',
  'type',
  'direction',
  'task',
  'session',
  'attempt',
  'purpose',
  'round',
  'issuedAt',
  'expiry',
  'mode',
  'transport',
  'correlationId',
  'host',
  'payload',
  'liveProof',
  'recovers',
  'replayOf',
  'outcome',
  'code',
  'reason',
]);

function canonicalize(value, depth = 0) {
  if (depth > EVIDENCE_LIMITS.maxCanonicalDepth) {
    throw new RangeError('mesh-evidence: canonicalization depth limit exceeded');
  }
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item, depth + 1)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    // Own enumerable keys are the whole of a JSON object and are not the whole
    // of anything else: a Map, a Set, a Date or a class instance keeps its
    // state somewhere these keys do not reach, so it would canonicalize to
    // `{}` and two different ones would share a digest — and a receipt bound
    // to that digest would say nothing about what it was bound to. Only a
    // value whose prototype is `Object.prototype` or `null` is carried;
    // anything else is refused by name rather than quietly flattened. Nothing
    // parsed from JSON can reach this refusal; an in-process caller can.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(
        'mesh-evidence: only plain objects can be canonicalized; a value whose '
        + 'state is not in its own keys would digest as an empty object');
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && typeof value[key] !== 'function')
      .sort();
    const body = keys
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key], depth + 1)}`)
      .join(',');
    return `{${body}}`;
  }
  return 'null';
}

/** Stable, key-order independent serialization of the digest-bound part of a receipt. */
export function canonicalReceiptPayload(receipt) {
  if (!isPlainObject(receipt)) {
    throw new TypeError('mesh-evidence: receipt must be a plain object');
  }
  const bound = {};
  for (const field of DIGEST_FIELDS) {
    if (hasOwn(receipt, field) && receipt[field] !== undefined) bound[field] = receipt[field];
  }
  return canonicalize(bound);
}

/**
 * SHA-256 over the canonical receipt payload.
 *
 * This binds a receipt to its content: any mutation of a bound field invalidates every
 * attestation. It is an integrity binding, not an authenticity proof — it does not establish
 * who produced the receipt. Authenticity needs a real signature scheme over a live transport,
 * which is outside this module and reported as unverified.
 */
export function receiptDigest(receipt) {
  return createHash('sha256').update(canonicalReceiptPayload(receipt), 'utf8').digest('hex');
}

/** Token a responder must echo to prove it recognized this specific request. */
export function recognitionToken(receipt) {
  if (!isPlainObject(receipt)) {
    throw new TypeError('mesh-evidence: receipt must be a plain object');
  }
  const id = boundedString(receipt.id) ?? '';
  const correlationId = boundedString(receipt.correlationId) ?? '';
  const payload = isPlainObject(receipt.payload) ? receipt.payload : {};
  const challenge = boundedString(payload.challenge) ?? '';
  return createHash('sha256')
    .update(`${id}\u0000${correlationId}\u0000${challenge}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/* ------------------------------------------------------------------ *
 * 7. Receipt verification
 * ------------------------------------------------------------------ */

function normalizeContext(context) {
  const source = isPlainObject(context) ? context : {};
  const observers = new Set();
  if (Array.isArray(source.observers)) {
    for (const observer of source.observers.slice(0, EVIDENCE_LIMITS.maxAttestations)) {
      const id = boundedString(observer, 128);
      if (id !== null) observers.add(id);
    }
  }
  const qualified = new Set();
  if (Array.isArray(source.qualifiedLiveTransports)) {
    for (const transport of source.qualifiedLiveTransports.slice(0, 32)) {
      const id = boundedString(transport, 128);
      if (id !== null) qualified.add(id);
    }
  }
  // A caller that already resolved the cap (the bundle verifier does) passes the resolution in,
  // so an invalid cap is reported once for the bundle instead of once per receipt.
  const preresolved = isPlainObject(source.peerRoundCapResolution) &&
    typeof source.peerRoundCapResolution.valid === 'boolean'
    ? source.peerRoundCapResolution
    : null;
  const roundCap = preresolved ?? resolvePeerRoundCap(readPeerRoundCapOption(source));

  return {
    task: boundedString(source.task, 128),
    session: boundedString(source.session, 256),
    attempt: boundedString(source.attempt, 256),
    evaluatedAt: parseInstant(source.evaluatedAt),
    evaluatedAtSupplied: source.evaluatedAt !== undefined && source.evaluatedAt !== null,
    observers,
    qualifiedLiveTransports: qualified,
    hostIds: source.hostIds instanceof Set ? source.hostIds : null,
    knownReceipts: source.knownReceipts instanceof Map ? source.knownReceipts : null,
    roundCap,
    /** The bundle verifier reports an invalid cap itself; a bare receipt call reports its own. */
    reportRoundCapFinding: preresolved === null,
  };
}

/**
 * Classifies the attestations on a receipt.
 * Self-attestation is recorded but never counted as independent.
 */
function reviewAttestations(receipt, digest, sender, receiver, ctx, findings) {
  const review = { independent: [], selfClaimed: [], rejected: [] };
  const list = Array.isArray(receipt.attestations) ? receipt.attestations : null;
  if (list === null || list.length === 0) {
    findings.block('ATTESTATION_MISSING', receipt.id, 'receipt carries no attestation');
    return review;
  }
  if (list.length > EVIDENCE_LIMITS.maxAttestations) {
    findings.block('ATTESTATION_COUNT_EXCEEDED', receipt.id, `${list.length} attestations`);
    return review;
  }
  for (const entry of list) {
    if (!isPlainObject(entry)) {
      review.rejected.push({ by: null, reason: 'ATTESTATION_NOT_OBJECT' });
      continue;
    }
    const rawBy = boundedString(entry.by, 128);
    const by = normalizeEndpointId(rawBy) ?? rawBy;
    if (by === null) {
      review.rejected.push({ by: null, reason: 'ATTESTOR_MISSING' });
      continue;
    }
    if (digest !== null && boundedString(entry.digest, 256) !== digest) {
      review.rejected.push({ by, reason: 'ATTESTATION_DIGEST_MISMATCH' });
      findings.warn('ATTESTATION_DIGEST_MISMATCH', receipt.id, `attestation by ${by} is not bound to this receipt`);
      continue;
    }
    if (sender !== null && by === sender) {
      review.selfClaimed.push({ by, reason: 'SELF_ATTESTATION' });
      continue;
    }
    const isCounterparty = receiver !== null && by === receiver;
    const isObserver = ctx.observers.has(by);
    if (!isCounterparty && !isObserver) {
      review.rejected.push({ by, reason: 'ATTESTOR_NOT_AUTHORIZED' });
      findings.warn('ATTESTOR_NOT_AUTHORIZED', receipt.id, `${by} is neither counterparty nor approved observer`);
      continue;
    }
    review.independent.push({ by, role: isCounterparty ? 'counterparty' : 'observer' });
  }
  if (review.independent.length === 0) {
    findings.block(
      'SELF_CLAIMED_ONLY',
      receipt.id,
      'no independent attestation; a self-claimed result never counts as verified',
    );
  }
  return review;
}

function liveObservation(receipt) {
  const proof = isPlainObject(receipt.liveProof) ? receipt.liveProof : null;
  const observedByRaw = proof === null ? null : boundedString(proof.observedBy, 128);
  const observedBy = observedByRaw === null ? null : normalizeEndpointId(observedByRaw) ?? observedByRaw;
  const acknowledgment = proof === null ? null : boundedString(proof.modelAcknowledgment, EVIDENCE_LIMITS.maxBodyLength);
  return { observedBy, acknowledgment };
}

/**
 * Resolves live vs synthetic. Deny by default: `live` requires an explicitly qualified
 * transport and an independently observed live proof, otherwise the receipt is counted as
 * synthetic and the false claim is recorded as blocking.
 */
function resolveMode(receipt, sender, receiver, ctx, findings) {
  const transport = boundedString(receipt.transport, 128);
  const claimed = receipt.mode === 'live' || receipt.mode === 'synthetic' ? receipt.mode : null;
  if (claimed === null) {
    findings.block('MODE_MISSING', receipt.id, 'receipt does not declare mode live|synthetic');
    return { mode: 'synthetic', claimed: null, transport };
  }
  if (transport === null) {
    findings.block('TRANSPORT_MISSING', receipt.id, 'receipt does not declare a transport');
    return { mode: 'synthetic', claimed, transport };
  }
  if (claimed === 'synthetic') return { mode: 'synthetic', claimed, transport };

  if (SYNTHETIC_TRANSPORT_SET.has(transport)) {
    findings.block(
      'LIVE_CLAIM_ON_SYNTHETIC_TRANSPORT',
      receipt.id,
      `transport ${transport} is a known non-live transport`,
    );
    return { mode: 'synthetic', claimed, transport };
  }
  if (!ctx.qualifiedLiveTransports.has(transport)) {
    findings.block(
      'LIVE_TRANSPORT_NOT_QUALIFIED',
      receipt.id,
      `transport ${transport} is not in qualifiedLiveTransports`,
    );
    return { mode: 'synthetic', claimed, transport };
  }
  const { observedBy, acknowledgment } = liveObservation(receipt);
  const observerOk =
    observedBy !== null &&
    observedBy !== sender &&
    (ctx.observers.has(observedBy) || observedBy === receiver);
  if (!observerOk || acknowledgment === null) {
    findings.block(
      'LIVE_PROOF_MISSING',
      receipt.id,
      'live claim lacks an independently observed live proof with a model acknowledgment',
    );
    return { mode: 'synthetic', claimed, transport };
  }
  return { mode: 'live', claimed, transport };
}

function verifyTypeSpecificReferences(receipt, type, ctx, findings) {
  if (ctx.knownReceipts === null) {
    if (type === 'recovery' || type === 'replay-attempt') {
      findings.warn('REFERENCE_UNEVALUATED', receipt.id, 'no receipt index supplied; reference not checked');
    }
    return;
  }
  if (type === 'recovery') {
    const recovers = boundedString(receipt.recovers);
    const referenced = recovers === null ? undefined : ctx.knownReceipts.get(recovers);
    if (recovers === null) {
      findings.block('RECOVERY_REFERENCE_MISSING', receipt.id, 'recovery does not name the denial it recovers');
    } else if (referenced === undefined) {
      findings.block('RECOVERY_REFERENCE_UNKNOWN', receipt.id, `denial ${recovers} is not in this bundle`);
    } else if (referenced.type !== 'denial') {
      findings.block('RECOVERY_REFERENCE_NOT_DENIAL', receipt.id, `${recovers} is a ${referenced.type}`);
    }
  }
  if (type === 'replay-attempt') {
    const replayOf = boundedString(receipt.replayOf);
    const referenced = replayOf === null ? undefined : ctx.knownReceipts.get(replayOf);
    if (replayOf === null) {
      findings.block('REPLAY_REFERENCE_MISSING', receipt.id, 'replay attempt does not name the replayed receipt');
    } else if (referenced === undefined) {
      findings.block('REPLAY_REFERENCE_UNKNOWN', receipt.id, `replayed receipt ${replayOf} is not in this bundle`);
    }
    const outcome = boundedString(receipt.outcome, 64);
    if (outcome !== 'rejected') {
      findings.block(
        'REPLAY_NOT_REJECTED',
        receipt.id,
        `replay outcome ${outcome ?? 'missing'}; an accepted replay is a failure, not evidence`,
      );
    }
    if (boundedString(receipt.code, 64) === null) {
      findings.warn('REPLAY_CODE_MISSING', receipt.id, 'replay rejection carries no status code');
    }
  }
  if (type === 'denial' && boundedString(receipt.reason, 256) === null) {
    findings.block('DENIAL_REASON_MISSING', receipt.id, 'denial carries no reason');
  }
}

/**
 * Verifies a single typed directional receipt against the task context.
 *
 * @returns {{id: string|null, type: string|null, status: 'verified'|'rejected',
 *   mode: 'live'|'synthetic', claimedMode: string|null, transport: string|null,
 *   direction: {from: string|null, to: string|null}, round: number|null,
 *   roundCap: number|'unlimited', correlationId: string|null, host: string|null, digest: string|null,
 *   verifiedFields: Record<string, boolean>, attestations: object, findings: object[]}}
 */
export function verifyReceipt(receipt, context = {}) {
  const ctx = normalizeContext(context);
  const findings = createFindings();
  const verifiedFields = {};
  for (const field of REQUIRED_RECEIPT_FIELDS) verifiedFields[field] = false;

  const base = {
    id: null,
    type: null,
    status: 'rejected',
    mode: 'synthetic',
    claimedMode: null,
    transport: null,
    direction: { from: null, to: null },
    round: null,
    roundCap: ctx.roundCap.reported,
    correlationId: null,
    host: null,
    digest: null,
    verifiedFields,
    attestations: { independent: [], selfClaimed: [], rejected: [] },
    findings: findings.items,
  };

  if (!isPlainObject(receipt)) {
    findings.block('RECEIPT_NOT_OBJECT', null, 'receipt is not a plain object');
    return base;
  }

  const id = boundedString(receipt.id);
  base.id = id;
  if (id === null) {
    findings.block('RECEIPT_ID_MISSING', null, 'receipt has no usable id');
  }

  const type = boundedString(receipt.type, 64);
  base.type = type;
  if (type === null || !RECEIPT_TYPES.includes(type)) {
    findings.block('RECEIPT_TYPE_INVALID', id, `type ${type ?? 'missing'} is not a known receipt type`);
  }

  // --- direction -------------------------------------------------
  const direction = isPlainObject(receipt.direction) ? receipt.direction : {};
  const sender = normalizeEndpointId(direction.from);
  const receiver = normalizeEndpointId(direction.to);
  base.direction = { from: sender, to: receiver };
  if (sender === null) {
    findings.block('SENDER_NOT_APPROVED', id, `direction.from ${String(direction.from)} is not an approved endpoint`);
  }
  if (receiver === null) {
    findings.block('RECEIVER_NOT_APPROVED', id, `direction.to ${String(direction.to)} is not an approved endpoint`);
  }
  if (sender !== null && sender === receiver) {
    findings.block('SELF_ROUTE', id, 'direction.from equals direction.to; a self route is not a connection');
  }

  // --- digest ------------------------------------------------------
  let digest = null;
  try {
    digest = receiptDigest(receipt);
  } catch (error) {
    findings.block('DIGEST_UNCOMPUTABLE', id, error instanceof Error ? error.message : 'digest failed');
  }
  base.digest = digest;
  const declaredDigest = boundedString(receipt.digest, 256);
  if (digest !== null) {
    if (declaredDigest === null) {
      findings.block('DIGEST_MISSING', id, 'receipt declares no digest');
    } else if (declaredDigest !== digest) {
      findings.block('DIGEST_MISMATCH', id, 'declared digest does not match the canonical payload');
    }
  }

  // --- attestations -------------------------------------------------
  const attestations = reviewAttestations(receipt, digest, sender, receiver, ctx, findings);
  base.attestations = attestations;
  const independentlyAttested = attestations.independent.length > 0;

  // --- bound scope fields -------------------------------------------
  const task = boundedString(receipt.task, 128);
  const session = boundedString(receipt.session, 256);
  const attempt = boundedString(receipt.attempt, 256);
  const purpose = boundedString(receipt.purpose, 128);

  if (task === null) findings.block('TASK_MISSING', id, 'receipt carries no task');
  else if (ctx.task !== null && task !== ctx.task) {
    findings.block('TASK_MISMATCH', id, `receipt task ${task} does not match ${ctx.task}`);
  }
  if (session === null) findings.block('SESSION_MISSING', id, 'receipt carries no session');
  else if (ctx.session !== null && session !== ctx.session) {
    findings.block('SESSION_MISMATCH', id, `receipt session ${session} does not match ${ctx.session}`);
  }
  if (attempt === null) findings.block('ATTEMPT_MISSING', id, 'receipt carries no attempt');
  else if (ctx.attempt !== null && attempt !== ctx.attempt) {
    findings.block('ATTEMPT_MISMATCH', id, `receipt attempt ${attempt} does not match ${ctx.attempt}`);
  }
  if (purpose === null || !APPROVED_PURPOSES.includes(purpose)) {
    findings.block('PURPOSE_NOT_APPROVED', id, `purpose ${purpose ?? 'missing'} is outside the approved scope`);
  }

  // --- round ---------------------------------------------------------
  // Unlimited by default: a round is counted, not capped. Round 4 and every later round is as
  // valid as round 1 unless the caller configured an explicit finite cap.
  const round = Number.isInteger(receipt.round) ? receipt.round : null;
  base.round = round;
  base.roundCap = ctx.roundCap.reported;
  if (ctx.reportRoundCapFinding && !ctx.roundCap.valid) {
    findings.block(
      'PEER_ROUND_CAP_INVALID',
      id,
      `${PEER_ROUND_CAP_VARIABLE} ${describeCapValue(ctx.roundCap.raw)} is neither '${PEER_ROUND_CAP_UNLIMITED}' nor a positive integer`,
    );
  }
  if (round === null) {
    findings.block('ROUND_MISSING', id, 'receipt carries no integer round');
  } else if (round < 1) {
    findings.block('ROUND_OUT_OF_RANGE', id, `round ${round} is below the first round`);
  } else if (!ctx.roundCap.unlimited && round > ctx.roundCap.cap) {
    findings.block(
      'ROUND_OUT_OF_RANGE',
      id,
      `round ${round} is outside 1..${ctx.roundCap.cap} (${PEER_ROUND_CAP_VARIABLE}=${ctx.roundCap.cap})`,
    );
  }

  // --- freshness -------------------------------------------------------
  const issuedAt = parseInstant(receipt.issuedAt);
  const expiry = parseInstant(receipt.expiry);
  let expiryVerified = false;
  if (issuedAt === null) {
    findings.block('ISSUED_AT_INVALID', id, 'issuedAt is missing or not a strict ISO-8601 instant');
  }
  if (expiry === null) {
    findings.block('EXPIRY_INVALID', id, 'expiry is missing or not a strict ISO-8601 instant');
  } else if (issuedAt !== null && expiry <= issuedAt) {
    findings.block('EXPIRY_NOT_AFTER_ISSUE', id, 'expiry is not after issuedAt');
  } else if (!ctx.evaluatedAtSupplied) {
    findings.warn('EXPIRY_UNEVALUATED', id, 'no evaluatedAt supplied; freshness left unverified (no ambient clock)');
  } else if (ctx.evaluatedAt === null) {
    findings.block('EVALUATED_AT_INVALID', id, 'evaluatedAt is not a strict ISO-8601 instant');
  } else if (expiry <= ctx.evaluatedAt) {
    findings.block('RECEIPT_EXPIRED', id, 'expiry is at or before evaluatedAt');
  } else {
    expiryVerified = true;
  }

  // --- correlation and host --------------------------------------------
  const correlationId = boundedString(receipt.correlationId);
  base.correlationId = correlationId;
  if (correlationId === null) {
    findings.block('CORRELATION_MISSING', id, 'receipt carries no correlationId');
  }
  const host = boundedString(receipt.host, 256);
  base.host = host;
  if (host === null) {
    findings.block('HOST_MISSING', id, 'receipt does not name the host that emitted it');
  } else if (ctx.hostIds === null) {
    findings.warn('HOST_BINDING_UNEVALUATED', id, 'no host set supplied; host binding not checked');
  } else if (!ctx.hostIds.has(host)) {
    findings.block('HOST_UNKNOWN', id, `host ${host} has no reported OS checks in this bundle`);
  }

  // --- mode and type-specific references ---------------------------------
  const resolved = resolveMode(receipt, sender, receiver, ctx, findings);
  base.mode = resolved.mode;
  base.claimedMode = resolved.claimed;
  base.transport = resolved.transport;
  if (type !== null) verifyTypeSpecificReferences(receipt, type, ctx, findings);

  // --- field verification requires independent attestation ----------------
  verifiedFields.sender = independentlyAttested && sender !== null && sender !== receiver;
  verifiedFields.receiver = independentlyAttested && receiver !== null && sender !== receiver;
  verifiedFields.task = independentlyAttested && task !== null && (ctx.task === null || task === ctx.task);
  verifiedFields.session =
    independentlyAttested && session !== null && (ctx.session === null || session === ctx.session);
  verifiedFields.attempt =
    independentlyAttested && attempt !== null && (ctx.attempt === null || attempt === ctx.attempt);
  verifiedFields.purpose = independentlyAttested && purpose !== null && APPROVED_PURPOSES.includes(purpose);
  verifiedFields.expiry = independentlyAttested && expiryVerified;

  const allFieldsVerified = REQUIRED_RECEIPT_FIELDS.every((field) => verifiedFields[field]);
  base.status = findings.blocking.length === 0 && allFieldsVerified ? 'verified' : 'rejected';
  return base;
}

/* ------------------------------------------------------------------ *
 * 8. Recognition and meaningful response
 * ------------------------------------------------------------------ */

const tokenize = (text) =>
  String(text)
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9'-]*/g)
    ?.filter((token) => token.length >= 3) ?? [];

/**
 * Judges whether a response body carries information rather than a bare acknowledgement or an
 * echo of the prompt.
 */
export function assessMeaningfulResponse(requestBody, responseBody) {
  const response = boundedString(responseBody, EVIDENCE_LIMITS.maxBodyLength);
  if (response === null) {
    return { meaningful: false, reason: 'RESPONSE_BODY_MISSING', novelTokens: 0, novelRatio: 0 };
  }
  if (response.length < EVIDENCE_LIMITS.minResponseChars) {
    return { meaningful: false, reason: 'RESPONSE_TOO_SHORT', novelTokens: 0, novelRatio: 0 };
  }
  const request = boundedString(requestBody, EVIDENCE_LIMITS.maxBodyLength) ?? '';
  if (request.length > 0 && response === request) {
    return { meaningful: false, reason: 'RESPONSE_ECHOES_REQUEST', novelTokens: 0, novelRatio: 0 };
  }
  const responseTokens = tokenize(response);
  if (responseTokens.length < EVIDENCE_LIMITS.minResponseTokens) {
    return { meaningful: false, reason: 'RESPONSE_TOO_FEW_TOKENS', novelTokens: 0, novelRatio: 0 };
  }
  const unique = [...new Set(responseTokens)];
  if (unique.every((token) => BOILERPLATE_TOKENS.has(token))) {
    return { meaningful: false, reason: 'RESPONSE_BOILERPLATE_ONLY', novelTokens: 0, novelRatio: 0 };
  }
  const requestTokens = new Set(tokenize(request));
  const novel = unique.filter((token) => !requestTokens.has(token) && !BOILERPLATE_TOKENS.has(token));
  const novelRatio = unique.length === 0 ? 0 : novel.length / unique.length;
  if (novel.length < EVIDENCE_LIMITS.minNovelTokens || novelRatio < EVIDENCE_LIMITS.minNovelTokenRatio) {
    return {
      meaningful: false,
      reason: 'RESPONSE_ADDS_NOTHING',
      novelTokens: novel.length,
      novelRatio,
    };
  }
  return { meaningful: true, reason: null, novelTokens: novel.length, novelRatio };
}

/**
 * Verifies the pairing of an initiator receipt (request or recovery) with its response:
 * reversed direction, shared correlation and scope, proven recognition, meaningful response.
 * Receipt-level validity is verified separately by {@link verifyReceipt}.
 */
export function verifyExchange(exchange) {
  const findings = createFindings();
  const source = isPlainObject(exchange) ? exchange : {};
  const initiator = isPlainObject(source.initiator) ? source.initiator : null;
  const responder = isPlainObject(source.responder) ? source.responder : null;
  const result = {
    correlationId: null,
    route: null,
    round: null,
    recognized: false,
    meaningfulResponse: false,
    responseAssessment: null,
    ok: false,
    findings: findings.items,
  };

  if (initiator === null) {
    findings.block('EXCHANGE_INITIATOR_MISSING', null, 'no request or recovery receipt in this correlation group');
  }
  if (responder === null) {
    findings.block('EXCHANGE_RESPONSE_MISSING', boundedString(initiator?.id) ?? null, 'no response receipt');
  }
  if (initiator === null || responder === null) return result;

  const correlationId = boundedString(initiator.correlationId);
  result.correlationId = correlationId;
  result.round = Number.isInteger(initiator.round) ? initiator.round : null;

  const initiatorType = boundedString(initiator.type, 64);
  if (initiatorType === null || !INITIATOR_TYPES.has(initiatorType)) {
    findings.block('EXCHANGE_INITIATOR_TYPE', correlationId, `initiator type ${initiatorType ?? 'missing'}`);
  }
  if (boundedString(responder.type, 64) !== 'response') {
    findings.block('EXCHANGE_RESPONSE_TYPE', correlationId, 'responder receipt is not of type response');
  }

  const from = normalizeEndpointId(initiator.direction?.from);
  const to = normalizeEndpointId(initiator.direction?.to);
  const backFrom = normalizeEndpointId(responder.direction?.from);
  const backTo = normalizeEndpointId(responder.direction?.to);
  result.route = from !== null && to !== null ? routeKey(from, to) : null;
  if (from === null || to === null || backFrom === null || backTo === null) {
    findings.block('EXCHANGE_ROUTE_NOT_APPROVED', correlationId, 'exchange references a non-approved endpoint');
  } else if (backFrom !== to || backTo !== from) {
    findings.block(
      'DIRECTION_NOT_REVERSED',
      correlationId,
      `response ${routeKey(backFrom, backTo)} does not reverse ${routeKey(from, to)}`,
    );
  }

  const initiatorId = boundedString(initiator.id);
  const responderId = boundedString(responder.id);
  if (initiatorId === null || responderId === null || initiatorId === responderId) {
    findings.block('EXCHANGE_IDS_NOT_UNIQUE', correlationId, 'request and response must carry distinct ids');
  }
  if (correlationId === null || boundedString(responder.correlationId) !== correlationId) {
    findings.block('CORRELATION_MISMATCH', correlationId, 'response does not share the request correlationId');
  }
  for (const field of ['task', 'session', 'attempt']) {
    if (boundedString(initiator[field], 256) !== boundedString(responder[field], 256)) {
      findings.block('EXCHANGE_SCOPE_MISMATCH', correlationId, `request and response disagree on ${field}`);
    }
  }
  if (initiator.round !== responder.round) {
    findings.block('EXCHANGE_ROUND_MISMATCH', correlationId, 'request and response are in different rounds');
  }

  const issuedAt = parseInstant(initiator.issuedAt);
  const respondedAt = parseInstant(responder.issuedAt);
  if (issuedAt !== null && respondedAt !== null && respondedAt < issuedAt) {
    findings.block('RESPONSE_PRECEDES_REQUEST', correlationId, 'response issuedAt is before the request');
  }

  // --- recognition ---------------------------------------------------
  const responsePayload = isPlainObject(responder.payload) ? responder.payload : {};
  const recognition = isPlainObject(responsePayload.recognition) ? responsePayload.recognition : null;
  const challenge = boundedString(isPlainObject(initiator.payload) ? initiator.payload.challenge : null);
  if (challenge === null) {
    findings.block('CHALLENGE_MISSING', correlationId, 'request carries no recognition challenge');
  }
  if (recognition === null) {
    findings.block('RECOGNITION_MISSING', correlationId, 'response carries no recognition block');
  } else {
    const expected = recognitionToken(initiator);
    const claimedOf = boundedString(recognition.of);
    const claimedToken = boundedString(recognition.token, 256);
    const claimedSender = normalizeEndpointId(recognition.sender);
    const matches =
      challenge !== null &&
      claimedOf !== null &&
      claimedOf === initiatorId &&
      claimedToken === expected &&
      claimedSender !== null &&
      claimedSender === from;
    if (!matches) {
      findings.block('RECOGNITION_INVALID', correlationId, 'response does not prove recognition of this request');
    }
    result.recognized = matches;
  }

  // --- meaningful response ---------------------------------------------
  const requestBody = boundedString(
    isPlainObject(initiator.payload) ? initiator.payload.body : null,
    EVIDENCE_LIMITS.maxBodyLength,
  );
  const assessment = assessMeaningfulResponse(requestBody, responsePayload.body);
  result.responseAssessment = assessment;
  result.meaningfulResponse = assessment.meaningful;
  if (!assessment.meaningful) {
    findings.block('RESPONSE_NOT_MEANINGFUL', correlationId, assessment.reason);
  }

  result.ok = findings.blocking.length === 0 && result.recognized && result.meaningfulResponse;
  return result;
}

/* ------------------------------------------------------------------ *
 * 9. Host distinctness
 * ------------------------------------------------------------------ */

/**
 * Verifies the nine OS checks reported for each host and whether the hosts are proven distinct.
 * Hosts that share any discriminating check value are not proven distinct and are excluded.
 */
export function verifyHostDistinctness(hosts, options = {}) {
  const findings = createFindings();
  const observers = new Set(
    (Array.isArray(options.observers) ? options.observers : [])
      .map((value) => boundedString(value, 128))
      .filter((value) => value !== null),
  );
  const result = {
    checksRequired: OS_DISTINCTNESS_CHECKS.length,
    hosts: [],
    distinct: [],
    findings: findings.items,
  };

  if (!Array.isArray(hosts)) {
    findings.block('HOSTS_MISSING', null, 'bundle supplies no host reports');
    return result;
  }
  if (hosts.length > EVIDENCE_LIMITS.maxHosts) {
    findings.block('HOST_COUNT_EXCEEDED', null, `${hosts.length} host reports`);
    return result;
  }

  const seenIds = new Set();
  const signals = new Map(); // `check\u0000value` -> hostId
  const assessed = [];

  for (const entry of hosts) {
    if (!isPlainObject(entry)) {
      findings.block('HOST_REPORT_NOT_OBJECT', null, 'host report is not a plain object');
      continue;
    }
    const id = boundedString(entry.id, 256);
    if (id === null) {
      findings.block('HOST_ID_MISSING', null, 'host report has no usable id');
      continue;
    }
    if (seenIds.has(id)) {
      findings.block('HOST_ID_DUPLICATE', id, 'two host reports share one id');
      continue;
    }
    seenIds.add(id);

    const checks = isPlainObject(entry.osChecks) ? entry.osChecks : {};
    const values = new Map();
    const present = [];
    const missing = [];
    for (const check of OS_DISTINCTNESS_CHECKS) {
      const value = hasOwn(checks, check) ? boundedString(checks[check], 512) : null;
      if (value === null) {
        missing.push(check);
        continue;
      }
      present.push(check);
      values.set(check, value);
    }
    for (const check of missing) {
      findings.block('OS_CHECK_MISSING', id, `host does not report OS check ${check}`);
    }

    const attestors = (Array.isArray(entry.attestedBy) ? entry.attestedBy : [entry.attestedBy])
      .map((value) => boundedString(value, 128))
      .filter((value) => value !== null);
    const independent = attestors.filter((who) => who !== id && observers.has(who));
    if (independent.length === 0) {
      findings.block(
        'HOST_SELF_CLAIMED',
        id,
        'host OS checks carry no attestation from an approved independent observer',
      );
    }

    assessed.push({
      id,
      values,
      checksPresent: present.length,
      missingChecks: missing,
      independentlyAttested: independent.length > 0,
      attestedBy: independent,
      distinct: true,
    });
  }

  for (const host of assessed) {
    for (const check of DISCRIMINATING_OS_CHECKS) {
      const value = host.values.get(check);
      if (value === undefined) continue;
      const key = `${check}\u0000${value}`;
      const owner = signals.get(key);
      if (owner === undefined) {
        signals.set(key, host.id);
        continue;
      }
      findings.block(
        'HOST_SIGNAL_SHARED',
        host.id,
        `shares ${check} with ${owner}; the two hosts are not proven distinct`,
      );
      host.distinct = false;
      const other = assessed.find((item) => item.id === owner);
      if (other !== undefined) other.distinct = false;
    }
  }

  result.hosts = assessed.map(({ values, ...host }) => ({ ...host, checksReported: values.size }));
  result.distinct = assessed
    .filter((host) => host.distinct && host.missingChecks.length === 0 && host.independentlyAttested)
    .map((host) => host.id);

  const minDistinct = Number.isInteger(options.minDistinctHosts) ? options.minDistinctHosts : 0;
  if (result.distinct.length < minDistinct) {
    findings.block(
      'DISTINCT_HOST_FLOOR_UNMET',
      null,
      `${result.distinct.length} proven distinct hosts, ${minDistinct} required`,
    );
  } else if (result.distinct.length < 2) {
    findings.warn(
      'CROSS_HOST_SEPARATION_UNPROVEN',
      null,
      'fewer than two proven distinct hosts; cross-machine separation is unproven',
    );
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * 10. Bundle verification
 * ------------------------------------------------------------------ */

function indexReceipts(receipts, findings) {
  const index = new Map();
  const duplicates = new Set();
  receipts.forEach((receipt, position) => {
    if (!isPlainObject(receipt)) return;
    const id = boundedString(receipt.id);
    if (id === null) return;
    if (index.has(id)) {
      duplicates.add(position);
      findings.block('DUPLICATE_RECEIPT_ID', id, 'receipt ids must be unique within a bundle');
      return;
    }
    index.set(id, { type: boundedString(receipt.type, 64), position });
  });
  return { index, duplicates };
}

function groupCorrelations(receipts, verdicts) {
  const groups = new Map();
  receipts.forEach((receipt, position) => {
    if (!isPlainObject(receipt)) return;
    const correlationId = boundedString(receipt.correlationId);
    if (correlationId === null) return;
    let group = groups.get(correlationId);
    if (group === undefined) {
      group = { correlationId, initiators: [], responders: [], others: [] };
      groups.set(correlationId, group);
    }
    const entry = { receipt, verdict: verdicts[position] };
    const type = boundedString(receipt.type, 64);
    if (INITIATOR_TYPES.has(type)) group.initiators.push(entry);
    else if (type === 'response') group.responders.push(entry);
    else group.others.push(entry);
  });
  return groups;
}

/**
 * Counts the rounds the evidence carries. Counting is unbounded: every distinct round is counted
 * however high it goes. Only an explicitly configured finite cap turns a count into a refusal.
 */
function summarizeRounds(verdicts, findings, roundCap) {
  const used = new Set();
  const perRoute = new Map();
  let highest = null;
  let receiptsWithRound = 0;
  for (const verdict of verdicts) {
    if (verdict.round === null) continue;
    receiptsWithRound += 1;
    used.add(verdict.round);
    highest = highest === null || verdict.round > highest ? verdict.round : highest;
    if (verdict.direction.from !== null && verdict.direction.to !== null) {
      const key = routeKey(verdict.direction.from, verdict.direction.to);
      const rounds = perRoute.get(key) ?? new Set();
      rounds.add(verdict.round);
      perRoute.set(key, rounds);
    }
  }

  const sorted = [...used].sort((a, b) => a - b);
  const beyondCap = roundCap.unlimited ? [] : sorted.filter((round) => round > roundCap.cap);
  const withinBudget = roundCap.unlimited ? true : used.size <= roundCap.cap && beyondCap.length === 0;
  if (!withinBudget) {
    findings.block(
      'ROUND_BUDGET_EXCEEDED',
      null,
      `${used.size} aggregate rounds for this task (highest ${highest}); ` +
        `the configured ${PEER_ROUND_CAP_VARIABLE} is ${roundCap.cap}`,
    );
  }

  let perRouteMax = 0;
  for (const rounds of perRoute.values()) perRouteMax = Math.max(perRouteMax, rounds.size);
  return {
    /** `null` when unlimited; kept for callers that read the previous numeric field. */
    limit: roundCap.cap,
    cap: roundCap.reported,
    unlimited: roundCap.unlimited,
    capSource: roundCap.source,
    /** Truncated listing. `distinctCount` is the uncapped count. */
    used: sorted.slice(0, EVIDENCE_LIMITS.maxReportedRounds),
    usedTruncated: sorted.length > EVIDENCE_LIMITS.maxReportedRounds,
    distinctCount: used.size,
    highestRound: highest,
    receiptsWithRound,
    withinBudget,
    beyondCap: beyondCap.slice(0, EVIDENCE_LIMITS.maxReportedRounds),
    maxRoundsOnOneRoute: perRouteMax,
  };
}

const PATH_BY_TYPE = new Map([
  ['replay-attempt', 'replay'],
  ['denial', 'denial'],
  ['recovery', 'recovery'],
]);

function summarizePaths(verdicts, findings, requiredPaths) {
  const paths = {
    replay: { observed: 0, verified: 0 },
    denial: { observed: 0, verified: 0 },
    recovery: { observed: 0, verified: 0 },
  };
  verdicts.forEach((verdict) => {
    const key = PATH_BY_TYPE.get(verdict.type);
    if (key === undefined) return;
    paths[key].observed += 1;
    if (verdict.status === 'verified') paths[key].verified += 1;
  });
  for (const path of requiredPaths) {
    if (!hasOwn(paths, path)) continue;
    if (paths[path].verified === 0) {
      findings.block('PATH_EVIDENCE_MISSING', path, `no verified ${path} evidence for this task`);
    }
  }
  return paths;
}

function normalizeOptions(options) {
  const source = isPlainObject(options) ? options : {};
  const requiredPaths = Array.isArray(source.requiredPaths)
    ? source.requiredPaths.map((value) => boundedString(value, 64)).filter((value) => value !== null)
    : ['replay', 'denial', 'recovery'];
  return {
    evaluatedAt: source.evaluatedAt,
    qualifiedLiveTransports: Array.isArray(source.qualifiedLiveTransports)
      ? source.qualifiedLiveTransports
      : [],
    minDistinctHosts: Number.isInteger(source.minDistinctHosts) ? source.minDistinctHosts : 0,
    requireFullCoverage: source.requireFullCoverage === true,
    requiredPaths,
    roundCap: resolvePeerRoundCap(readPeerRoundCapOption(source)),
  };
}

/**
 * Verifies a complete mesh evidence bundle for one task.
 *
 * @param {object} bundle `{ task, session, attempt, observers, hosts, receipts, measurements? }`
 * @param {object} [options] `{ evaluatedAt, qualifiedLiveTransports, minDistinctHosts,
 *   requireFullCoverage, requiredPaths, peerRoundCap }`. `peerRoundCap` (alias `PEER_ROUND_CAP`)
 *   is unlimited when omitted; pass a positive integer for an explicit finite cap.
 * @returns {object} report; `verdict` is one of NOT_VERIFIED | SYNTHETIC_ONLY | LIVE_VERIFIED
 */
export function verifyMeshEvidence(bundle, options = {}) {
  const opts = normalizeOptions(options);
  const findings = createFindings();
  const notes = [];

  if (!isPlainObject(bundle)) {
    findings.block('BUNDLE_NOT_OBJECT', null, 'evidence bundle is not a plain object');
  }
  const source = isPlainObject(bundle) ? bundle : {};
  const task = boundedString(source.task, 128);
  const session = boundedString(source.session, 256);
  const attempt = boundedString(source.attempt, 256);
  if (task === null) findings.block('BUNDLE_TASK_MISSING', null, 'bundle does not name the task');
  if (session === null) findings.block('BUNDLE_SESSION_MISSING', null, 'bundle does not name the session');
  if (attempt === null) findings.block('BUNDLE_ATTEMPT_MISSING', null, 'bundle does not name the attempt');

  const observers = Array.isArray(source.observers) ? source.observers : [];
  if (observers.length === 0) {
    findings.block('OBSERVERS_MISSING', null, 'bundle names no independent observer');
  }

  // --- round policy (reported once per bundle, never per receipt) -------
  if (!opts.roundCap.valid) {
    findings.block(
      'PEER_ROUND_CAP_INVALID',
      null,
      `${PEER_ROUND_CAP_VARIABLE} ${describeCapValue(opts.roundCap.raw)} is neither '${PEER_ROUND_CAP_UNLIMITED}' nor a positive integer`,
    );
  }

  // --- hosts ---------------------------------------------------------
  const hostReport = verifyHostDistinctness(source.hosts, {
    observers,
    minDistinctHosts: opts.minDistinctHosts,
  });
  findings.absorb(hostReport.findings);
  const hostIds = new Set(hostReport.hosts.map((host) => host.id));

  // --- receipts -------------------------------------------------------
  const rawReceipts = Array.isArray(source.receipts) ? source.receipts : [];
  if (!Array.isArray(source.receipts)) {
    findings.block('RECEIPTS_MISSING', null, 'bundle supplies no receipts array');
  } else if (rawReceipts.length === 0) {
    findings.block('RECEIPTS_EMPTY', null, 'bundle supplies zero receipts');
  } else if (rawReceipts.length > EVIDENCE_LIMITS.maxReceipts) {
    findings.block('RECEIPT_COUNT_EXCEEDED', null, `${rawReceipts.length} receipts exceeds the bound`);
  }
  const receipts =
    rawReceipts.length > EVIDENCE_LIMITS.maxReceipts ? rawReceipts.slice(0, EVIDENCE_LIMITS.maxReceipts) : rawReceipts;

  const { index, duplicates } = indexReceipts(receipts, findings);
  const context = {
    task,
    session,
    attempt,
    evaluatedAt: opts.evaluatedAt,
    observers,
    qualifiedLiveTransports: opts.qualifiedLiveTransports,
    hostIds: Array.isArray(source.hosts) ? hostIds : null,
    knownReceipts: index,
    peerRoundCapResolution: opts.roundCap,
  };

  const verdicts = receipts.map((receipt, position) => {
    const verdict = verifyReceipt(receipt, context);
    if (duplicates.has(position)) {
      verdict.status = 'rejected';
      verdict.findings.push(
        makeFinding('DUPLICATE_RECEIPT_ID', 'blocking', verdict.id, 'duplicate id in this bundle'),
      );
    }
    return verdict;
  });
  for (const verdict of verdicts) findings.absorb(verdict.findings);

  // --- endpoints referenced --------------------------------------------
  const referenced = new Set();
  const unapproved = new Set();
  for (const receipt of receipts) {
    if (!isPlainObject(receipt)) continue;
    const direction = isPlainObject(receipt.direction) ? receipt.direction : {};
    for (const side of [direction.from, direction.to]) {
      const id = normalizeEndpointId(side);
      if (id !== null) referenced.add(id);
      else if (boundedString(side, 128) !== null) unapproved.add(slugify(side));
    }
  }

  // --- exchanges ---------------------------------------------------------
  const groups = groupCorrelations(receipts, verdicts);
  const exchanges = [];
  const verifiedRoutes = new Set();
  for (const group of groups.values()) {
    const initiator = group.initiators[0];
    const responder = group.responders[0];
    if (initiator === undefined && responder === undefined) continue;
    const ambiguous = group.initiators.length > 1 || group.responders.length > 1;
    if (ambiguous) {
      findings.block(
        'CORRELATION_GROUP_AMBIGUOUS',
        group.correlationId,
        'a correlation group carries more than one initiator or response',
      );
    }
    if (initiator === undefined) {
      findings.block('EXCHANGE_INITIATOR_MISSING', group.correlationId, 'response without a request or recovery');
      continue;
    }
    if (responder === undefined) {
      // A denial-only group is legitimate evidence of the denial path, not a broken exchange.
      const denialOnly = group.others.some((entry) => boundedString(entry.receipt.type, 64) === 'denial');
      if (!denialOnly) {
        findings.block('EXCHANGE_RESPONSE_MISSING', group.correlationId, 'request without a response');
      }
      continue;
    }
    const exchange = verifyExchange({ initiator: initiator.receipt, responder: responder.receipt });
    findings.absorb(exchange.findings);
    const receiptsVerified = initiator.verdict.status === 'verified' && responder.verdict.status === 'verified';
    const live = initiator.verdict.mode === 'live' && responder.verdict.mode === 'live';
    let ok = !ambiguous && exchange.ok && receiptsVerified;
    if (ok && live) {
      // Separate receipt digests cannot turn one observed ACK into evidence for both legs.
      const request = liveObservation(initiator.receipt);
      const response = liveObservation(responder.receipt);
      if (request.observedBy === response.observedBy && request.acknowledgment === response.acknowledgment) {
        findings.block('LIVE_PROOF_REUSED', group.correlationId, 'both legs share the same observer and acknowledgment');
        ok = false;
      }
    }
    exchanges.push({
      correlationId: exchange.correlationId,
      route: exchange.route,
      round: exchange.round,
      initiatorType: boundedString(initiator.receipt.type, 64),
      recognized: exchange.recognized,
      meaningfulResponse: exchange.meaningfulResponse,
      receiptsVerified,
      mode: live ? 'live' : 'synthetic',
      verified: ok,
    });
    if (ok && exchange.route !== null) verifiedRoutes.add(exchange.route);
  }

  // --- route coverage -------------------------------------------------------
  const expectedDirected = expectedDirectedRoutes(ENDPOINT_IDS.length);
  const missingRoutes = [];
  for (const from of ENDPOINT_IDS) {
    for (const to of ENDPOINT_IDS) {
      if (from === to) continue;
      const key = routeKey(from, to);
      if (!verifiedRoutes.has(key)) missingRoutes.push(key);
    }
  }
  const coverageComplete = missingRoutes.length === 0;
  if (!coverageComplete) {
    const detail = `${verifiedRoutes.size}/${expectedDirected} directed routes carry a verified exchange`;
    if (opts.requireFullCoverage) findings.block('ROUTE_COVERAGE_INCOMPLETE', null, detail);
    else findings.warn('ROUTE_COVERAGE_INCOMPLETE', null, detail);
  }

  // --- rounds, paths -----------------------------------------------------------
  const rounds = summarizeRounds(verdicts, findings, opts.roundCap);
  const paths = summarizePaths(verdicts, findings, opts.requiredPaths);

  // --- live vs synthetic --------------------------------------------------------
  const liveReceipts = verdicts.filter((verdict) => verdict.mode === 'live');
  const syntheticReceipts = verdicts.filter((verdict) => verdict.mode === 'synthetic');
  const liveTransports = [...new Set(liveReceipts.map((verdict) => verdict.transport).filter(Boolean))];
  const syntheticTransports = [...new Set(syntheticReceipts.map((verdict) => verdict.transport).filter(Boolean))];
  const liveExchanges = exchanges.filter((exchange) => exchange.verified && exchange.mode === 'live');
  const liveQualifiedPairs = new Set(liveExchanges.map((exchange) => exchange.route)).size;

  // --- measurements: zero unless the bundle supplies attested values ---------------
  const measurements = { count: 0, source: null, values: {} };
  if (isPlainObject(source.measurements)) {
    const attestedBy = boundedString(source.measurements.attestedBy, 128);
    const values = isPlainObject(source.measurements.values) ? source.measurements.values : null;
    if (attestedBy === null || !new Set(observers.map((o) => boundedString(o, 128))).has(attestedBy)) {
      findings.warn(
        'MEASUREMENTS_UNATTESTED',
        null,
        'supplied measurements carry no approved observer attestation; reported as zero',
      );
    } else if (values !== null) {
      measurements.source = attestedBy;
      for (const key of Object.keys(values)) {
        if (typeof values[key] === 'number' && Number.isFinite(values[key])) {
          measurements.values[key] = values[key];
          measurements.count += 1;
        }
      }
    }
  }

  // --- verdict ------------------------------------------------------------------
  const verifiedReceipts = verdicts.filter((verdict) => verdict.status === 'verified').length;
  const blocking = findings.blocking;
  let verdict;
  if (blocking.length > 0 || verifiedReceipts === 0) verdict = 'NOT_VERIFIED';
  else if (liveReceipts.length > 0 && liveQualifiedPairs > 0) verdict = 'LIVE_VERIFIED';
  else verdict = 'SYNTHETIC_ONLY';

  if (opts.roundCap.unlimited) {
    notes.push(
      `Peer rounds are unlimited (${PEER_ROUND_CAP_VARIABLE} ${
        opts.roundCap.source === 'unset' ? 'unset' : `'${PEER_ROUND_CAP_UNLIMITED}'`
      }): rounds are counted, not capped. ${rounds.distinctCount} distinct rounds counted, highest ${
        rounds.highestRound ?? 'none'
      }. No other gate is relaxed by this.`,
    );
  } else {
    notes.push(
      `Explicit finite round cap in force: ${PEER_ROUND_CAP_VARIABLE}=${opts.roundCap.cap}. ` +
        'Rounds beyond the cap are blocking, as in the pre-v4.1 revision.',
    );
  }
  if (!opts.roundCap.valid) {
    notes.push(
      `${PEER_ROUND_CAP_VARIABLE} was supplied but could not be interpreted; no cap was guessed ` +
        'and the bundle is blocked rather than silently treated as unlimited.',
    );
  }
  if (opts.qualifiedLiveTransports.length === 0) {
    notes.push('No transport was configured as live-qualified, so no receipt can count as live.');
  }
  if (liveReceipts.length === 0) {
    notes.push('Zero live receipts. Delivery, transport continuity and model acknowledgment remain unverified.');
  }
  if (hostReport.distinct.length < 2) {
    notes.push('Cross-host separation is unproven; host distinctness needs two or more proven distinct hosts.');
  }
  if (measurements.count === 0) {
    notes.push('Zero measurements: the verifier takes none, and the bundle supplied no attested measurement.');
  }
  if (!context.hostIds) {
    notes.push('Receipt host binding was not evaluated because the bundle supplied no host reports.');
  }
  notes.push('Digest binding proves integrity of the bound fields only, never authenticity or delivery.');

  return {
    schema: 'aigentry.mesh-evidence.report/1',
    task,
    session,
    attempt,
    verdict,
    liveVerified: verdict === 'LIVE_VERIFIED',
    invariants: {
      selfClaimCountedAsVerified: false,
      syntheticCountedAsLive: false,
      verifierMeasurementsTaken: 0,
      deploymentPerformed: false,
    },
    endpoints: {
      approved: ENDPOINT_IDS.length,
      bySurface: endpointsBySurface(),
      referenced: referenced.size,
      unapproved: [...unapproved],
    },
    routes: {
      expectedDirected,
      verified: verifiedRoutes.size,
      coverageComplete,
      missing: missingRoutes.slice(0, EVIDENCE_LIMITS.maxReportedMissingRoutes),
      missingCount: missingRoutes.length,
    },
    receipts: {
      total: receipts.length,
      verified: verifiedReceipts,
      rejected: receipts.length - verifiedReceipts,
      unique: index.size,
      duplicateIds: duplicates.size,
      byType: RECEIPT_TYPES.reduce((counts, type) => {
        counts[type] = verdicts.filter((verdict_) => verdict_.type === type).length;
        return counts;
      }, {}),
    },
    fieldVerification: REQUIRED_RECEIPT_FIELDS.reduce((counts, field) => {
      counts[field] = verdicts.filter((verdict_) => verdict_.verifiedFields[field]).length;
      return counts;
    }, {}),
    rounds,
    roundPolicy: {
      variable: PEER_ROUND_CAP_VARIABLE,
      configured: opts.roundCap.reported,
      unlimited: opts.roundCap.unlimited,
      source: opts.roundCap.source,
      valid: opts.roundCap.valid,
      defaultPolicy: DEFAULT_PEER_ROUND_CAP,
      legacyFiniteCap: LEGACY_PEER_ROUND_CAP,
    },
    exchanges: {
      total: exchanges.length,
      verified: exchanges.filter((exchange) => exchange.verified).length,
      recognized: exchanges.filter((exchange) => exchange.recognized).length,
      meaningfulResponses: exchanges.filter((exchange) => exchange.meaningfulResponse).length,
      items: exchanges,
    },
    paths,
    hosts: {
      reported: hostReport.hosts.length,
      distinct: hostReport.distinct.length,
      distinctIds: hostReport.distinct,
      checksRequired: hostReport.checksRequired,
      checkNames: OS_DISTINCTNESS_CHECKS,
    },
    live: {
      receipts: liveReceipts.length,
      qualifiedPairs: liveQualifiedPairs,
      transports: liveTransports,
    },
    synthetic: {
      receipts: syntheticReceipts.length,
      transports: syntheticTransports,
    },
    measurements,
    findings: findings.items,
    blockingCount: blocking.length,
    notes,
  };
}

export default {
  APPROVED_ENDPOINTS,
  ENDPOINT_IDS,
  APPROVED_PURPOSES,
  RECEIPT_TYPES,
  REQUIRED_RECEIPT_FIELDS,
  OS_DISTINCTNESS_CHECKS,
  EVIDENCE_LIMITS,
  PEER_ROUND_CAP_VARIABLE,
  PEER_ROUND_CAP_UNLIMITED,
  DEFAULT_PEER_ROUND_CAP,
  LEGACY_PEER_ROUND_CAP,
  resolvePeerRoundCap,
  verifyReceipt,
  verifyExchange,
  verifyHostDistinctness,
  verifyMeshEvidence,
};
