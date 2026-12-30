import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildProgressReport, parseArgs } from '../qa/mesh/verify-live.mjs';

const scope = { task: '1335', session: 'offline', attempt: 'one' };
const transport = 'offline-contract';
const observer = 'witness';
const sha = value => createHash('sha256').update(value).digest('hex');
const checks = 'machineId bootId hostName primaryInterfaceFingerprint rootFilesystemId installTimestamp osPlatform osRelease kernelBuild'.split(' ');

// Independent wire fixtures. The live label exercises the parser only.
function pair(key = 'first', to = 'claude-code', challenge = 'nonce-' + key) {
  const from = 'codex';
  function receipt(type, sender, receiver, payload) {
    return {
      ...scope, type, id: key + '-' + type, correlationId: key, round: 4,
      direction: { from: sender, to: receiver }, host: 'box',
      purpose: type === 'request' ? 'information-query' : 'information-response',
      issuedAt: '2026-12-15T09:00:00Z', expiry: '2026-12-15T11:00:00Z',
      mode: 'live', transport, payload,
      liveProof: { observedBy: observer, modelAcknowledgment: 'PRIVATE-ACK-' + key + type },
    };
  }
  const request = receipt('request', from, to, { challenge, body: 'Which sample changed?' });
  const token = sha([request.id, key, challenge].join('\0')).slice(0, 32);
  return [request, receipt('response', to, from, {
    body: 'PRIVATE-BODY Amber samples gained twelve distinct blue markings during the morning inspection.',
    recognition: { of: request.id, sender: from, token },
  })];
}

function bundle(receipts = pair()) {
  const osChecks = Object.fromEntries(checks.map(k => [k, 'PRIVATE-OS-' + k]));
  return { ...scope, observers: [observer], hosts: [{ id: 'box', attestedBy: observer, osChecks }], receipts };
}

function bind(receipt) {
  const digest = sha(JSON.stringify(receipt, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
      : value));
  return { ...receipt, digest, attestations: [{ by: receipt.direction.to, digest }] };
}

function progress(receipts) {
  const data = bundle(receipts.map(bind));
  const json = JSON.stringify(data);
  const input = { path: 'fixture.json', bytes: Buffer.byteLength(json), sha256: sha(json) };
  const options = parseArgs([
    '--input', input.path, '--evaluated-at', '2026-12-15T10:00:00Z', '--allow-partial',
    '--qualified-live-transport', transport, '--task', scope.task,
    '--session', scope.session, '--attempt', scope.attempt,
  ]);
  return buildProgressReport({ bundle: data, input, options, prior: null }).report;
}

const original = pair();
const control = pair('second', 'grok-cli');
const affectedRoute = 'codex->claude-code';

function replay(request) {
  return {
    ...scope, id: 'rp-accepted', type: 'replay-attempt', correlationId: 'corr-replay-accepted',
    direction: request.direction, round: request.round, host: request.host,
    issuedAt: '2026-12-15T09:05:00Z', expiry: request.expiry,
    purpose: 'connection-evidence', mode: 'synthetic', transport: 'local-file-mailbox',
    replayOf: request.id, outcome: 'accepted', code: '200',
    payload: { note: 'duplicate frame replayed against the destination session' },
  };
}

test('both independent exchanges qualify before replay', () => {
  const clean = progress([...original, ...control]);
  assert.deepEqual(new Set(clean.countedDirections.routes), new Set([affectedRoute, 'codex->grok-cli']));
  assert.equal(clean.progress.directionsLiveCounted, 2);
  assert.ok(clean.replayProofIds.includes(clean.countedDirections.proofs[affectedRoute]));
});

for (const [name, others] of [['alone', []], ['with an unrelated exchange', control]]) {
  test('accepted replay excludes the referenced exchange and its proofs ' + name, () => {
    const actual = progress([...original, ...others, replay(original[0])]);
    assert.equal(actual.accepted, false);
    assert.ok(actual.findings.upstream.some(f => f.code === 'REPLAY_NOT_REJECTED' && f.severity === 'blocking'));
    assert.ok(!actual.findings.upstream.some(f => f.code === 'REPLAY_REFERENCE_UNKNOWN'));
    assert.equal(actual.progress.directionsLiveCounted, others.length ? 1 : 0);
    assert.ok(actual.missingDirections.routes.includes(affectedRoute));
    const expected = others.length ? progress(others) : null;
    assert.deepEqual(actual.countedDirections, expected?.countedDirections ?? { count: 0, routes: [], proofs: {} });
    assert.deepEqual(new Set(actual.replayProofIds), new Set(expected?.replayProofIds ?? []));
  });
}
