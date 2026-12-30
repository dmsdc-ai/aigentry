/**
 * tests/mesh-evidence.test.mjs — offline, deterministic tests for the mesh evidence verifier.
 *
 * No network, no real models, no Telepty, no filesystem writes, no clock reads: every fixture
 * is built in-process and every freshness check is evaluated against a fixed `evaluatedAt`.
 * Fixtures are synthetic by construction and the suite asserts that the verifier never promotes
 * them to live evidence.
 *
 * Round policy under test: unlimited by default — rounds are counted, not capped, so
 * a fourth and every later round is valid — plus explicit finite compatibility, where a caller
 * passing `peerRoundCap: 3` keeps every assertion made for the earlier fixed cap.
 *
 * Run: node --test tests/mesh-evidence.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  APPROVED_ENDPOINTS,
  APPROVED_PURPOSES,
  DEFAULT_PEER_ROUND_CAP,
  DIGEST_FIELDS,
  DISCRIMINATING_OS_CHECKS,
  ENDPOINT_IDS,
  EVIDENCE_LIMITS,
  LEGACY_PEER_ROUND_CAP,
  OS_DISTINCTNESS_CHECKS,
  PEER_ROUND_CAP_UNLIMITED,
  PEER_ROUND_CAP_VARIABLE,
  REQUIRED_RECEIPT_FIELDS,
  assessMeaningfulResponse,
  canonicalReceiptPayload,
  endpointsBySurface,
  expectedDirectedRoutes,
  isApprovedEndpoint,
  normalizeEndpointId,
  parseInstant,
  receiptDigest,
  recognitionToken,
  resolvePeerRoundCap,
  slugify,
  verifyExchange,
  verifyHostDistinctness,
  verifyMeshEvidence,
  verifyReceipt,
} from '../modules/permissions/mesh-evidence.mjs';

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const TASK = '9998';
const SESSION = 'sid-mesh-9998';
const ATTEMPT = 'att-00000000';
const OBSERVER = 'aigentry-mesh-observer';
const EVALUATED_AT = '2026-12-15T12:00:00Z';
const ISSUED_AT = '2026-12-15T10:00:00Z';
const RESPONDED_AT = '2026-12-15T10:05:00Z';
const EXPIRY = '2026-12-15T14:00:00Z';

const REQUEST_BODY = 'Report the staged telepty revision and the mailbox ack codes you observed.';
const RESPONSE_BODY =
  'Staged telepty 0.11.4 answered: mailbox ack returned 200 once, duplicate and foreign acks returned 404, delivery stays unverified.';

const codes = (result) => result.findings.map((finding) => finding.code);
const hasCode = (result, code) => codes(result).includes(code);

/** Attaches the canonical digest and digest-bound attestations to a receipt draft. */
function sign(draft, attestors) {
  const digest = receiptDigest(draft);
  return {
    ...draft,
    digest,
    attestations: attestors.map((by) => ({
      by,
      role: by === OBSERVER ? 'observer' : 'counterparty',
      digest,
      observedAt: draft.issuedAt,
    })),
  };
}

function makeHost(id, suffix) {
  return {
    id,
    attestedBy: [OBSERVER],
    osChecks: {
      machineId: `machine-${suffix}`,
      bootId: `boot-${suffix}`,
      hostName: `host-${suffix}.mesh.local`,
      primaryInterfaceFingerprint: `iface-${suffix}`,
      rootFilesystemId: `fsuuid-${suffix}`,
      installTimestamp: `2026-01-1${suffix}T00:00:00Z`,
      // Descriptive checks legitimately repeat across machines of the same family.
      osPlatform: 'darwin',
      osRelease: '25.4.0',
      kernelBuild: 'Darwin Kernel Version 25.4.0',
    },
  };
}

function makeRequest({
  id,
  from,
  to,
  round = 1,
  correlationId,
  host = 'host-1',
  type = 'request',
  body = REQUEST_BODY,
  extra = {},
}) {
  const draft = {
    id,
    type,
    direction: { from, to },
    task: TASK,
    session: SESSION,
    attempt: ATTEMPT,
    purpose: type === 'recovery' ? 'recovery-notice' : 'information-query',
    round,
    issuedAt: ISSUED_AT,
    expiry: EXPIRY,
    mode: 'synthetic',
    transport: 'local-file-mailbox',
    correlationId,
    host,
    payload: { challenge: `challenge-${correlationId}`, body },
    ...extra,
  };
  return sign(draft, [to, OBSERVER]);
}

function makeResponse(request, { id, body = RESPONSE_BODY, host = 'host-2', extra = {} } = {}) {
  const draft = {
    id: id ?? `${request.id}-reply`,
    type: 'response',
    direction: { from: request.direction.to, to: request.direction.from },
    task: request.task,
    session: request.session,
    attempt: request.attempt,
    purpose: 'information-response',
    round: request.round,
    issuedAt: RESPONDED_AT,
    expiry: EXPIRY,
    mode: 'synthetic',
    transport: 'local-file-mailbox',
    correlationId: request.correlationId,
    host,
    payload: {
      recognition: {
        of: request.id,
        token: recognitionToken(request),
        sender: request.direction.from,
      },
      body,
    },
    ...extra,
  };
  return sign(draft, [request.direction.from, OBSERVER]);
}

function makeDenial({ id, from, to, round, correlationId, host, reason = 'trust-grant-absent', code = '403' }) {
  const draft = {
    id,
    type: 'denial',
    direction: { from, to },
    task: TASK,
    session: SESSION,
    attempt: ATTEMPT,
    purpose: 'denial-notice',
    round,
    issuedAt: RESPONDED_AT,
    expiry: EXPIRY,
    mode: 'synthetic',
    transport: 'local-file-mailbox',
    correlationId,
    host,
    reason,
    code,
    payload: { note: 'request denied before reservation or effect' },
  };
  return sign(draft, [to, OBSERVER]);
}

function makeReplayAttempt({
  id,
  from,
  to,
  round,
  correlationId,
  host,
  replayOf,
  outcome = 'rejected',
  code = '409 FRAME_REPLAY',
}) {
  const draft = {
    id,
    type: 'replay-attempt',
    direction: { from, to },
    task: TASK,
    session: SESSION,
    attempt: ATTEMPT,
    purpose: 'connection-evidence',
    round,
    issuedAt: RESPONDED_AT,
    expiry: EXPIRY,
    mode: 'synthetic',
    transport: 'local-file-mailbox',
    correlationId,
    host,
    replayOf,
    outcome,
    code,
    payload: { note: 'duplicate frame replayed against the destination session' },
  };
  return sign(draft, [to, OBSERVER]);
}

function receiptContext(overrides = {}) {
  return {
    task: TASK,
    session: SESSION,
    attempt: ATTEMPT,
    evaluatedAt: EVALUATED_AT,
    observers: [OBSERVER],
    hostIds: new Set(['host-1', 'host-2']),
    knownReceipts: new Map(),
    ...overrides,
  };
}

const validRequest = () =>
  makeRequest({ id: 'rq-1', from: 'codex', to: 'claude-code', correlationId: 'corr-1', host: 'host-1' });

/**
 * One exchange per directed non-self route, plus replay, denial and recovery evidence.
 *
 * `roundSpread` is the number of distinct rounds the exchanges spread over (default 3, which
 * reproduces the earlier fixture exactly so the explicit-finite-cap assertions still apply).
 * A larger spread exercises unlimited counting: rounds 4, 5, ... are ordinary valid rounds.
 */
function buildMeshBundle(overrides = {}, { roundSpread = 3 } = {}) {
  const hosts = Array.from({ length: 9 }, (_, index) => makeHost(`host-${index + 1}`, String(index + 1)));
  const hostOf = (endpointId) => `host-${(ENDPOINT_IDS.indexOf(endpointId) % 9) + 1}`;
  const receipts = [];
  let sequence = 0;

  for (const from of ENDPOINT_IDS) {
    for (const to of ENDPOINT_IDS) {
      if (from === to) continue;
      sequence += 1;
      const request = makeRequest({
        id: `rq-${sequence}`,
        from,
        to,
        round: (sequence % roundSpread) + 1,
        correlationId: `corr-${sequence}`,
        host: hostOf(from),
      });
      receipts.push(request, makeResponse(request, { host: hostOf(to) }));
    }
  }

  const deniedRequest = makeRequest({
    id: 'rq-denied',
    from: 'codex',
    to: 'claude-code',
    round: 3,
    correlationId: 'corr-denied',
    host: hostOf('codex'),
  });
  const denial = makeDenial({
    id: 'dn-1',
    from: 'claude-code',
    to: 'codex',
    round: 3,
    correlationId: 'corr-denied',
    host: hostOf('claude-code'),
  });
  const recovery = makeRequest({
    id: 'rc-1',
    from: 'codex',
    to: 'claude-code',
    round: 3,
    correlationId: 'corr-recovered',
    host: hostOf('codex'),
    type: 'recovery',
    extra: { recovers: 'dn-1' },
  });
  const replay = makeReplayAttempt({
    id: 'rp-1',
    from: 'codex',
    to: 'claude-code',
    round: 2,
    correlationId: 'corr-replay',
    host: hostOf('codex'),
    replayOf: 'rq-1',
  });

  receipts.push(
    deniedRequest,
    denial,
    recovery,
    makeResponse(recovery, { id: 'rc-1-reply', host: hostOf('claude-code') }),
    replay,
  );

  return {
    task: TASK,
    session: SESSION,
    attempt: ATTEMPT,
    observers: [OBSERVER],
    hosts,
    receipts,
    ...overrides,
  };
}

const bundleOptions = (overrides = {}) => ({
  evaluatedAt: EVALUATED_AT,
  requireFullCoverage: true,
  ...overrides,
});

/* ------------------------------------------------------------------ *
 * Approved set
 * ------------------------------------------------------------------ */

describe('approved endpoint set', () => {
  it('should_hold18ApprovedEndpoints_whenEnumerated', () => {
    assert.equal(APPROVED_ENDPOINTS.length, 18);
    assert.equal(ENDPOINT_IDS.length, 18);
    assert.equal(new Set(ENDPOINT_IDS).size, 18);
  });

  it('should_coverEachSurface_whenCountedByKind', () => {
    assert.deepEqual(endpointsBySurface(), { cli: 5, desktop: 5, web: 4, bot: 4 });
  });

  it('should_matchLabelSlugToId_forEveryEndpoint', () => {
    for (const item of APPROVED_ENDPOINTS) {
      assert.equal(slugify(item.label), item.id, `label ${item.label}`);
    }
  });

  it('should_expect306DirectedRoutes_when18Endpoints', () => {
    assert.equal(expectedDirectedRoutes(), 306);
    assert.equal(expectedDirectedRoutes(18), 306);
    assert.equal(expectedDirectedRoutes(1), 0);
  });

  it('should_normalizeManifestLabels_whenGivenHumanNames', () => {
    assert.equal(normalizeEndpointId('Claude Code'), 'claude-code');
    assert.equal(normalizeEndpointId('gemini.google.com'), 'gemini-google-com');
    assert.equal(normalizeEndpointId('ChatGPT Dots'), 'chatgpt-dots');
    assert.equal(normalizeEndpointId('Meta Muse'), 'meta-muse');
  });

  it('should_rejectUnapprovedPeer_whenNormalized', () => {
    assert.equal(normalizeEndpointId('telepty'), null);
    assert.equal(normalizeEndpointId('unknown-peer'), null);
    assert.equal(normalizeEndpointId(42), null);
    assert.equal(normalizeEndpointId(null), null);
    assert.equal(isApprovedEndpoint('codex'), true);
    assert.equal(isApprovedEndpoint('Codex'), true);
    assert.equal(isApprovedEndpoint('codex-next'), false);
  });

  it('should_exposeNineOsChecks_whenListed', () => {
    assert.equal(OS_DISTINCTNESS_CHECKS.length, 9);
    assert.equal(EVIDENCE_LIMITS.requiredOsChecks, 9);
    assert.equal(new Set(OS_DISTINCTNESS_CHECKS).size, 9);
    for (const check of DISCRIMINATING_OS_CHECKS) {
      assert.ok(OS_DISTINCTNESS_CHECKS.includes(check), `${check} must be one of the nine`);
    }
  });

  it('should_declareRoundsUnlimited_byDefault', () => {
    assert.equal(EVIDENCE_LIMITS.aggregateRoundsPerTask, null);
    assert.equal(EVIDENCE_LIMITS.defaultPeerRoundCap, PEER_ROUND_CAP_UNLIMITED);
    assert.equal(DEFAULT_PEER_ROUND_CAP, PEER_ROUND_CAP_UNLIMITED);
    assert.equal(PEER_ROUND_CAP_VARIABLE, 'PEER_ROUND_CAP');
  });

  it('should_keepThreeAvailableAsAnExplicitFiniteCap_forCompatibility', () => {
    assert.equal(LEGACY_PEER_ROUND_CAP, 3);
    assert.equal(EVIDENCE_LIMITS.legacyPeerRoundCap, 3);
  });
});

/* ------------------------------------------------------------------ *
 * Canonicalization and digest binding
 * ------------------------------------------------------------------ */

describe('digest binding', () => {
  it('should_produceSameDigest_whenKeyOrderDiffers', () => {
    const receipt = validRequest();
    const reordered = {};
    for (const key of Object.keys(receipt).reverse()) reordered[key] = receipt[key];
    assert.equal(receiptDigest(reordered), receiptDigest(receipt));
    assert.equal(canonicalReceiptPayload(reordered), canonicalReceiptPayload(receipt));
  });

  it('should_ignoreUnboundFields_whenDigesting', () => {
    const receipt = validRequest();
    const withExtras = { ...receipt, attestations: [], digest: 'overwritten', note: 'ignored' };
    assert.equal(receiptDigest(withExtras), receiptDigest(receipt));
  });

  it('should_changeDigest_whenAnyRequiredFieldIsMutated', () => {
    const receipt = validRequest();
    const baseline = receiptDigest(receipt);
    const mutations = {
      task: '9999',
      session: 'sid-other',
      attempt: 'att-other',
      purpose: 'information-response',
      expiry: '2026-12-16T14:00:00Z',
      direction: { from: 'codex', to: 'grok-cli' },
      round: 2,
      payload: { challenge: 'challenge-corr-1', body: 'different body' },
    };
    for (const [field, value] of Object.entries(mutations)) {
      assert.notEqual(receiptDigest({ ...receipt, [field]: value }), baseline, `mutating ${field}`);
    }
    for (const field of REQUIRED_RECEIPT_FIELDS) {
      if (field === 'sender' || field === 'receiver') continue;
      assert.ok(DIGEST_FIELDS.includes(field), `${field} must be digest-bound`);
    }
  });

  it('should_throwTypeError_whenReceiptIsNotAnObject', () => {
    assert.throws(() => canonicalReceiptPayload('receipt'), TypeError);
    assert.throws(() => recognitionToken(null), TypeError);
  });

  it('should_parseStrictInstantsOnly_whenReadingTimes', () => {
    assert.equal(typeof parseInstant('2026-12-15T10:00:00Z'), 'number');
    assert.equal(typeof parseInstant('2026-12-15T10:00:00.250+09:00'), 'number');
    assert.equal(parseInstant('2026-12-15'), null);
    assert.equal(parseInstant('15/12/2026 10:00'), null);
    assert.equal(parseInstant(undefined), null);
  });
});

/* ------------------------------------------------------------------ *
 * Receipt verification
 * ------------------------------------------------------------------ */

describe('typed directional receipt verification', () => {
  it('should_verifyAllSevenFields_whenReceiptIsIndependentlyAttested', () => {
    const result = verifyReceipt(validRequest(), receiptContext());
    assert.deepEqual(codes(result), []);
    assert.equal(result.status, 'verified');
    assert.equal(result.mode, 'synthetic');
    for (const field of REQUIRED_RECEIPT_FIELDS) {
      assert.equal(result.verifiedFields[field], true, `${field} should be verified`);
    }
    assert.equal(result.attestations.independent.length, 2);
  });

  it('should_rejectSelfClaim_whenOnlyTheSenderAttests', () => {
    const draft = { ...validRequest() };
    delete draft.attestations;
    delete draft.digest;
    const selfClaimed = sign(draft, ['codex']);
    const result = verifyReceipt(selfClaimed, receiptContext());
    assert.equal(result.status, 'rejected');
    assert.ok(hasCode(result, 'SELF_CLAIMED_ONLY'));
    assert.equal(result.attestations.independent.length, 0);
    assert.equal(result.attestations.selfClaimed.length, 1);
    for (const field of REQUIRED_RECEIPT_FIELDS) {
      assert.equal(result.verifiedFields[field], false, `${field} must not be verified on a self-claim`);
    }
  });

  it('should_rejectUnauthorizedAttestor_whenNeitherCounterpartyNorObserver', () => {
    const draft = { ...validRequest() };
    delete draft.attestations;
    delete draft.digest;
    const result = verifyReceipt(sign(draft, ['grok-cli']), receiptContext());
    assert.ok(hasCode(result, 'ATTESTOR_NOT_AUTHORIZED'));
    assert.ok(hasCode(result, 'SELF_CLAIMED_ONLY'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectAttestation_whenNotBoundToThisReceipt', () => {
    const receipt = validRequest();
    const other = makeRequest({ id: 'rq-2', from: 'codex', to: 'claude-code', correlationId: 'corr-2' });
    const swapped = {
      ...receipt,
      attestations: receipt.attestations.map((attestation) => ({ ...attestation, digest: other.digest })),
    };
    const result = verifyReceipt(swapped, receiptContext());
    assert.ok(hasCode(result, 'ATTESTATION_DIGEST_MISMATCH'));
    assert.ok(hasCode(result, 'SELF_CLAIMED_ONLY'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectReceipt_whenMissingAnyAttestation', () => {
    const receipt = { ...validRequest(), attestations: [] };
    const result = verifyReceipt(receipt, receiptContext());
    assert.ok(hasCode(result, 'ATTESTATION_MISSING'));
    assert.equal(result.status, 'rejected');
  });

  it('should_detectTampering_whenABoundFieldChangesAfterSigning', () => {
    const receipt = validRequest();
    const tampered = { ...receipt, payload: { ...receipt.payload, body: 'rewritten after signing' } };
    const result = verifyReceipt(tampered, receiptContext());
    assert.ok(hasCode(result, 'DIGEST_MISMATCH'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectSelfRoute_whenSenderEqualsReceiver', () => {
    const draft = { ...validRequest(), direction: { from: 'codex', to: 'codex' } };
    delete draft.attestations;
    delete draft.digest;
    const result = verifyReceipt(sign(draft, [OBSERVER]), receiptContext());
    assert.ok(hasCode(result, 'SELF_ROUTE'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectUnapprovedEndpoint_whenRoutingOutsideTheSet', () => {
    const draft = { ...validRequest(), direction: { from: 'telepty', to: 'claude-code' } };
    delete draft.attestations;
    delete draft.digest;
    const result = verifyReceipt(sign(draft, ['claude-code', OBSERVER]), receiptContext());
    assert.ok(hasCode(result, 'SENDER_NOT_APPROVED'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectScopeMismatch_whenTaskSessionOrAttemptDiffers', () => {
    const foreign = makeRequest({
      id: 'rq-foreign',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-foreign',
      extra: { task: '9999', session: 'sid-other', attempt: 'att-other' },
    });
    const result = verifyReceipt(foreign, receiptContext());
    assert.ok(hasCode(result, 'TASK_MISMATCH'));
    assert.ok(hasCode(result, 'SESSION_MISMATCH'));
    assert.ok(hasCode(result, 'ATTEMPT_MISMATCH'));
    assert.equal(result.verifiedFields.task, false);
    assert.equal(result.verifiedFields.session, false);
    assert.equal(result.verifiedFields.attempt, false);
  });

  it('should_rejectPurpose_whenOutsideTheApprovedScope', () => {
    const receipt = makeRequest({
      id: 'rq-purpose',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-purpose',
      extra: { purpose: 'deploy-release' },
    });
    const result = verifyReceipt(receipt, receiptContext());
    assert.ok(hasCode(result, 'PURPOSE_NOT_APPROVED'));
    assert.equal(result.verifiedFields.purpose, false);
    assert.ok(!APPROVED_PURPOSES.includes('deploy-release'));
  });

  it('should_rejectRound_whenNotAPositiveInteger', () => {
    for (const round of [0, -1, 1.5, '2', null]) {
      const receipt = makeRequest({
        id: `rq-round-${String(round)}`,
        from: 'codex',
        to: 'claude-code',
        correlationId: `corr-round-${String(round)}`,
        round,
      });
      const result = verifyReceipt(receipt, receiptContext());
      assert.ok(
        hasCode(result, 'ROUND_OUT_OF_RANGE') || hasCode(result, 'ROUND_MISSING'),
        `round ${String(round)}`,
      );
      assert.equal(result.status, 'rejected', `round ${String(round)}`);
    }
  });

  it('should_rejectExpiredReceipt_whenEvaluatedAfterExpiry', () => {
    const result = verifyReceipt(validRequest(), receiptContext({ evaluatedAt: '2026-12-15T15:00:00Z' }));
    assert.ok(hasCode(result, 'RECEIPT_EXPIRED'));
    assert.equal(result.verifiedFields.expiry, false);
    assert.equal(result.status, 'rejected');
  });

  it('should_leaveExpiryUnverified_whenNoEvaluationInstantIsSupplied', () => {
    const result = verifyReceipt(validRequest(), receiptContext({ evaluatedAt: undefined }));
    assert.ok(hasCode(result, 'EXPIRY_UNEVALUATED'));
    assert.equal(result.verifiedFields.expiry, false);
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectExpiry_whenNotAfterIssueOrMalformed', () => {
    const backwards = makeRequest({
      id: 'rq-expiry',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-expiry',
      extra: { expiry: '2026-12-15T09:00:00Z' },
    });
    assert.ok(hasCode(verifyReceipt(backwards, receiptContext()), 'EXPIRY_NOT_AFTER_ISSUE'));

    const malformed = makeRequest({
      id: 'rq-expiry-2',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-expiry-2',
      extra: { expiry: 'tomorrow' },
    });
    assert.ok(hasCode(verifyReceipt(malformed, receiptContext()), 'EXPIRY_INVALID'));
  });

  it('should_rejectUnknownHost_whenNotCoveredByOsChecks', () => {
    const receipt = makeRequest({
      id: 'rq-host',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-host',
      host: 'host-99',
    });
    const result = verifyReceipt(receipt, receiptContext());
    assert.ok(hasCode(result, 'HOST_UNKNOWN'));
    assert.equal(result.status, 'rejected');
  });

  it('should_rejectMalformedInput_withoutThrowing', () => {
    for (const input of [null, 'receipt', 7, []]) {
      const result = verifyReceipt(input, receiptContext());
      assert.equal(result.status, 'rejected');
      assert.ok(hasCode(result, 'RECEIPT_NOT_OBJECT'));
    }
  });

  it('should_notPolluteObjectPrototype_whenPayloadCarriesProtoKey', () => {
    const hostile = JSON.parse('{"id":"rq-hostile","type":"request","payload":{"__proto__":{"polluted":true}}}');
    const result = verifyReceipt(hostile, receiptContext());
    assert.equal(result.status, 'rejected');
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
  });
});

/* ------------------------------------------------------------------ *
 * Round policy: unlimited by default, explicit finite on request
 * ------------------------------------------------------------------ */

describe('PEER_ROUND_CAP resolution', () => {
  it('should_resolveUnlimited_whenUnsetOrEmpty', () => {
    for (const value of [undefined, null, '', '   ']) {
      const resolved = resolvePeerRoundCap(value);
      assert.equal(resolved.unlimited, true, String(value));
      assert.equal(resolved.cap, null, String(value));
      assert.equal(resolved.valid, true, String(value));
      assert.equal(resolved.source, 'unset', String(value));
      assert.equal(resolved.reported, PEER_ROUND_CAP_UNLIMITED, String(value));
    }
  });

  it('should_resolveUnlimited_whenSetToTheUnlimitedSentinel', () => {
    for (const value of ['unlimited', 'UNLIMITED', ' Unlimited ', Number.POSITIVE_INFINITY]) {
      const resolved = resolvePeerRoundCap(value);
      assert.equal(resolved.unlimited, true, String(value));
      assert.equal(resolved.valid, true, String(value));
      assert.equal(resolved.source, 'explicit-unlimited', String(value));
    }
  });

  it('should_resolveFiniteCap_whenAnExplicitPositiveIntegerIsSupplied', () => {
    for (const [value, expected] of [[1, 1], [3, 3], [12, 12], ['3', 3], [' 7 ', 7], ['100', 100]]) {
      const resolved = resolvePeerRoundCap(value);
      assert.equal(resolved.cap, expected, String(value));
      assert.equal(resolved.unlimited, false, String(value));
      assert.equal(resolved.valid, true, String(value));
      assert.equal(resolved.source, 'explicit-finite', String(value));
      assert.equal(resolved.reported, expected, String(value));
    }
  });

  it('should_markInvalid_withoutGuessingACap_whenTheValueIsUninterpretable', () => {
    for (const value of [0, -4, 2.5, Number.NaN, 'three', '0', '-2', {}, [], true]) {
      const resolved = resolvePeerRoundCap(value);
      assert.equal(resolved.valid, false, String(value));
      assert.equal(resolved.source, 'invalid', String(value));
      assert.equal(resolved.cap, null, String(value));
    }
  });
});

describe('unlimited rounds by default', () => {
  const roundReceipt = (round) =>
    makeRequest({
      id: `rq-r${round}`,
      from: 'codex',
      to: 'claude-code',
      correlationId: `corr-r${round}`,
      round,
    });

  it('should_verifyFourthAndLaterRounds_whenNoCapIsConfigured', () => {
    for (const round of [4, 5, 6, 9, 17, 100, 4096]) {
      const result = verifyReceipt(roundReceipt(round), receiptContext());
      assert.deepEqual(codes(result), [], `round ${round}`);
      assert.equal(result.status, 'verified', `round ${round}`);
      assert.equal(result.round, round);
      assert.equal(result.roundCap, PEER_ROUND_CAP_UNLIMITED);
    }
  });

  it('should_verifyFourthAndLaterRounds_whenTheCapIsExplicitlyUnlimited', () => {
    for (const cap of ['unlimited', Number.POSITIVE_INFINITY]) {
      const result = verifyReceipt(roundReceipt(4), receiptContext({ peerRoundCap: cap }));
      assert.deepEqual(codes(result), [], String(cap));
      assert.equal(result.status, 'verified', String(cap));
    }
  });

  it('should_acceptTheCapUnderTheVariableNameAlias_whenPassedThatWay', () => {
    const viaAlias = verifyReceipt(roundReceipt(4), receiptContext({ [PEER_ROUND_CAP_VARIABLE]: '3' }));
    assert.ok(hasCode(viaAlias, 'ROUND_OUT_OF_RANGE'));

    const viaAliasUnlimited = verifyReceipt(
      roundReceipt(4),
      receiptContext({ [PEER_ROUND_CAP_VARIABLE]: 'unlimited' }),
    );
    assert.deepEqual(codes(viaAliasUnlimited), []);
  });

  it('should_blockWithoutGuessing_whenTheConfiguredCapIsUninterpretable', () => {
    const result = verifyReceipt(roundReceipt(4), receiptContext({ peerRoundCap: 'three' }));
    assert.ok(hasCode(result, 'PEER_ROUND_CAP_INVALID'));
    assert.equal(result.status, 'rejected');
  });

  it('should_keepEveryOtherGateAsStrict_whenRoundsAreUnlimited', () => {
    // A high round does not soften attestation, digest, scope, expiry or host gates.
    const draft = { ...roundReceipt(42) };
    delete draft.attestations;
    delete draft.digest;
    const selfClaimed = sign(draft, ['codex']);
    const result = verifyReceipt(selfClaimed, receiptContext());
    assert.ok(hasCode(result, 'SELF_CLAIMED_ONLY'));
    assert.equal(result.status, 'rejected');

    const expired = verifyReceipt(roundReceipt(42), receiptContext({ evaluatedAt: '2026-12-15T15:00:00Z' }));
    assert.ok(hasCode(expired, 'RECEIPT_EXPIRED'));

    const unknownHost = makeRequest({
      id: 'rq-r42-host',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-r42-host',
      round: 42,
      host: 'host-99',
    });
    assert.ok(hasCode(verifyReceipt(unknownHost, receiptContext()), 'HOST_UNKNOWN'));
  });

  it('should_verifyFourthAndLaterAttempts_whenTheAttemptOrdinalGrows', () => {
    for (const ordinal of [4, 5, 11]) {
      const attempt = `att-${ordinal}`;
      const receipt = makeRequest({
        id: `rq-att-${ordinal}`,
        from: 'codex',
        to: 'claude-code',
        correlationId: `corr-att-${ordinal}`,
        round: ordinal,
        extra: { attempt },
      });
      const result = verifyReceipt(receipt, receiptContext({ attempt }));
      assert.deepEqual(codes(result), [], attempt);
      assert.equal(result.status, 'verified', attempt);
      assert.equal(result.verifiedFields.attempt, true, attempt);
    }
  });
});

describe('explicit finite round cap compatibility', () => {
  const roundFour = () =>
    makeRequest({
      id: 'rq-round-4',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-round-4',
      round: 4,
    });

  it('should_rejectRound_whenBeyondTheExplicitFiniteCap', () => {
    for (const cap of [LEGACY_PEER_ROUND_CAP, '3']) {
      const result = verifyReceipt(roundFour(), receiptContext({ peerRoundCap: cap }));
      assert.ok(hasCode(result, 'ROUND_OUT_OF_RANGE'), String(cap));
      assert.equal(result.status, 'rejected', String(cap));
      assert.equal(result.roundCap, 3, String(cap));
    }
  });

  it('should_stillAcceptRoundsWithinTheExplicitFiniteCap', () => {
    for (const round of [1, 2, 3]) {
      const receipt = makeRequest({
        id: `rq-capped-${round}`,
        from: 'codex',
        to: 'claude-code',
        correlationId: `corr-capped-${round}`,
        round,
      });
      const result = verifyReceipt(receipt, receiptContext({ peerRoundCap: LEGACY_PEER_ROUND_CAP }));
      assert.deepEqual(codes(result), [], `round ${round}`);
      assert.equal(result.status, 'verified', `round ${round}`);
    }
  });

  it('should_honorACapOtherThanThree_whenConfigured', () => {
    const capped = receiptContext({ peerRoundCap: 5 });
    const within = makeRequest({
      id: 'rq-cap5-ok',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-cap5-ok',
      round: 5,
    });
    assert.deepEqual(codes(verifyReceipt(within, capped)), []);

    const beyond = makeRequest({
      id: 'rq-cap5-over',
      from: 'codex',
      to: 'claude-code',
      correlationId: 'corr-cap5-over',
      round: 6,
    });
    assert.ok(hasCode(verifyReceipt(beyond, capped), 'ROUND_OUT_OF_RANGE'));
  });
});

/* ------------------------------------------------------------------ *
 * Synthetic vs live
 * ------------------------------------------------------------------ */

describe('synthetic evidence is never equated to live evidence', () => {
  const liveDraft = (transport, extra = {}) => {
    const draft = {
      ...validRequest(),
      mode: 'live',
      transport,
      ...extra,
    };
    delete draft.attestations;
    delete draft.digest;
    return sign(draft, ['claude-code', OBSERVER]);
  };

  it('should_downgradeToSynthetic_whenTransportIsAKnownMockTransport', () => {
    for (const transport of ['in-process', 'mock-stream', 'local-file-mailbox', 'memory-ledger']) {
      const result = verifyReceipt(liveDraft(transport), receiptContext());
      assert.equal(result.mode, 'synthetic', transport);
      assert.equal(result.claimedMode, 'live', transport);
      assert.ok(hasCode(result, 'LIVE_CLAIM_ON_SYNTHETIC_TRANSPORT'), transport);
      assert.equal(result.status, 'rejected', transport);
    }
  });

  it('should_downgradeToSynthetic_whenTransportIsNotQualifiedAsLive', () => {
    const result = verifyReceipt(liveDraft('telepty-wss'), receiptContext());
    assert.equal(result.mode, 'synthetic');
    assert.ok(hasCode(result, 'LIVE_TRANSPORT_NOT_QUALIFIED'));
  });

  it('should_downgradeToSynthetic_whenLiveProofIsAbsentOrSelfObserved', () => {
    const context = receiptContext({ qualifiedLiveTransports: ['telepty-wss'] });

    const noProof = verifyReceipt(liveDraft('telepty-wss'), context);
    assert.equal(noProof.mode, 'synthetic');
    assert.ok(hasCode(noProof, 'LIVE_PROOF_MISSING'));

    const selfObserved = liveDraft('telepty-wss', {
      liveProof: { observedBy: 'codex', modelAcknowledgment: 'the peer model answered the challenge' },
    });
    const selfResult = verifyReceipt(selfObserved, context);
    assert.equal(selfResult.mode, 'synthetic');
    assert.ok(hasCode(selfResult, 'LIVE_PROOF_MISSING'));
  });

  it('should_countAsLive_whenTransportIsQualifiedAndProofIsIndependentlyObserved', () => {
    const receipt = liveDraft('telepty-wss', {
      liveProof: {
        observedBy: OBSERVER,
        modelAcknowledgment: 'receiving model restated the challenge and answered it',
      },
    });
    const result = verifyReceipt(receipt, receiptContext({ qualifiedLiveTransports: ['telepty-wss'] }));
    assert.deepEqual(codes(result), []);
    assert.equal(result.mode, 'live');
    assert.equal(result.status, 'verified');
  });

  it('should_requireExplicitMode_whenModeIsAbsent', () => {
    const draft = { ...validRequest() };
    delete draft.attestations;
    delete draft.digest;
    delete draft.mode;
    const result = verifyReceipt(sign(draft, ['claude-code', OBSERVER]), receiptContext());
    assert.ok(hasCode(result, 'MODE_MISSING'));
    assert.equal(result.mode, 'synthetic');
  });
});

/* ------------------------------------------------------------------ *
 * Recognition and meaningful response
 * ------------------------------------------------------------------ */

describe('recognition and meaningful response', () => {
  const exchangeOf = (overrides = {}) => {
    const request = validRequest();
    return { initiator: request, responder: makeResponse(request, overrides) };
  };

  it('should_passExchange_whenRecognitionAndResponseAreSound', () => {
    const result = verifyExchange(exchangeOf());
    assert.deepEqual(codes(result), []);
    assert.equal(result.ok, true);
    assert.equal(result.recognized, true);
    assert.equal(result.meaningfulResponse, true);
    assert.equal(result.route, 'codex->claude-code');
  });

  it('should_failExchange_whenRecognitionTokenIsForged', () => {
    const request = validRequest();
    const responder = makeResponse(request, {
      extra: {
        payload: {
          recognition: { of: request.id, token: 'f'.repeat(32), sender: 'codex' },
          body: RESPONSE_BODY,
        },
      },
    });
    const result = verifyExchange({ initiator: request, responder });
    assert.ok(hasCode(result, 'RECOGNITION_INVALID'));
    assert.equal(result.recognized, false);
    assert.equal(result.ok, false);
  });

  it('should_failExchange_whenRecognitionBlockIsAbsent', () => {
    const request = validRequest();
    const responder = makeResponse(request, { extra: { payload: { body: RESPONSE_BODY } } });
    const result = verifyExchange({ initiator: request, responder });
    assert.ok(hasCode(result, 'RECOGNITION_MISSING'));
    assert.equal(result.ok, false);
  });

  it('should_failExchange_whenRecognitionNamesAnotherRequest', () => {
    const request = validRequest();
    const other = makeRequest({ id: 'rq-other', from: 'codex', to: 'claude-code', correlationId: 'corr-1' });
    const responder = makeResponse(request, {
      extra: {
        payload: {
          recognition: { of: other.id, token: recognitionToken(other), sender: 'codex' },
          body: RESPONSE_BODY,
        },
      },
    });
    assert.ok(hasCode(verifyExchange({ initiator: request, responder }), 'RECOGNITION_INVALID'));
  });

  it('should_failExchange_whenDirectionIsNotReversed', () => {
    const request = validRequest();
    const responder = makeResponse(request, {
      extra: { direction: { from: 'grok-cli', to: 'codex' } },
    });
    assert.ok(hasCode(verifyExchange({ initiator: request, responder }), 'DIRECTION_NOT_REVERSED'));
  });

  it('should_failExchange_whenCorrelationDoesNotMatch', () => {
    const request = validRequest();
    const responder = makeResponse(request, { extra: { correlationId: 'corr-elsewhere' } });
    assert.ok(hasCode(verifyExchange({ initiator: request, responder }), 'CORRELATION_MISMATCH'));
  });

  it('should_failExchange_whenResponsePrecedesTheRequest', () => {
    const request = validRequest();
    const responder = makeResponse(request, { extra: { issuedAt: '2026-12-15T09:00:00Z' } });
    assert.ok(hasCode(verifyExchange({ initiator: request, responder }), 'RESPONSE_PRECEDES_REQUEST'));
  });

  it('should_failExchange_whenResponseIsMissing', () => {
    const result = verifyExchange({ initiator: validRequest() });
    assert.ok(hasCode(result, 'EXCHANGE_RESPONSE_MISSING'));
    assert.equal(result.ok, false);
  });

  it('should_failExchange_whenInitiatorIsMissing', () => {
    const request = validRequest();
    const result = verifyExchange({ responder: makeResponse(request) });
    assert.ok(hasCode(result, 'EXCHANGE_INITIATOR_MISSING'));
  });

  it('should_rejectBareAcknowledgement_whenJudgingResponseSubstance', () => {
    const assessment = assessMeaningfulResponse(REQUEST_BODY, 'okay sure yes received done noted thanks acknowledged');
    assert.equal(assessment.meaningful, false);
    assert.equal(assessment.reason, 'RESPONSE_BOILERPLATE_ONLY');
  });

  it('should_rejectShortOrMissingBody_whenJudgingResponseSubstance', () => {
    assert.equal(assessMeaningfulResponse(REQUEST_BODY, 'ack 200').reason, 'RESPONSE_TOO_SHORT');
    assert.equal(assessMeaningfulResponse(REQUEST_BODY, undefined).reason, 'RESPONSE_BODY_MISSING');
    assert.equal(assessMeaningfulResponse(REQUEST_BODY, '   ').reason, 'RESPONSE_BODY_MISSING');
  });

  it('should_rejectEcho_whenResponseRepeatsTheRequest', () => {
    assert.equal(assessMeaningfulResponse(REQUEST_BODY, REQUEST_BODY).reason, 'RESPONSE_ECHOES_REQUEST');
  });

  it('should_rejectRestatement_whenResponseAddsNoNewTokens', () => {
    const restated = 'The staged telepty revision and the mailbox ack codes observed, report.';
    const assessment = assessMeaningfulResponse(REQUEST_BODY, restated);
    assert.equal(assessment.meaningful, false);
    assert.equal(assessment.reason, 'RESPONSE_ADDS_NOTHING');
    assert.equal(assessment.novelTokens, 0);
  });

  it('should_acceptSubstantiveAnswer_whenJudgingResponseSubstance', () => {
    const assessment = assessMeaningfulResponse(REQUEST_BODY, RESPONSE_BODY);
    assert.equal(assessment.meaningful, true);
    assert.equal(assessment.reason, null);
    assert.ok(assessment.novelTokens >= EVIDENCE_LIMITS.minNovelTokens);
    assert.ok(assessment.novelRatio >= EVIDENCE_LIMITS.minNovelTokenRatio);
  });

  it('should_failExchange_whenResponseIsNotMeaningful', () => {
    const result = verifyExchange(exchangeOf({ body: 'okay sure yes received done noted thanks acknowledged' }));
    assert.ok(hasCode(result, 'RESPONSE_NOT_MEANINGFUL'));
    assert.equal(result.meaningfulResponse, false);
    assert.equal(result.ok, false);
  });
});

/* ------------------------------------------------------------------ *
 * Host distinctness
 * ------------------------------------------------------------------ */

describe('distinct-host OS checks', () => {
  const nineHosts = () => Array.from({ length: 9 }, (_, index) => makeHost(`host-${index + 1}`, String(index + 1)));

  it('should_proveNineDistinctHosts_whenAllNineChecksDiscriminate', () => {
    const result = verifyHostDistinctness(nineHosts(), { observers: [OBSERVER] });
    assert.deepEqual(codes(result), []);
    assert.equal(result.checksRequired, 9);
    assert.equal(result.distinct.length, 9);
    for (const host of result.hosts) {
      assert.equal(host.checksReported, 9);
      assert.deepEqual(host.missingChecks, []);
      assert.equal(host.independentlyAttested, true);
    }
  });

  it('should_allowDescriptiveChecksToRepeat_acrossMachinesOfTheSameFamily', () => {
    const hosts = nineHosts();
    const platforms = new Set(hosts.map((host) => host.osChecks.osPlatform));
    assert.equal(platforms.size, 1);
    assert.equal(verifyHostDistinctness(hosts, { observers: [OBSERVER] }).distinct.length, 9);
  });

  it('should_reportMissingCheck_whenAHostOmitsOneOfTheNine', () => {
    const hosts = nineHosts();
    delete hosts[3].osChecks.bootId;
    const result = verifyHostDistinctness(hosts, { observers: [OBSERVER] });
    assert.ok(hasCode(result, 'OS_CHECK_MISSING'));
    assert.ok(!result.distinct.includes('host-4'));
    assert.equal(result.distinct.length, 8);
  });

  it('should_denyDistinctness_whenTwoHostsShareADiscriminatingSignal', () => {
    const hosts = nineHosts();
    hosts[1].osChecks.machineId = hosts[0].osChecks.machineId;
    const result = verifyHostDistinctness(hosts, { observers: [OBSERVER] });
    assert.ok(hasCode(result, 'HOST_SIGNAL_SHARED'));
    assert.ok(!result.distinct.includes('host-1'));
    assert.ok(!result.distinct.includes('host-2'));
    assert.equal(result.distinct.length, 7);
  });

  it('should_rejectSelfClaimedHost_whenNoIndependentObserverAttests', () => {
    const hosts = nineHosts();
    hosts[0].attestedBy = ['host-1'];
    const result = verifyHostDistinctness(hosts, { observers: [OBSERVER] });
    assert.ok(hasCode(result, 'HOST_SELF_CLAIMED'));
    assert.ok(!result.distinct.includes('host-1'));
  });

  it('should_reportMissingHosts_whenBundleSuppliesNone', () => {
    const result = verifyHostDistinctness(undefined, { observers: [OBSERVER] });
    assert.ok(hasCode(result, 'HOSTS_MISSING'));
    assert.equal(result.distinct.length, 0);
  });

  it('should_flagUnprovenSeparation_whenOnlyOneHostIsReported', () => {
    const single = [makeHost('host-1', '1')];
    const advisory = verifyHostDistinctness(single, { observers: [OBSERVER] });
    assert.ok(hasCode(advisory, 'CROSS_HOST_SEPARATION_UNPROVEN'));
    assert.equal(advisory.findings.every((finding) => finding.severity === 'advisory'), true);

    const required = verifyHostDistinctness(single, { observers: [OBSERVER], minDistinctHosts: 2 });
    assert.ok(hasCode(required, 'DISTINCT_HOST_FLOOR_UNMET'));
  });

  it('should_rejectDuplicateHostIds_whenReportedTwice', () => {
    const hosts = [makeHost('host-1', '1'), makeHost('host-1', '2')];
    assert.ok(hasCode(verifyHostDistinctness(hosts, { observers: [OBSERVER] }), 'HOST_ID_DUPLICATE'));
  });
});

/* ------------------------------------------------------------------ *
 * Bundle verification
 * ------------------------------------------------------------------ */

describe('mesh evidence bundle', () => {
  it('should_verifyEvery306DirectedRoute_whenTheBundleIsComplete', () => {
    const bundle = buildMeshBundle();
    const report = verifyMeshEvidence(bundle, bundleOptions());

    assert.deepEqual(report.findings, []);
    assert.equal(report.blockingCount, 0);
    assert.equal(report.routes.expectedDirected, 306);
    assert.equal(report.routes.verified, 306);
    assert.equal(report.routes.coverageComplete, true);
    assert.equal(report.routes.missingCount, 0);
    assert.equal(report.endpoints.approved, 18);
    assert.equal(report.endpoints.referenced, 18);
    assert.deepEqual(report.endpoints.unapproved, []);
    assert.equal(report.receipts.total, bundle.receipts.length);
    assert.equal(report.receipts.verified, bundle.receipts.length);
    assert.equal(report.receipts.rejected, 0);
    assert.equal(report.receipts.unique, bundle.receipts.length);
    assert.equal(report.receipts.duplicateIds, 0);
    for (const field of REQUIRED_RECEIPT_FIELDS) {
      assert.equal(report.fieldVerification[field], bundle.receipts.length, `${field} count`);
    }
  });

  it('should_countRoundsWithoutCapping_whenNoCapIsConfigured', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions());
    assert.deepEqual(report.rounds.used, [1, 2, 3]);
    assert.equal(report.rounds.distinctCount, 3);
    assert.equal(report.rounds.highestRound, 3);
    assert.equal(report.rounds.limit, null);
    assert.equal(report.rounds.cap, PEER_ROUND_CAP_UNLIMITED);
    assert.equal(report.rounds.unlimited, true);
    assert.equal(report.rounds.capSource, 'unset');
    assert.deepEqual(report.rounds.beyondCap, []);
    assert.equal(report.rounds.withinBudget, true);
    assert.deepEqual(report.roundPolicy, {
      variable: 'PEER_ROUND_CAP',
      configured: PEER_ROUND_CAP_UNLIMITED,
      unlimited: true,
      source: 'unset',
      valid: true,
      defaultPolicy: PEER_ROUND_CAP_UNLIMITED,
      legacyFiniteCap: 3,
    });
  });

  it('should_verifyBundle_whenAFourthAndLaterRoundAppear', () => {
    const bundle = buildMeshBundle();
    const fourth = makeRequest({
      id: 'rq-round-4',
      from: 'codex',
      to: 'grok-cli',
      round: 4,
      correlationId: 'corr-round-4',
      host: 'host-1',
    });
    const ninth = makeRequest({
      id: 'rq-round-9',
      from: 'codex',
      to: 'grok-cli',
      round: 9,
      correlationId: 'corr-round-9',
      host: 'host-1',
    });
    bundle.receipts.push(
      fourth,
      makeResponse(fourth, { host: 'host-3' }),
      ninth,
      makeResponse(ninth, { host: 'host-3' }),
    );
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.deepEqual(report.findings, []);
    assert.equal(report.blockingCount, 0);
    assert.deepEqual(report.rounds.used, [1, 2, 3, 4, 9]);
    assert.equal(report.rounds.distinctCount, 5);
    assert.equal(report.rounds.highestRound, 9);
    assert.equal(report.rounds.withinBudget, true);
    assert.equal(report.receipts.verified, bundle.receipts.length);
    assert.equal(report.verdict, 'SYNTHETIC_ONLY');
  });

  it('should_countManyRoundsWithoutCapping_whenEvidenceSpreadsWide', () => {
    const bundle = buildMeshBundle({}, { roundSpread: 17 });
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.deepEqual(report.findings, []);
    assert.equal(report.rounds.distinctCount, 17);
    assert.equal(report.rounds.highestRound, 17);
    assert.equal(report.rounds.usedTruncated, false);
    assert.equal(report.rounds.withinBudget, true);
    assert.equal(report.rounds.receiptsWithRound, bundle.receipts.length);
    assert.equal(report.receipts.verified, bundle.receipts.length);
    assert.equal(report.routes.verified, 306);
    assert.ok(report.notes.some((note) => note.includes('counted, not capped')));
  });

  it('should_blockBundle_whenAFourthRoundAppearsUnderAnExplicitCapOfThree', () => {
    const bundle = buildMeshBundle();
    const extra = makeRequest({
      id: 'rq-round-4',
      from: 'codex',
      to: 'grok-cli',
      round: 4,
      correlationId: 'corr-round-4',
      host: 'host-1',
    });
    bundle.receipts.push(extra, makeResponse(extra, { host: 'host-3' }));
    const report = verifyMeshEvidence(bundle, bundleOptions({ peerRoundCap: LEGACY_PEER_ROUND_CAP }));
    assert.ok(report.findings.some((finding) => finding.code === 'ROUND_BUDGET_EXCEEDED'));
    assert.ok(report.findings.some((finding) => finding.code === 'ROUND_OUT_OF_RANGE'));
    assert.equal(report.rounds.limit, 3);
    assert.equal(report.rounds.unlimited, false);
    assert.deepEqual(report.rounds.beyondCap, [4]);
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_verifyTheLegacyBundle_whenTheExplicitCapOfThreeIsHonored', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions({ peerRoundCap: LEGACY_PEER_ROUND_CAP }));
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.rounds.used, [1, 2, 3]);
    assert.equal(report.rounds.limit, 3);
    assert.equal(report.rounds.capSource, 'explicit-finite');
    assert.equal(report.rounds.withinBudget, true);
    assert.equal(report.verdict, 'SYNTHETIC_ONLY');
    assert.ok(report.notes.some((note) => note.includes('PEER_ROUND_CAP=3')));
  });

  it('should_reportTheInvalidCapOnce_whenTheBundleCapCannotBeInterpreted', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions({ peerRoundCap: 0 }));
    const invalid = report.findings.filter((finding) => finding.code === 'PEER_ROUND_CAP_INVALID');
    assert.equal(invalid.length, 1, 'reported once per bundle, not once per receipt');
    assert.equal(invalid[0].severity, 'blocking');
    assert.equal(report.roundPolicy.valid, false);
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_recordReplayDenialAndRecovery_whenAllThreePathsAreEvidenced', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions());
    assert.equal(report.paths.replay.verified, 1);
    assert.equal(report.paths.denial.verified, 1);
    assert.equal(report.paths.recovery.verified, 1);
    assert.equal(report.receipts.byType['replay-attempt'], 1);
    assert.equal(report.receipts.byType.denial, 1);
    assert.equal(report.receipts.byType.recovery, 1);
  });

  it('should_blockBundle_whenAReplayWasAccepted', () => {
    const bundle = buildMeshBundle();
    const accepted = makeReplayAttempt({
      id: 'rp-accepted',
      from: 'codex',
      to: 'claude-code',
      round: 1,
      correlationId: 'corr-replay-accepted',
      host: 'host-1',
      replayOf: 'rq-1',
      outcome: 'accepted',
      code: '200',
    });
    bundle.receipts.push(accepted);
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.ok(report.findings.some((finding) => finding.code === 'REPLAY_NOT_REJECTED'));
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_blockBundle_whenAPathHasNoVerifiedEvidence', () => {
    const bundle = buildMeshBundle();
    bundle.receipts = bundle.receipts.filter((receipt) => receipt.type !== 'replay-attempt');
    const report = verifyMeshEvidence(bundle, bundleOptions());
    const missing = report.findings.filter((finding) => finding.code === 'PATH_EVIDENCE_MISSING');
    assert.equal(missing.length, 1);
    assert.equal(missing[0].subject, 'replay');
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_blockBundle_whenRecoveryReferencesAnUnknownDenial', () => {
    const bundle = buildMeshBundle();
    bundle.receipts = bundle.receipts.filter((receipt) => receipt.id !== 'dn-1');
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.ok(report.findings.some((finding) => finding.code === 'RECOVERY_REFERENCE_UNKNOWN'));
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_blockBundle_whenAReceiptIdRepeats', () => {
    const bundle = buildMeshBundle();
    const duplicate = { ...bundle.receipts[0] };
    bundle.receipts.push(duplicate);
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.ok(report.findings.some((finding) => finding.code === 'DUPLICATE_RECEIPT_ID'));
    assert.equal(report.receipts.duplicateIds, 1);
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_stayBelowLiveVerified_whenEveryReceiptIsSynthetic', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions());
    assert.equal(report.verdict, 'SYNTHETIC_ONLY');
    assert.equal(report.liveVerified, false);
    assert.equal(report.live.receipts, 0);
    assert.equal(report.live.qualifiedPairs, 0);
    assert.deepEqual(report.live.transports, []);
    assert.equal(report.synthetic.receipts, report.receipts.total);
    assert.deepEqual(report.invariants, {
      selfClaimCountedAsVerified: false,
      syntheticCountedAsLive: false,
      verifierMeasurementsTaken: 0,
      deploymentPerformed: false,
    });
  });

  it('should_neverReachLiveVerified_whenSyntheticReceiptsClaimToBeLive', () => {
    const bundle = buildMeshBundle();
    bundle.receipts = bundle.receipts.map((receipt) => ({ ...receipt, mode: 'live' }));
    const report = verifyMeshEvidence(bundle, bundleOptions({ qualifiedLiveTransports: ['telepty-wss'] }));
    assert.equal(report.verdict, 'NOT_VERIFIED');
    assert.equal(report.liveVerified, false);
    assert.equal(report.live.receipts, 0);
  });

  it('should_reportZeroMeasurements_byDefault', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions());
    assert.deepEqual(report.measurements, { count: 0, source: null, values: {} });
    assert.ok(report.notes.some((note) => note.includes('Zero measurements')));
  });

  it('should_ignoreUnattestedMeasurements_whenSupplied', () => {
    const bundle = buildMeshBundle({
      measurements: { attestedBy: 'codex', values: { roundTripMs: 12 } },
    });
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.ok(report.findings.some((finding) => finding.code === 'MEASUREMENTS_UNATTESTED'));
    assert.equal(report.measurements.count, 0);
    assert.equal(report.verdict, 'SYNTHETIC_ONLY');
  });

  it('should_recordAttestedMeasurements_whenAnApprovedObserverSignsThem', () => {
    const bundle = buildMeshBundle({
      measurements: { attestedBy: OBSERVER, values: { observedExchanges: 306, liveConnections: 0 } },
    });
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.equal(report.measurements.count, 2);
    assert.equal(report.measurements.source, OBSERVER);
    assert.equal(report.measurements.values.liveConnections, 0);
  });

  it('should_treatIncompleteCoverageAsAdvisory_untilFullCoverageIsRequired', () => {
    const bundle = buildMeshBundle();
    bundle.receipts = bundle.receipts.filter((receipt) => receipt.correlationId !== 'corr-5');

    const advisory = verifyMeshEvidence(bundle, bundleOptions({ requireFullCoverage: false }));
    const advisoryFinding = advisory.findings.find((finding) => finding.code === 'ROUTE_COVERAGE_INCOMPLETE');
    assert.ok(advisoryFinding);
    assert.equal(advisoryFinding.severity, 'advisory');
    assert.equal(advisory.routes.verified, 305);
    assert.equal(advisory.routes.missingCount, 1);
    assert.equal(advisory.verdict, 'SYNTHETIC_ONLY');

    const strict = verifyMeshEvidence(bundle, bundleOptions({ requireFullCoverage: true }));
    const strictFinding = strict.findings.find((finding) => finding.code === 'ROUTE_COVERAGE_INCOMPLETE');
    assert.equal(strictFinding.severity, 'blocking');
    assert.equal(strict.verdict, 'NOT_VERIFIED');
  });

  it('should_blockBundle_whenNoIndependentObserverIsNamed', () => {
    const report = verifyMeshEvidence(buildMeshBundle({ observers: [] }), bundleOptions());
    assert.ok(report.findings.some((finding) => finding.code === 'OBSERVERS_MISSING'));
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_blockBundle_whenScopeOrReceiptsAreAbsent', () => {
    const empty = verifyMeshEvidence({}, bundleOptions());
    for (const code of ['BUNDLE_TASK_MISSING', 'BUNDLE_SESSION_MISSING', 'BUNDLE_ATTEMPT_MISSING', 'RECEIPTS_MISSING', 'HOSTS_MISSING']) {
      assert.ok(empty.findings.some((finding) => finding.code === code), code);
    }
    assert.equal(empty.verdict, 'NOT_VERIFIED');

    const notAnObject = verifyMeshEvidence('bundle', bundleOptions());
    assert.ok(notAnObject.findings.some((finding) => finding.code === 'BUNDLE_NOT_OBJECT'));
    assert.equal(notAnObject.verdict, 'NOT_VERIFIED');
  });

  it('should_listUnapprovedEndpoints_whenTheBundleReferencesThem', () => {
    const bundle = buildMeshBundle();
    const stray = makeRequest({
      id: 'rq-stray',
      from: 'codex',
      to: 'telepty',
      correlationId: 'corr-stray',
      host: 'host-1',
    });
    bundle.receipts.push(stray);
    const report = verifyMeshEvidence(bundle, bundleOptions());
    assert.ok(report.endpoints.unapproved.includes('telepty'));
    assert.equal(report.verdict, 'NOT_VERIFIED');
  });

  it('should_keepReportSerializable_whenHandedToAnotherSession', () => {
    const report = verifyMeshEvidence(buildMeshBundle(), bundleOptions());
    const roundTripped = JSON.parse(JSON.stringify(report));
    assert.equal(roundTripped.verdict, report.verdict);
    assert.equal(roundTripped.routes.verified, 306);
    assert.equal(roundTripped.schema, 'aigentry.mesh-evidence.report/1');
  });
});
