import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../qa/mesh/verify-live.mjs', import.meta.url));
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

function run(data, { expected = scope, qualify = transport, prior, edit, extra = [], status = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'PRIVATE-DIR-'));
  try {
    const input = join(dir, 'bundle.json');
    const receipts = data.receipts.map(bind);
    edit?.(receipts);
    writeFileSync(input, JSON.stringify({ ...data, receipts }));
    const args = [cli, '--input', input, '--evaluated-at', '2026-12-15T10:00:00Z', '--allow-partial'];
    for (const [key, value] of Object.entries(expected)) args.push('--' + key, value);
    if (qualify) args.push('--qualified-live-transport', qualify);
    if (prior) {
      const path = join(dir, 'prior.json');
      writeFileSync(path, JSON.stringify(prior));
      args.push('--prior-report', path);
    }
    const result = spawnSync(process.execPath, [...args, ...extra], {
      cwd: dir, env: {}, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(result.error);
    assert.ok(!/PRIVATE-|sk-test-secret-canary|person@example\.invalid/.test(result.stdout + result.stderr),
      'private fixture data escaped into CLI output');
    assert.equal(result.status, status);
    if (status === 2) return;
    const report = JSON.parse(result.stdout);
    assert.equal(report.schema, 'aigentry.mesh-live-progress/1');
    assert.equal(report.accepted, false);
    assert.equal(report.input.path, null);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkRoutes(report, routes) {
  assert.equal(report.progress.directionsRequired, 306);
  assert.equal(report.progress.directionsLiveCounted, routes.length);
  assert.equal(report.countedDirections.count, routes.length);
  assert.deepEqual(report.countedDirections.routes, routes);
  assert.deepEqual(Object.keys(report.countedDirections.proofs), routes);
  assert.equal(report.progress.directionsMissing, 306 - routes.length);
  assert.equal(report.missingDirections.count, 306 - routes.length);
  assert.equal(new Set([...routes, ...report.missingDirections.routes]).size, 306);
}

test('round four counts one ordered route once across two exchanges', () => {
  const data = bundle([...pair(), ...pair('second')]);
  const report = run(data);
  assert.equal(report.counts.exchanges.verified, 2);
  checkRoutes(report, ['codex->claude-code']);
  checkRoutes(run(data, { extra: ['--peer-round-cap', '3'] }), []);
});

const invalid = [
  ['synthetic pair', b => b.receipts.forEach(r => { r.mode = 'synthetic'; })],
  ['mixed modes', b => { b.receipts[1].mode = 'synthetic'; }],
  ['unqualified transport', null, { qualify: null }],
  ['missing response', b => b.receipts.pop()],
  ['missing acknowledgment', b => delete b.receipts[1].liveProof.modelAcknowledgment],
  ['expired at evaluation', b => { b.receipts[0].expiry = '2026-12-15T10:00:00Z'; }],
  ['wrong attempt', b => { b.receipts[1].attempt = 'two'; }],
  ['wrong reverse sender', b => { b.receipts[1].direction.from = 'grok-cli'; }],
  ['wrong recognition', b => { b.receipts[1].payload.recognition.token = 'wrong'; }],
  ['bare acknowledgment', b => { b.receipts[1].payload.body = 'OK'; }],
  ['changed after binding', null, { edit: ([r]) => { r.payload.body = 'changed'; } }],
  ['self attestation', null, { edit: ([r]) => { r.attestations[0].by = r.direction.from; } }],
  ['observer alone', null, { edit: ([r]) => { r.attestations[0].by = observer; } }],
  ['observer plus rejected counterparty', null, { edit: ([r]) => {
    r.attestations[0].digest = '0'.repeat(64);
    r.attestations.push({ by: observer, digest: r.digest });
  } }],
  ['missing hosts', b => delete b.hosts],
  ['missing host check', b => delete b.hosts[0].osChecks.bootId],
  ['self-attested host', b => { b.hosts[0].attestedBy = 'box'; }],
  ['missing bundle session', b => delete b.session],
  ['duplicate response', b => b.receipts.push(b.receipts[1])],
  ['ambiguous response', b => b.receipts.push({ ...b.receipts[1], id: 'another' })],
  ['shared challenge', b => b.receipts.push(...pair('second', 'grok-cli', 'nonce-first'))],
  ['shared observation', b => {
    const second = pair('second', 'grok-cli');
    second[0].liveProof = b.receipts[0].liveProof;
    b.receipts.push(...second);
  }],
  ...Object.keys(scope).map(key => ['operator mismatch ' + key, null, { expected: { ...scope, [key]: 'other' } }]),
  ...['in-process', 'mock-stream', 'local-file-mailbox', 'fixture-ingress', 'memory-ledger', 'simulated']
    .map(name => [name, b => b.receipts.forEach(r => { r.transport = name; }), { qualify: name }]),
];

// Count each invalid bundle once even if several directions escaped.
test('invalid bundles contribute zero live directions', t => {
  const counted = [];
  const inconsistent = [];
  for (const [name, mutate, options] of invalid) {
    const data = bundle();
    mutate?.(data);
    const report = run(data, options);
    if (report.progress.directionsLiveCounted > 0) counted.push(name);
    else {
      try { checkRoutes(report, []); } catch { inconsistent.push(name); }
    }
  }
  t.diagnostic('invalid bundles counted = ' + counted.length + '/' + invalid.length);
  assert.deepEqual({ counted, inconsistent }, { counted: [], inconsistent: [] });
});

test('prior proof replay survives file changes', () => {
  const prior = run(bundle());
  checkRoutes(prior, ['codex->claude-code']);
  for (const data of [bundle(), { ...bundle(), note: 'different bytes' }]) {
    const report = run(data, { prior });
    checkRoutes(report, []);
    assert.ok(report.counts.blocking.replayed > 0);
  }
});

test('refused observer-only evidence is not synthetic transport', () => {
  const report = run(bundle(), { edit: ([r]) => { r.attestations[0].by = observer; } });
  checkRoutes(report, []);
  assert.equal(report.progress.directionsSyntheticOnly, 0);
});

test('private finding subjects stay out of reports', () => {
  const data = bundle();
  data.receipts[1].id = 'person@example.invalid';
  delete data.receipts[1].expiry;
  run(data);
});

test('usage errors do not echo credential-like arguments', () => {
  run(bundle(), { extra: ['--sk-test-secret-canary'], status: 2 });
});
