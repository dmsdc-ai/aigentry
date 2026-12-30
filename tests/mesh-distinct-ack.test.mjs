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
function pair(key = 'first', to = 'claude-code', reuse = false) {
  const from = 'codex';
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
  const token = recognitionToken(request);
  return [request, receipt('response', to, from, {
    body: 'PRIVATE-BODY Amber samples gained twelve distinct blue markings during the morning inspection.',
    recognition: { of: request.id, sender: from, token },
  })];
}

function bundle(receipts = pair()) {
  const osChecks = Object.fromEntries(checks.map(k => [k, 'PRIVATE-OS-' + k]));
  return { ...scope, observers: [observer], hosts: [{ id: 'box', attestedBy: observer, osChecks }], receipts };
}

// Finalize both legs after choosing the ACK. A stale digest must never explain rejection.
function bind(receipt) {
  const digest = receiptDigest(receipt);
  return { ...receipt, digest, attestations: [{ by: receipt.direction.to, digest }] };
}

function evaluate(receipts, prior = null) {
  const data = bundle(receipts.map(bind));
  assert.equal(new Set(data.receipts.map(r => r.digest)).size, receipts.length);
  const json = JSON.stringify(data);
  const input = { path: 'fixture.json', bytes: Buffer.byteLength(json), sha256: sha(json) };
  const options = parseArgs([
    '--input', input.path, '--evaluated-at', '2026-12-15T10:00:00Z', '--allow-partial',
    '--qualified-live-transport', transport, '--task', scope.task,
    '--session', scope.session, '--attempt', scope.attempt,
  ]);
  const evidence = verifyMeshEvidence(data, options);
  const { report } = buildProgressReport({ bundle: data, input, options, prior });
  assert.ok(!JSON.stringify(report).includes('PRIVATE-'), 'private fixture data escaped into QA');
  assert.equal(report.accepted, false);
  return { evidence, report };
}

const route = 'codex->claude-code';
const otherRoute = 'codex->grok-cli';

function checkCredit({ evidence, report }, routes) {
  assert.deepEqual({
    qualified: evidence.live.qualifiedPairs,
    counted: report.progress.directionsLiveCounted,
    routes: report.countedDirections.routes,
    proofs: Object.keys(report.countedDirections.proofs),
  }, { qualified: routes.length, counted: routes.length, routes, proofs: routes });
  assert.equal(report.countedDirections.count, routes.length);
  assert.equal(report.progress.directionsMissing, 306 - routes.length);
  assert.equal(report.missingDirections.routes.includes(route), !routes.includes(route));
}

for (const reverse of [false, true]) {
  const order = reverse ? 'response first' : 'request first';
  const exchange = reuse => {
    const legs = pair('first', 'claude-code', reuse);
    return reverse ? legs.reverse() : legs;
  };

  test('one witness with distinct ACKs qualifies, ' + order, () => {
    checkCredit(evaluate(exchange(false)), [route]);
  });

  test('one witness repeating the same ACK within a correlation earns zero credit, ' + order, () => {
    const result = evaluate(exchange(true));
    checkCredit(result, []);
    assert.deepEqual(result.report.replayProofIds, []);
  });

  test('only the unrelated exchange contributes a route and replay history, ' + order, () => {
    const control = pair('second', 'grok-cli');
    const clean = evaluate(control);
    checkCredit(clean, [otherRoute]);
    const mixed = evaluate([...exchange(true), ...control]);
    checkCredit(mixed, [otherRoute]);
    assert.deepEqual(mixed.report.countedDirections, clean.report.countedDirections);
    assert.deepEqual(new Set(mixed.report.replayProofIds), new Set(clean.report.replayProofIds));
  });
}

test('prior accepted observation cannot qualify a fresh exchange under new IDs', () => {
  const first = pair();
  const clean = evaluate(first);
  checkCredit(clean, [route]);
  const prior = {
    inputSha256: clean.report.input.sha256,
    proofIds: new Set(clean.report.replayProofIds),
  };
  const fresh = pair('fresh');
  checkCredit(evaluate(fresh, prior), [route]);
  fresh[1].liveProof.modelAcknowledgment = first[0].liveProof.modelAcknowledgment;
  const { report } = evaluate(fresh, prior);
  assert.equal(report.progress.directionsLiveCounted, 0);
  assert.deepEqual(report.countedDirections, { count: 0, routes: [], proofs: {} });
  assert.deepEqual(new Set(report.replayProofIds), prior.proofIds);
});
