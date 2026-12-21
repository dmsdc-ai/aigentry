#!/usr/bin/env node
/**
 * qa/mesh/verify-live.mjs — local operator for machine-readable mesh progress (task 1335).
 *
 * WHAT THIS IS
 *   A read-only command-line operator around the already-staged verifier
 *   `modules/permissions/mesh-evidence.mjs`. It turns one explicitly supplied local evidence
 *   bundle into a machine-readable progress report against the 18-endpoint / 306-direction
 *   contract, and it refuses to count a direction whose evidence is incomplete, misrouted,
 *   synthetic or replayed.
 *
 * WHAT THIS IS NOT
 *   - No network, no sockets, no DNS, no external service, no subprocess. The only I/O is
 *     reading the two local files named on the command line and writing a report to stdout.
 *   - No Telepty code, no product code, no edits to any source file. Nothing here is a
 *     deployment, an installation or a delivery claim.
 *   - No ambient clock. Freshness is evaluated only against `--evaluated-at`, exactly as the
 *     staged verifier requires; without it every expiry stays unverified and nothing counts.
 *   - No measurement of its own: `invariants.verifierMeasurementsTaken` stays 0.
 *   - It does not itself prove a connection. It reports what the supplied receipts prove.
 *
 * OUTPUT SAFETY (required by the task: "by endpoint ID only, no bodies or secrets")
 *   The report emits identifiers, enum codes and counts only. It never emits payload bodies,
 *   recognition challenges, recognition tokens, model-acknowledgment text, attestation values,
 *   signatures, host OS check values, or the free-text `detail` of any upstream finding.
 *   Every identifier is passed through {@link sanitizeId} (bounded, conservative charset).
 *
 * LIVE EVIDENCE REQUIRED BEFORE ONE DIRECTION COUNTS — see {@link LIVE_EVIDENCE_REQUIREMENTS}.
 *   All of it must hold for the *same* ordered pair A->B, or the direction stays missing.
 *   The staged evidence (input/mesh/SUMMARY.md, input/mesh/CHECK.md) reports `live=false`,
 *   `delivery=unverified`, transports `in-process` / `local-file-mailbox` / mock streams and
 *   306 matrix statuses still `not_run`, so under this operator that evidence yields
 *   0 live-counted directions and 306 missing. That is the expected result, not a defect.
 *
 * USAGE
 *   node qa/mesh/verify-live.mjs --input <bundle.json> --evaluated-at <ISO-8601> [options]
 *
 *   --input <file>                      (required) evidence bundle JSON. No discovery, no
 *                                       default path, no stdin: the operator names the file.
 *   --evaluated-at <instant>            (required) strict ISO-8601 instant used for freshness.
 *   --task/--session/--attempt <id>     (optional) isolation scope the bundle must match.
 *   --qualified-live-transport <id>     (repeatable) transport labels admitted as live.
 *                                       Empty by default, so nothing can count as live.
 *   --peer-round-cap <value>            (optional) `unlimited` (default) or a positive integer.
 *   --min-distinct-hosts <n>            (optional, default 0) proven distinct host floor.
 *   --allow-partial                     report incomplete coverage as advisory, not blocking.
 *   --prior-report <file>               (optional) earlier report from this tool; its input
 *                                       hash and counted proofs must not reappear.
 *   --max-missing <n>                   (optional) truncate the missing-direction list.
 *   --include-input-path                include a fingerprint of the input path.
 *   --format json|text                  (default json)
 *   --help
 *
 * EXIT CODES
 *   0  accepted: every required direction is live-counted and nothing is blocking.
 *   1  not accepted: progress report emitted on stdout, acceptance gates unmet.
 *   2  usage or input error: message on stderr, no report.
 *
 * ROLE BOUNDARY: author session. Syntax-checked only; the tester role runs the suites.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  ENDPOINT_IDS,
  EVIDENCE_LIMITS,
  OS_DISTINCTNESS_CHECKS,
  PEER_ROUND_CAP_UNLIMITED,
  PEER_ROUND_CAP_VARIABLE,
  SYNTHETIC_TRANSPORTS,
  expectedDirectedRoutes,
  normalizeEndpointId,
  parseInstant,
  receiptDigest,
  resolvePeerRoundCap,
  verifyMeshEvidence,
} from '../../modules/permissions/mesh-evidence.mjs';

/* ------------------------------------------------------------------ *
 * 1. Constants
 * ------------------------------------------------------------------ */

export const REPORT_SCHEMA = 'aigentry.mesh-live-progress/1';

/** The contract this operator reports against, as read from the staged verifier. */
export const EXPECTED_ENDPOINT_COUNT = 18;
export const EXPECTED_DIRECTION_COUNT = 306;

export const EXIT = Object.freeze({ accepted: 0, notAccepted: 1, usage: 2 });

/** Hard bound on the evidence file this operator will read. */
export const MAX_INPUT_BYTES = 32 * 1024 * 1024;

/** Longest identifier echoed into the report. */
const MAX_ID_LENGTH = 64;

/**
 * Exactly what live evidence a single ordered direction A->B needs before it counts.
 * Emitted verbatim in every report so the gate is never implicit.
 */
export const LIVE_EVIDENCE_REQUIREMENTS = Object.freeze([
  'APPROVED_PAIR: A and B are two different ids from the 18 approved endpoints; self routes never count.',
  'TYPED_PAIR: one request (or recovery) receipt A->B and one response receipt B->A, distinct ids, one correlation group.',
  'SEVEN_FIELDS: both receipts carry sender, receiver, task, session, attempt, purpose and expiry, each independently attested.',
  'DIGEST_BINDING: each declared digest equals the recomputed canonical digest, and every attestation is bound to that digest.',
  'INDEPENDENT_ATTESTATION: a party other than the claimed sender attests each receipt; a self-claimed result never counts.',
  'COUNTERPARTY_ATTESTATION: the claimed receiver B attests the A->B receipt and the claimed sender A attests the B->A receipt; an observer alone is not enough for a live direction.',
  'SCOPE_MATCH: task, session and attempt on both receipts match the verified scope under test.',
  'FRESHNESS: expiry is a strict ISO-8601 instant after issuedAt and after the supplied --evaluated-at; there is no ambient clock.',
  'RECOGNITION: the response echoes the recognition token derived from this exact request id, correlation id and challenge.',
  'MEANINGFUL_RESPONSE: the response body carries novel information, not an echo of the request and not a bare acknowledgement.',
  'QUALIFIED_TRANSPORT: the transport is named in --qualified-live-transport and is not one of the known non-live transports ' +
    `(${SYNTHETIC_TRANSPORTS.join(', ')}).`,
  'LIVE_PROOF: both receipts carry liveProof with an observer other than the sender plus a model acknowledgment from the receiving model.',
  'FRESH_LIVE_PROOF: that liveProof is unique to this correlation group; groups sharing an observation are refused.',
  'UNIQUE_CHALLENGE: the recognition challenge is unique in the bundle, so a response cannot be replayed into another group.',
  'NO_REPLAY: no duplicate receipt id, no accepted replay attempt, and neither the input file nor any counted proof reappears from --prior-report.',
  'HOST_BINDING: the host that emitted each receipt is one of the bundle hosts reporting all ' +
    `${OS_DISTINCTNESS_CHECKS.length} OS distinctness checks under an independent attestation.`,
]);

/**
 * Why a result was refused. Upstream codes are mapped to the four refusal classes named in the
 * task plus integrity; unmapped codes fall back to `_MISSING` -> incomplete, else `other`.
 */
const CATEGORY_BY_CODE = new Map(Object.entries({
  ROUTE_COVERAGE_INCOMPLETE: 'incomplete',
  PATH_EVIDENCE_MISSING: 'incomplete',
  EXCHANGE_RESPONSE_MISSING: 'incomplete',
  EXCHANGE_INITIATOR_MISSING: 'incomplete',
  RECEIPTS_EMPTY: 'incomplete',
  OS_CHECK_MISSING: 'incomplete',
  EXCHANGE_NOT_VERIFIED: 'incomplete',
  RECOVERY_REFERENCE_UNKNOWN: 'incomplete',
  REPLAY_REFERENCE_UNKNOWN: 'incomplete',
  REFERENCE_UNEVALUATED: 'incomplete',
  EXPIRY_UNEVALUATED: 'incomplete',
  HOST_EVIDENCE_INCOMPLETE: 'incomplete',
  HOST_BINDING_UNEVALUATED: 'incomplete',

  SELF_ROUTE: 'misrouted',
  SENDER_NOT_APPROVED: 'misrouted',
  RECEIVER_NOT_APPROVED: 'misrouted',
  EXCHANGE_ROUTE_NOT_APPROVED: 'misrouted',
  DIRECTION_NOT_REVERSED: 'misrouted',
  CORRELATION_MISMATCH: 'misrouted',
  CORRELATION_GROUP_AMBIGUOUS: 'misrouted',
  EXCHANGE_SCOPE_MISMATCH: 'misrouted',
  EXCHANGE_ROUND_MISMATCH: 'misrouted',
  EXCHANGE_IDS_NOT_UNIQUE: 'misrouted',
  TASK_MISMATCH: 'misrouted',
  SESSION_MISMATCH: 'misrouted',
  ATTEMPT_MISMATCH: 'misrouted',
  HOST_UNKNOWN: 'misrouted',
  BUNDLE_SCOPE_MISMATCH: 'misrouted',
  UNAPPROVED_ENDPOINT_REFERENCED: 'misrouted',

  MODE_MISSING: 'synthetic',
  TRANSPORT_MISSING: 'synthetic',
  LIVE_CLAIM_ON_SYNTHETIC_TRANSPORT: 'synthetic',
  LIVE_TRANSPORT_NOT_QUALIFIED: 'synthetic',
  LIVE_PROOF_MISSING: 'synthetic',
  EVIDENCE_IS_SYNTHETIC: 'synthetic',
  NO_QUALIFIED_LIVE_TRANSPORT_CONFIGURED: 'synthetic',

  DUPLICATE_RECEIPT_ID: 'replayed',
  REPLAY_NOT_REJECTED: 'replayed',
  CHALLENGE_REUSED: 'replayed',
  LIVE_PROOF_REUSED: 'replayed',
  PRIOR_INPUT_REPLAYED: 'replayed',
  PRIOR_PROOF_REPLAYED: 'replayed',
  RECEIPT_EXPIRED: 'replayed',
  RECEIPT_NOT_YET_ISSUED: 'integrity',

  DIGEST_MISSING: 'integrity',
  DIGEST_MISMATCH: 'integrity',
  DIGEST_UNCOMPUTABLE: 'integrity',
  ATTESTATION_DIGEST_MISMATCH: 'integrity',
  ATTESTATION_MISSING: 'integrity',
  SELF_CLAIMED_ONLY: 'integrity',
  ATTESTOR_NOT_AUTHORIZED: 'integrity',
  COUNTERPARTY_ATTESTATION_MISSING: 'integrity',
  HOST_SELF_CLAIMED: 'integrity',
  HOST_SIGNAL_SHARED: 'integrity',
  HOST_ID_DUPLICATE: 'integrity',
  MEASUREMENTS_UNATTESTED: 'integrity',
}));

export function categorizeCode(code) {
  const mapped = CATEGORY_BY_CODE.get(code);
  if (mapped !== undefined) return mapped;
  if (typeof code === 'string' && code.endsWith('_MISSING')) return 'incomplete';
  return 'other';
}

const REFUSAL_CATEGORIES = Object.freeze(['incomplete', 'misrouted', 'synthetic', 'replayed', 'integrity', 'other']);

/* ------------------------------------------------------------------ *
 * 2. Small utilities
 * ------------------------------------------------------------------ */

class UsageError extends Error {}
class InputError extends Error {}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Trimmed string within a bound, or null. */
function text(value, max = 4096) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  return trimmed;
}

/** Even a syntactically valid identifier may contain private data. */
export function sanitizeId(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return `<redacted:${sha256(value.trim()).slice(0, 16)}>`;
}

const route = (from, to) => `${from}->${to}`;

/** Depth-bounded, key-order independent serialization, used only for reuse fingerprints. */
function stableStringify(value, depth = 0) {
  if (depth > 8) return '"<depth>"';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item, depth + 1)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key], depth + 1)}`).join(',')}}`;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  return 'null';
}

/** Non-reversible fingerprint of a block, so reuse is detectable without emitting content. */
const fingerprint = (value) => sha256(stableStringify(value)).slice(0, 32);

/* ------------------------------------------------------------------ *
 * 3. Command line
 * ------------------------------------------------------------------ */

const USAGE = `verify-live.mjs — local mesh direction progress from supplied evidence

  node qa/mesh/verify-live.mjs --input <bundle.json> --evaluated-at <ISO-8601> [options]

required
  --input <file>                    evidence bundle JSON (explicit path; no discovery)
  --evaluated-at <instant>          strict ISO-8601 instant for freshness (no ambient clock)

options
  --task <id> --session <id> --attempt <id>   isolation scope the bundle must match
  --qualified-live-transport <id>   repeatable; empty by default, so nothing counts as live
  --peer-round-cap <value>          'unlimited' (default) or a positive integer
  --min-distinct-hosts <n>          proven distinct host floor (default 0)
  --allow-partial                   incomplete coverage advisory instead of blocking
  --prior-report <file>             earlier report of this tool, for replay detection
  --max-missing <n>                 truncate the missing-direction list
  --include-input-path              include a fingerprint of the input path
  --format json|text                output format (default json)
  --help                            this text

exit: 0 accepted, 1 not accepted, 2 usage or input error`;

const VALUE_FLAGS = new Set([
  '--input', '--evaluated-at', '--task', '--session', '--attempt',
  '--qualified-live-transport', '--peer-round-cap', '--min-distinct-hosts',
  '--prior-report', '--max-missing', '--format',
]);
const BOOLEAN_FLAGS = new Set(['--allow-partial', '--include-input-path', '--help']);

/**
 * Strict argument parsing: known flags only, `--flag value` form only, no positional arguments,
 * no environment fallback. An unknown or malformed flag is a usage error, never a guess.
 */
export function parseArgs(argv) {
  const options = {
    input: null,
    evaluatedAt: null,
    task: null,
    session: null,
    attempt: null,
    qualifiedLiveTransports: [],
    peerRoundCap: undefined,
    minDistinctHosts: 0,
    requireFullCoverage: true,
    priorReport: null,
    maxMissing: null,
    includeInputPath: false,
    format: 'json',
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (BOOLEAN_FLAGS.has(flag)) {
      if (flag === '--allow-partial') options.requireFullCoverage = false;
      if (flag === '--include-input-path') options.includeInputPath = true;
      if (flag === '--help') options.help = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new UsageError('unknown or misplaced argument');
    }
    const value = argv[index + 1];
    if (value === undefined || String(value).startsWith('--')) {
      throw new UsageError(`${flag} needs a value`);
    }
    index += 1;
    switch (flag) {
      case '--input': options.input = String(value); break;
      case '--prior-report': options.priorReport = String(value); break;
      case '--evaluated-at': options.evaluatedAt = String(value); break;
      case '--task': options.task = String(value); break;
      case '--session': options.session = String(value); break;
      case '--attempt': options.attempt = String(value); break;
      case '--qualified-live-transport': options.qualifiedLiveTransports.push(String(value)); break;
      case '--peer-round-cap': options.peerRoundCap = String(value); break;
      case '--format': options.format = String(value); break;
      case '--min-distinct-hosts':
      case '--max-missing': {
        if (!/^\d{1,9}$/.test(String(value).trim())) {
          throw new UsageError(`${flag} needs a non-negative integer`);
        }
        const parsed = Number.parseInt(String(value).trim(), 10);
        if (flag === '--min-distinct-hosts') options.minDistinctHosts = parsed;
        else options.maxMissing = parsed;
        break;
      }
      default: throw new UsageError(`unhandled flag ${flag}`);
    }
  }

  if (options.help) return options;
  if (options.input === null) throw new UsageError('--input is required');
  if (options.evaluatedAt === null) {
    throw new UsageError('--evaluated-at is required; this verifier reads no clock and leaves every expiry unverified without it');
  }
  if (parseInstant(options.evaluatedAt) === null) {
    throw new UsageError('--evaluated-at must be a strict ISO-8601 instant, e.g. 2026-12-15T12:00:00Z');
  }
  if (options.format !== 'json' && options.format !== 'text') {
    throw new UsageError("--format must be json or text");
  }
  if (options.peerRoundCap !== undefined && !resolvePeerRoundCap(options.peerRoundCap).valid) {
    throw new UsageError(
      `--peer-round-cap (host variable ${PEER_ROUND_CAP_VARIABLE}) must be '${PEER_ROUND_CAP_UNLIMITED}' ` +
        'or a positive integer; no cap is guessed and no restriction is silently dropped',
    );
  }
  return options;
}

/* ------------------------------------------------------------------ *
 * 4. Input
 * ------------------------------------------------------------------ */

/** Drops `__proto__` while parsing, so a hostile bundle cannot reach Object.prototype. */
const SAFE_REVIVER = (key, value) => (key === '__proto__' ? undefined : value);

/**
 * Reads one explicitly named local JSON file. Bounded, UTF-8, parsed with the safe reviver.
 * Any failure is an InputError: the operator is told the file is unusable, nothing is assumed.
 */
export function loadJsonFile(path, label) {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new InputError(`${label} is not readable at the supplied path`);
  }
  if (!stats.isFile()) throw new InputError(`${label} is not a regular file`);
  if (stats.size === 0) throw new InputError(`${label} is empty`);
  if (stats.size > MAX_INPUT_BYTES) {
    throw new InputError(`${label} is ${stats.size} bytes, above the ${MAX_INPUT_BYTES} byte bound`);
  }
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new InputError(`${label} could not be read`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw, SAFE_REVIVER);
  } catch {
    throw new InputError(`${label} is not valid JSON`);
  }
  if (!isPlainObject(parsed)) throw new InputError(`${label} is not a JSON object`);
  return { value: parsed, bytes: stats.size, sha256: sha256(raw) };
}

/* ------------------------------------------------------------------ *
 * 5. Correlation grouping and reuse detection
 * ------------------------------------------------------------------ */

const INITIATOR_TYPES = new Set(['request', 'recovery']);

/** Groups raw receipts by correlation id, mirroring the staged verifier's grouping. */
export function groupByCorrelation(receipts) {
  const groups = new Map();
  for (const receipt of receipts) {
    if (!isPlainObject(receipt)) continue;
    const correlationId = text(receipt.correlationId);
    if (correlationId === null) continue;
    let group = groups.get(correlationId);
    if (group === undefined) {
      group = { correlationId, initiator: null, responder: null, initiators: 0, responders: 0 };
      groups.set(correlationId, group);
    }
    const type = text(receipt.type, 64);
    if (INITIATOR_TYPES.has(type)) {
      group.initiators += 1;
      if (group.initiator === null) group.initiator = receipt;
    } else if (type === 'response') {
      group.responders += 1;
      if (group.responder === null) group.responder = receipt;
    }
  }
  return groups;
}

/** Require the receiver and the verified digest on the same attestation. */
function attestedByCounterparty(receipt, who) {
  if (!isPlainObject(receipt) || who === null) return false;
  const list = Array.isArray(receipt.attestations) ? receipt.attestations : [];
  // item.verified already binds the declared digest to the canonical receipt.
  const digest = text(receipt.digest, 256);
  return digest !== null && list.some((entry) => isPlainObject(entry) &&
    normalizeEndpointId(entry.by) === who && text(entry.digest, 256) === digest);
}

// Ignore unverified extra properties when identifying an observation.
function observationId(proof) {
  const observer = normalizeEndpointId(proof.observedBy) ?? text(proof.observedBy, 128);
  return fingerprint(['observation', observer, text(proof.modelAcknowledgment, EVIDENCE_LIMITS.maxBodyLength)]);
}

/**
 * Finds evidence reused across correlation groups. Two reuses matter:
 *   - the recognition challenge, the per-exchange nonce a response must echo; and
 *   - the liveProof block, the one observation that makes a receipt live.
 * Either reuse lets one real observation be presented as several directions, so both are
 * refused as replay. Fingerprints are hashes: the values themselves are never emitted.
 */
export function detectReuse(receipts) {
  const challengeGroups = new Map();
  const liveProofGroups = new Map();
  for (const receipt of receipts) {
    if (!isPlainObject(receipt)) continue;
    const correlationId = text(receipt.correlationId);
    if (correlationId === null) continue;
    const payload = isPlainObject(receipt.payload) ? receipt.payload : null;
    const challenge = payload === null ? null : text(payload.challenge);
    if (challenge !== null) {
      const key = fingerprint(challenge);
      const seen = challengeGroups.get(key) ?? new Set();
      seen.add(correlationId);
      challengeGroups.set(key, seen);
    }
    if (isPlainObject(receipt.liveProof)) {
      const key = observationId(receipt.liveProof);
      const seen = liveProofGroups.get(key) ?? new Set();
      seen.add(correlationId);
      liveProofGroups.set(key, seen);
    }
  }
  const reusedChallenges = new Set();
  for (const [, groups] of challengeGroups) {
    if (groups.size > 1) for (const id of groups) reusedChallenges.add(id);
  }
  const reusedLiveProofs = new Set();
  for (const [, groups] of liveProofGroups) {
    if (groups.size > 1) for (const id of groups) reusedLiveProofs.add(id);
  }
  return { reusedChallenges, reusedLiveProofs };
}

/* ------------------------------------------------------------------ *
 * 6. Direction gating
 * ------------------------------------------------------------------ */

/** Recomputed digest of a receipt, or null when it cannot be computed. */
function safeDigest(receipt) {
  try {
    return receiptDigest(receipt);
  } catch {
    return null;
  }
}

/**
 * Decides, per correlation group, whether its direction may be counted as live.
 *
 * The staged verifier is authoritative for receipt validity, recognition, reversal, freshness
 * and mode. Additional gates bind each counted route to complete, unique evidence.
 */
export function assessDirections(bundle, report, options) {
  const receipts = Array.isArray(bundle.receipts) ? bundle.receipts : [];
  const groups = groupByCorrelation(receipts);
  const { reusedChallenges, reusedLiveProofs } = detectReuse(receipts);
  const itemByCorrelation = new Map();
  for (const item of report.exchanges.items) {
    if (typeof item.correlationId === 'string') itemByCorrelation.set(item.correlationId, item);
  }

  const counted = new Map();
  const proofIds = new Set(options.priorProofs);
  const validHosts = new Set(report.hosts.distinctIds);
  const duplicateIds = new Set();
  for (const finding of report.findings) {
    if (finding.code === 'HOST_ID_DUPLICATE') validHosts.delete(finding.subject);
    if (finding.code === 'DUPLICATE_RECEIPT_ID') duplicateIds.add(finding.subject);
  }
  // A replay attempt can have its own correlation and appear after the targeted pair.
  // Mirror upstream REPLAY_NOT_REJECTED and resolve replayOf by receipt ID.
  const replayedIds = new Set();
  for (const receipt of receipts) {
    if (!isPlainObject(receipt) || text(receipt.type, 64) !== 'replay-attempt') continue;
    if (text(receipt.outcome, 64) === 'rejected') continue;
    const target = text(receipt.replayOf);
    if (target !== null) replayedIds.add(target);
  }
  const synthetic = new Set();
  const live = new Set();
  const evaluatedAt = parseInstant(options.evaluatedAt);
  const unevaluated = report.findings.some((finding) => finding.code === 'EXPIRY_UNEVALUATED');
  const refusals = [];
  const proofs = {};
  const refuse = (correlationId, routeKey, code) => {
    refusals.push({ correlationId: sanitizeId(correlationId), route: routeKey, code, category: categorizeCode(code) });
  };

  for (const [correlationId, group] of groups) {
    const item = itemByCorrelation.get(correlationId);
    if (item === undefined) continue; // no exchange pair in this group; upstream already reported it
    const from = normalizeEndpointId(group.initiator?.direction?.from);
    const to = normalizeEndpointId(group.initiator?.direction?.to);
    const routeKey = typeof item.route === 'string' ? item.route : (from !== null && to !== null ? route(from, to) : null);
    if (routeKey === null || from === null || to === null || from === to) {
      refuse(correlationId, routeKey, 'EXCHANGE_ROUTE_NOT_APPROVED');
      continue;
    }
    if (item.verified !== true) {
      refuse(correlationId, routeKey, 'EXCHANGE_NOT_VERIFIED');
      continue;
    }
    if (group.initiators !== 1 || group.responders !== 1) {
      refuse(correlationId, routeKey, 'CORRELATION_GROUP_AMBIGUOUS');
      continue;
    }
    const pair = [group.initiator, group.responder];
    if (pair.some((receipt) => duplicateIds.has(text(receipt.id)))) {
      refuse(correlationId, routeKey, 'DUPLICATE_RECEIPT_ID');
      continue;
    }
    if (options.blocked || !report.task || !report.session || !report.attempt) continue;
    if (unevaluated || (evaluatedAt !== null && pair.some((receipt) => parseInstant(receipt.issuedAt) > evaluatedAt))) {
      refuse(correlationId, routeKey, unevaluated ? 'EXPIRY_UNEVALUATED' : 'RECEIPT_NOT_YET_ISSUED');
      continue;
    }
    if (item.mode !== 'live') {
      if (pair.every((receipt) => receipt.mode === 'synthetic')) synthetic.add(routeKey);
      refuse(correlationId, routeKey, 'EVIDENCE_IS_SYNTHETIC');
      continue;
    }
    live.add(routeKey);
    if (pair.some((receipt) => !validHosts.has(text(receipt.host, 256)))) {
      refuse(correlationId, routeKey, 'HOST_EVIDENCE_INCOMPLETE');
      continue;
    }
    if (!attestedByCounterparty(group.initiator, to) || !attestedByCounterparty(group.responder, from)) {
      refuse(correlationId, routeKey, 'COUNTERPARTY_ATTESTATION_MISSING');
      continue;
    }
    if (reusedChallenges.has(correlationId)) {
      refuse(correlationId, routeKey, 'CHALLENGE_REUSED');
      continue;
    }
    if (reusedLiveProofs.has(correlationId)) {
      refuse(correlationId, routeKey, 'LIVE_PROOF_REUSED');
      continue;
    }
    if (pair.some((receipt) => replayedIds.has(text(receipt.id)))) {
      refuse(correlationId, routeKey, 'REPLAY_NOT_REJECTED');
      continue;
    }
    const initiatorDigest = safeDigest(group.initiator);
    const responderDigest = safeDigest(group.responder);
    if (initiatorDigest === null || responderDigest === null) {
      refuse(correlationId, routeKey, 'DIGEST_UNCOMPUTABLE');
      continue;
    }
    const proofId = sha256(`${initiatorDigest}\u0000${responderDigest}`).slice(0, 32);
    const identities = [
      proofId,
      fingerprint(['challenge', text(group.initiator.payload.challenge)]),
      ...pair.map((receipt) => observationId(receipt.liveProof)),
      ...pair.map((receipt) => fingerprint(['receipt', report.task, report.session, report.attempt, text(receipt.id)])),
    ];
    if (identities.some((id) => options.priorProofs.has(id))) {
      refuse(correlationId, routeKey, 'PRIOR_PROOF_REPLAYED');
      continue;
    }
    // Keep additional valid exchanges on a route for subsequent replay checks.
    for (const id of identities) proofIds.add(id);
    if (!counted.has(routeKey)) {
      counted.set(routeKey, { correlationId: sanitizeId(correlationId), round: item.round, proofId });
      proofs[routeKey] = proofId;
    }
  }
  for (const key of live) synthetic.delete(key);
  return { counted, refusals, proofs, proofIds, syntheticOnly: synthetic.size };
}

/* ------------------------------------------------------------------ *
 * 7. Report assembly
 * ------------------------------------------------------------------ */

/** Aggregates findings into `{code, severity, category, count, subjects}` — no free text. */
function summarizeFindings(findings) {
  const byKey = new Map();
  for (const finding of findings) {
    const code = text(finding?.code, MAX_ID_LENGTH) ?? 'UNKNOWN';
    const severity = finding?.severity === 'blocking' ? 'blocking' : 'advisory';
    const key = `${code}\u0000${severity}`;
    let entry = byKey.get(key);
    if (entry === undefined) {
      entry = { code, severity, category: categorizeCode(code), count: 0, subjects: [] };
      byKey.set(key, entry);
    }
    entry.count += 1;
    const subject = sanitizeId(finding?.subject);
    if (subject !== null && entry.subjects.length < 20 && !entry.subjects.includes(subject)) {
      entry.subjects.push(subject);
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

function countByCategory(entries) {
  const counts = Object.fromEntries(REFUSAL_CATEGORIES.map((category) => [category, 0]));
  for (const entry of entries) {
    const category = entry.category ?? 'other';
    counts[category] = (counts[category] ?? 0) + (entry.count ?? 1);
  }
  return counts;
}

/** Per-endpoint missing counts, by endpoint id only. */
function missingByEndpoint(missing) {
  const perEndpoint = Object.fromEntries(
    ENDPOINT_IDS.map((id) => [id, { missingAsSender: 0, missingAsReceiver: 0 }]),
  );
  for (const key of missing) {
    const [from, to] = key.split('->');
    if (hasOwn(perEndpoint, from)) perEndpoint[from].missingAsSender += 1;
    if (hasOwn(perEndpoint, to)) perEndpoint[to].missingAsReceiver += 1;
  }
  return perEndpoint;
}

/**
 * Builds the machine-readable progress report. Pure: every input is already in memory.
 */
export function buildProgressReport({ bundle, input, options, prior }) {
  const scopeFindings = [];
  const bundleTask = text(bundle.task, 128);
  const bundleSession = text(bundle.session, 256);
  const bundleAttempt = text(bundle.attempt, 256);
  for (const [key, supplied, actual] of [
    ['task', options.task, bundleTask],
    ['session', options.session, bundleSession],
    ['attempt', options.attempt, bundleAttempt],
  ]) {
    if (actual === null || (supplied !== null && supplied !== actual)) {
      scopeFindings.push({ code: 'BUNDLE_SCOPE_MISMATCH', severity: 'blocking', subject: key });
    }
  }
  if (prior !== null && prior.inputSha256 !== null && prior.inputSha256 === input.sha256) {
    scopeFindings.push({ code: 'PRIOR_INPUT_REPLAYED', severity: 'blocking', subject: 'input' });
  }
  if (options.qualifiedLiveTransports.length === 0) {
    scopeFindings.push({
      code: 'NO_QUALIFIED_LIVE_TRANSPORT_CONFIGURED',
      severity: 'advisory',
      subject: 'policy',
    });
  }

  const report = verifyMeshEvidence(bundle, {
    evaluatedAt: options.evaluatedAt,
    qualifiedLiveTransports: options.qualifiedLiveTransports,
    minDistinctHosts: options.minDistinctHosts,
    requireFullCoverage: options.requireFullCoverage,
    peerRoundCap: options.peerRoundCap,
  });

  const { counted, refusals, proofs, proofIds, syntheticOnly } = assessDirections(bundle, report, {
    priorProofs: prior?.proofIds ?? new Set(),
    evaluatedAt: options.evaluatedAt,
    blocked: scopeFindings.some((finding) => finding.severity === 'blocking'),
  });

  const required = expectedDirectedRoutes(ENDPOINT_IDS.length);
  const missing = [];
  for (const from of ENDPOINT_IDS) {
    for (const to of ENDPOINT_IDS) {
      if (from === to) continue;
      const key = route(from, to);
      if (!counted.has(key)) missing.push(key);
    }
  }

  const contractConsistent =
    ENDPOINT_IDS.length === EXPECTED_ENDPOINT_COUNT && required === EXPECTED_DIRECTION_COUNT;
  if (!contractConsistent) {
    scopeFindings.push({ code: 'CONTRACT_SHAPE_UNEXPECTED', severity: 'blocking', subject: 'contract' });
  }

  const upstreamFindings = summarizeFindings(report.findings);
  const operatorFindings = summarizeFindings([
    ...scopeFindings,
    ...refusals.map((refusal) => ({
      code: refusal.code,
      severity: 'blocking',
      subject: refusal.correlationId,
    })),
  ]);
  const operatorBlocking = operatorFindings
    .filter((entry) => entry.severity === 'blocking')
    .reduce((total, entry) => total + entry.count, 0);

  const replayed = [...upstreamFindings, ...operatorFindings]
    .filter((entry) => entry.category === 'replayed' && entry.severity === 'blocking')
    .reduce((total, entry) => total + entry.count, 0);

  const accepted =
    contractConsistent &&
    report.blockingCount === 0 &&
    operatorBlocking === 0 &&
    report.verdict === 'LIVE_VERIFIED' &&
    counted.size === required;

  const maxMissing = options.maxMissing;
  const missingList = maxMissing === null ? missing : missing.slice(0, maxMissing);

  return {
    report: {
      schema: REPORT_SCHEMA,
      accepted,
      verdict: operatorBlocking > 0 ? 'NOT_VERIFIED' : report.verdict,
      liveVerified: operatorBlocking === 0 && report.liveVerified && counted.size > 0,
      input: {
        file: sanitizeId(basename(input.path)),
        path: options.includeInputPath ? sanitizeId(input.path) : null,
        bytes: input.bytes,
        sha256: input.sha256,
      },
      scope: {
        task: sanitizeId(bundleTask),
        session: sanitizeId(bundleSession),
        attempt: sanitizeId(bundleAttempt),
        evaluatedAt: options.evaluatedAt,
        requiredScopeSupplied: {
          task: options.task !== null,
          session: options.session !== null,
          attempt: options.attempt !== null,
        },
      },
      policy: {
        qualifiedLiveTransports: options.qualifiedLiveTransports.map((value) => sanitizeId(value)),
        knownNonLiveTransports: SYNTHETIC_TRANSPORTS,
        requireFullCoverage: options.requireFullCoverage,
        minDistinctHosts: options.minDistinctHosts,
        roundPolicy: report.roundPolicy,
        priorReportSupplied: prior !== null,
      },
      contract: {
        source: 'modules/permissions/mesh-evidence.mjs',
        endpoints: ENDPOINT_IDS.length,
        endpointIds: ENDPOINT_IDS,
        endpointsBySurface: report.endpoints.bySurface,
        directionsRequired: required,
        consistentWithTaskScope: contractConsistent,
      },
      progress: {
        directionsRequired: required,
        directionsLiveCounted: counted.size,
        directionsMissing: missing.length,
        percentLiveCounted: required === 0 ? 0 : Math.round((counted.size / required) * 10000) / 100,
        directionsWithVerifiedExchange: report.routes.verified,
        directionsSyntheticOnly: syntheticOnly,
        coverageCompleteSynthetic: syntheticOnly === required,
      },
      counts: {
        receipts: report.receipts,
        exchanges: {
          total: report.exchanges.total,
          verified: report.exchanges.verified,
          recognized: report.exchanges.recognized,
          meaningfulResponses: report.exchanges.meaningfulResponses,
        },
        paths: report.paths,
        hosts: {
          reported: report.hosts.reported,
          distinct: report.hosts.distinct,
          checksRequired: report.hosts.checksRequired,
        },
        live: { ...report.live, transports: report.live.transports.map(sanitizeId) },
        synthetic: { ...report.synthetic, transports: report.synthetic.transports.map(sanitizeId) },
        fieldVerification: report.fieldVerification,
        rounds: {
          distinctCount: report.rounds.distinctCount,
          highestRound: report.rounds.highestRound,
          cap: report.rounds.cap,
          unlimited: report.rounds.unlimited,
          withinBudget: report.rounds.withinBudget,
        },
        refusalsByCategory: countByCategory([...upstreamFindings, ...operatorFindings]),
        blocking: {
          upstream: report.blockingCount,
          operator: operatorBlocking,
          replayed,
        },
      },
      missingDirections: {
        count: missing.length,
        truncated: missingList.length < missing.length,
        listed: missingList.length,
        routes: missingList,
        byEndpoint: missingByEndpoint(missing),
      },
      replayProofIds: [...proofIds],
      countedDirections: {
        count: counted.size,
        routes: [...counted.keys()],
        proofs,
      },
      findings: {
        upstream: upstreamFindings,
        operator: operatorFindings,
      },
      liveEvidenceRequirements: LIVE_EVIDENCE_REQUIREMENTS,
      invariants: {
        ...report.invariants,
        bodiesEmitted: false,
        externalCallsMade: 0,
        clockReads: 0,
        filesRead: prior === null ? 1 : 2,
        sourceFilesModified: 0,
      },
      verifierNotes: report.notes,
      unverified: [
        'Delivery, transport continuity and service authentication are outside this verifier.',
        'Digest binding proves integrity of the bound fields only, never authenticity.',
        'A counted direction proves what its receipts state, not that a product feature works.',
        'Host distinctness is verified from reported OS check values; this tool makes no OS call.',
        'Release qualification, G2/G3 gates and independent review remain with the controller.',
      ],
    },
    accepted,
  };
}

/* ------------------------------------------------------------------ *
 * 8. Text rendering
 * ------------------------------------------------------------------ */

function formatText(report) {
  const lines = [];
  lines.push(`mesh live progress — task ${report.scope.task ?? 'unnamed'} — ${report.accepted ? 'ACCEPTED' : 'NOT ACCEPTED'}`);
  lines.push(`input ${report.input.file} sha256 ${report.input.sha256.slice(0, 16)}… (${report.input.bytes} bytes)`);
  lines.push(`verdict ${report.verdict}; live-counted ${report.progress.directionsLiveCounted}/${report.progress.directionsRequired} directions (${report.progress.percentLiveCounted}%)`);
  lines.push(`verified exchanges on ${report.progress.directionsWithVerifiedExchange} directions, of which synthetic-only ${report.progress.directionsSyntheticOnly}`);
  lines.push(`missing directions ${report.missingDirections.count} (listed ${report.missingDirections.listed})`);
  const categories = Object.entries(report.counts.refusalsByCategory)
    .filter(([, count]) => count > 0)
    .map(([category, count]) => `${category}=${count}`);
  lines.push(`refusals ${categories.length === 0 ? 'none' : categories.join(' ')}`);
  lines.push(`blocking upstream=${report.counts.blocking.upstream} operator=${report.counts.blocking.operator} replayed=${report.counts.blocking.replayed}`);
  const top = [...report.findings.upstream, ...report.findings.operator]
    .filter((entry) => entry.severity === 'blocking')
    .slice(0, 8)
    .map((entry) => `  ${entry.code} (${entry.category}) x${entry.count}`);
  if (top.length > 0) lines.push('top blocking codes:', ...top);
  lines.push('live evidence required before a direction counts:');
  for (const requirement of report.liveEvidenceRequirements) lines.push(`  - ${requirement}`);
  lines.push('unverified:');
  for (const limit of report.unverified) lines.push(`  - ${limit}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 9. Entry point
 * ------------------------------------------------------------------ */

/** Reads the prior report's replay-relevant fields only. */
function loadPrior(path) {
  const { value } = loadJsonFile(path, '--prior-report');
  const { countedDirections, replayProofIds = [] } = value;
  const inputSha256 = value.input?.sha256;
  if (value.schema !== REPORT_SCHEMA || typeof inputSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(inputSha256) ||
      !isPlainObject(countedDirections?.proofs) || !Array.isArray(countedDirections.routes) ||
      !Array.isArray(replayProofIds) || countedDirections.count !== countedDirections.routes.length ||
      countedDirections.count !== Object.keys(countedDirections.proofs).length ||
      countedDirections.count !== value.progress?.directionsLiveCounted ||
      new Set(countedDirections.routes).size !== countedDirections.count ||
      countedDirections.routes.some((key) => typeof key !== 'string' || !hasOwn(countedDirections.proofs, key))) {
    throw new InputError('invalid prior report');
  }
  const proofIds = new Set([...Object.values(countedDirections.proofs), ...replayProofIds]);
  for (const id of proofIds) {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new InputError('invalid prior proof');
  }
  return { proofIds, inputSha256 };
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof UsageError ? 'usage error: ' : 'error: '}${error.message}\n\n${USAGE}\n`);
    return EXIT.usage;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT.accepted;
  }

  let input;
  let prior = null;
  try {
    const loaded = loadJsonFile(options.input, '--input');
    input = { ...loaded, path: options.input };
    if (options.priorReport !== null) prior = loadPrior(options.priorReport);
  } catch (error) {
    process.stderr.write(`input error: ${error.message}\n`);
    return EXIT.usage;
  }

  const { report, accepted } = buildProgressReport({ bundle: input.value, input, options, prior });
  process.stdout.write(
    options.format === 'text' ? `${formatText(report)}\n` : `${JSON.stringify(report, null, 2)}\n`,
  );
  return accepted ? EXIT.accepted : EXIT.notAccepted;
}

/** Only the CLI invocation exits the process; importing this module runs nothing. */
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}

export default { main, parseArgs, buildProgressReport, assessDirections, REPORT_SCHEMA, EXIT };
