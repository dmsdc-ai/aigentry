import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildProgressReport, parseArgs } from '../qa/mesh/verify-live.mjs';

import { receiptDigest, recognitionToken, verifyMeshEvidence } from '../modules/permissions/mesh-evidence.mjs';

const scope = { task: '1335', session: 'offline', attempt: 'one' };
const transport = 'offline-contract';
const observer = 'witness';
const sha = value => createHash('sha256').update(value).digest('hex');
const checks = 'machineId bootId hostName primaryInterfaceFingerprint rootFilesystemId installTimestamp osPlatform osRelease kernelBuild'.split(' ');

// Independent wire fixtures. The live label exercises the parser only.
function pair(key = 'first', { reuse = true, recovery = false } = {}) {
  const from = 'codex';
  const to = 'claude-code';
  function receipt(type, sender, receiver, payload) {
    return {
      ...scope, type, id: key + '-' + type, correlationId: key, round: 4,
      direction: { from: sender, to: receiver }, host: 'box',
      purpose: type === 'request' ? 'information-query' : 'information-response',
      issuedAt: '2026-12-15T09:00:00Z', expiry: '2026-12-15T11:00:00Z',
      mode: 'live', transport, payload,
      liveProof: { observedBy: observer, modelAcknowledgment: 'PRIVATE-ACK-' + key + (reuse ? 'request' : type) },
    };
  }
  const request = receipt('request', from, to, { challenge: 'nonce-' + key, body: 'Which sample changed?' });
  if (recovery) {
    request.type = 'recovery';
    request.purpose = 'recovery-notice';
    request.recovers = 'denied';
  }
  const token = recognitionToken(request);
  return [request, receipt('response', to, from, {
    body: 'PRIVATE-BODY Amber samples gained twelve distinct blue markings during the morning inspection.',
    recognition: { of: request.id, sender: from, token },
  })];
}

function bundle(receipts) {
  const osChecks = Object.fromEntries(checks.map(k => [k, 'PRIVATE-OS-' + k]));
  return { ...scope, observers: [observer, 'second-witness'], hosts: [{ id: 'box', attestedBy: observer, osChecks }], receipts };
}

// Finalize both legs after choosing the ACK. A stale digest must never explain rejection.
function bind(receipt) {
  const digest = receiptDigest(receipt);
  return { ...receipt, digest, attestations: [{ by: receipt.direction.to, digest }] };
}

function evaluate(receipts, cap = 'unlimited') {
  const data = bundle(receipts.map(bind));
  assert.equal(new Set(data.receipts.map(r => r.digest)).size, receipts.length);
  const json = JSON.stringify(data);
  const input = { path: 'fixture.json', bytes: Buffer.byteLength(json), sha256: sha(json) };
  const options = parseArgs([
    '--peer-round-cap', cap, '--input', input.path, '--evaluated-at', '2026-12-15T10:00:00Z', '--allow-partial',
    '--qualified-live-transport', transport, '--task', scope.task,
    '--session', scope.session, '--attempt', scope.attempt,
  ]);
  const evidence = verifyMeshEvidence(data, options);
  const { report } = buildProgressReport({ bundle: data, input, options, prior: null });
  assert.ok(!JSON.stringify([report, evidence]).includes('PRIVATE-'), 'private fixture data escaped into QA');
  assert.equal(report.accepted, false);
  return { evidence, report };
}

const route = 'codex->claude-code';

function checkCredit({ evidence, report }, count) {
  assert.equal(evidence.live.qualifiedPairs, count);
  assert.equal(report.progress.directionsLiveCounted, count);
  assert.equal(report.progress.directionsMissing, 306 - count);
  assert.deepEqual(report.countedDirections.routes, count ? [route] : []);
  if (!count) {
    assert.deepEqual(report.countedDirections.proofs, {});
    assert.deepEqual(report.replayProofIds, []);
  }
}

function checkReuse(result) {
  const { evidence } = result;
  assert.equal(evidence.receipts.verified, evidence.receipts.total);
  const item = evidence.exchanges.items.find(entry => entry.correlationId === 'first');
  assert.equal(item.mode, 'live');
  assert.equal(item.receiptsVerified, true);
  assert.equal(item.recognized, true);
  assert.equal(item.meaningfulResponse, true);
  assert.equal(item.verified, false);
  assert.ok(evidence.findings.some(f => f.code === 'LIVE_PROOF_REUSED' && f.severity === 'blocking'));
}

for (const variant of ['whitespace', 'metadata']) {
  test('one observation still collides after changing ' + variant, () => {
    const legs = pair();
    const proof = legs[1].liveProof;
    if (variant === 'whitespace') {
      proof.observedBy = '  witness  ';
      proof.modelAcknowledgment = '\t' + proof.modelAcknowledgment + '  ';
    } else {
      proof.note = 'PRIVATE-unverified-extra';
    }
    const result = evaluate(legs);
    checkReuse(result);
    checkCredit(result, 0);
  });
}

test('two approved observers may independently report the same ACK text', () => {
  const legs = pair();
  legs[1].liveProof.observedBy = 'second-witness';
  const result = evaluate(legs);
  checkCredit(result, 1);
  assert.equal(result.evidence.exchanges.verified, 1);
  assert.ok(!result.evidence.findings.some(f => f.code === 'LIVE_PROOF_REUSED'));
});

test('only the valid sibling supplies proofs on a shared route in either order', () => {
  const good = pair('sibling', { reuse: false });
  const clean = evaluate(good);
  checkCredit(clean, 1);
  assert.ok(clean.report.replayProofIds.length > 0);
  for (const receipts of [[...pair(), ...good], [...good, ...pair()]]) {
    const result = evaluate(receipts);
    checkReuse(result);
    checkCredit(result, 1);
    assert.equal(result.evidence.exchanges.verified, 1);
    assert.deepEqual(result.report.countedDirections, clean.report.countedDirections);
    assert.deepEqual(new Set(result.report.replayProofIds), new Set(clean.report.replayProofIds));
  }
});

test('recovery needs a distinct response observation and retains denial and recovery receipts', () => {
  const [base] = pair('prior');
  const denial = {
    ...base, type: 'denial', purpose: 'denial-notice', id: 'denied', round: 3,
    issuedAt: '2026-12-15T08:59:00Z', reason: 'trust-grant-absent', code: '403',
    payload: { note: 'request denied before reservation' },
  };
  for (const reuse of [false, true]) {
    const result = evaluate([denial, ...pair('first', { recovery: true, reuse })]);
    assert.equal(result.evidence.paths.denial.verified, 1);
    assert.equal(result.evidence.paths.recovery.verified, 1);
    assert.equal(result.evidence.receipts.verified, 3);
    if (reuse) checkReuse(result);
    checkCredit(result, reuse ? 0 : 1);
  }
});

test('round four respects an explicit finite cap independently of ACK identity', () => {
  const legs = pair('clean', { reuse: false });
  checkCredit(evaluate(legs, '4'), 1);
  const capped = evaluate(legs, '3');
  assert.deepEqual(capped.evidence.rounds.beyondCap, [4]);
  assert.ok(capped.evidence.findings.some(f => f.code === 'ROUND_OUT_OF_RANGE'));
  checkCredit(capped, 0);
  const reused = evaluate(pair(), '4');
  checkReuse(reused);
  checkCredit(reused, 0);
});

for (const modes of [['synthetic', 'synthetic'], ['live', 'synthetic'], ['synthetic', 'live']]) {
  test('identical proof fields preserve verified exchange progress for ' + modes.join('/'), () => {
    const legs = pair();
    legs.forEach((leg, index) => {
      leg.mode = modes[index];
      if (leg.mode === 'synthetic') leg.transport = 'local-file-mailbox';
    });
    const result = evaluate(legs);
    checkCredit(result, 0);
    assert.equal(result.evidence.exchanges.verified, 1);
    assert.equal(result.evidence.exchanges.items[0].mode, 'synthetic');
    assert.equal(result.report.progress.directionsWithVerifiedExchange, 1);
    assert.equal(result.report.progress.directionsSyntheticOnly, modes.includes('live') ? 0 : 1);
    assert.ok(!result.evidence.findings.some(f => f.code === 'LIVE_PROOF_REUSED'));
  });
}
