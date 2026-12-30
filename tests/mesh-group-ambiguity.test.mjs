import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildProgressReport, parseArgs } from '../qa/mesh/verify-live.mjs';
import {
  OS_DISTINCTNESS_CHECKS, receiptDigest, recognitionToken, verifyMeshEvidence,
} from '../modules/permissions/mesh-evidence.mjs';

const scope = { task: '1335', session: 'offline', attempt: 'one' };
const transport = 'offline-contract';
const observer = 'witness';
const osChecks = Object.fromEntries(OS_DISTINCTNESS_CHECKS.map(key => [key, 'fixture-' + key]));

// The live label exercises offline accounting only. Each leg has its own observation.
function pair(correlationId, from = 'codex', to = 'claude-code') {
  function leg(type, direction, purpose, payload) {
    const id = correlationId + '-' + type;
    return {
      ...scope, id, correlationId, type, direction, purpose, payload, round: 4,
      issuedAt: '2026-12-15T09:00:00Z', expiry: '2026-12-15T11:00:00Z',
      host: 'box', mode: 'live', transport,
      liveProof: { observedBy: observer, modelAcknowledgment: 'ack-' + id },
    };
  }
  const request = leg('request', { from, to }, 'information-query', {
    challenge: 'nonce-' + correlationId, body: 'Which sample changed?',
  });
  const response = leg('response', { from: to, to: from }, 'information-response', {
    recognition: { of: request.id, sender: from, token: recognitionToken(request) },
    body: 'Amber samples gained twelve distinct blue markings during the morning inspection.',
  });
  return [request, response];
}

function evaluate(legs) {
  const receipts = legs.map(leg => {
    const digest = receiptDigest(leg);
    return { ...leg, digest, attestations: [{ by: leg.direction.to, digest }] };
  });
  const bundle = { ...scope, observers: [observer], hosts: [{ id: 'box', attestedBy: observer, osChecks }], receipts };
  const json = JSON.stringify(bundle);
  const input = { path: 'fixture.json', bytes: Buffer.byteLength(json), sha256: createHash('sha256').update(json).digest('hex') };
  const options = parseArgs([
    '--input', input.path, '--evaluated-at', '2026-12-15T10:00:00Z', '--allow-partial',
    '--task', scope.task, '--session', scope.session, '--attempt', scope.attempt,
    '--qualified-live-transport', transport, '--peer-round-cap', 'unlimited',
  ]);
  const evidence = verifyMeshEvidence(bundle, options);
  const { report } = buildProgressReport({ bundle, input, options, prior: null });
  assert.equal(evidence.receipts.unique, legs.length);
  assert.equal(evidence.receipts.verified, legs.length);
  assert.equal(report.accepted, false);
  return { evidence, report };
}

const controls = [
  ['alone', [], []],
  ['unrelated route', pair('other', 'claude-code', 'codex'), ['claude-code->codex']],
  ['same route', pair('sibling'), ['codex->claude-code']],
];

for (const [label, clean, routes] of controls) {
  for (const duplicate of ['request', 'response']) {
    for (const reverse of [false, true]) {
      test(`ambiguous ${duplicate}, ${label}, ${reverse ? 'reverse' : 'forward'} order`, () => {
        const group = pair('ambiguous');
        const original = group.find(leg => leg.type === duplicate);
        // Duplicate the role only. Both replies recognize the same request.
        const extra = {
          ...original, id: original.id + '-extra',
          liveProof: { observedBy: observer, modelAcknowledgment: 'ack-extra' },
        };
        if (duplicate === 'request') extra.payload = { ...original.payload, challenge: 'nonce-extra' };
        const legs = [...group, extra, ...clean];
        const { evidence, report } = evaluate(reverse ? legs.reverse() : legs);
        assert.ok(evidence.findings.some(f => f.code === 'CORRELATION_GROUP_AMBIGUOUS'
          && f.subject === 'ambiguous' && f.severity === 'blocking'));
        assert.equal(evidence.liveVerified, false);
        assert.equal(report.liveVerified, false);

        const count = routes.length;
        assert.deepEqual(report.countedDirections.routes, routes);
        assert.equal(report.progress.directionsLiveCounted, count);
        assert.equal(report.progress.directionsMissing, 306 - count);
        if (count) {
          const control = evaluate(clean);
          assert.equal(control.evidence.routes.verified, 1);
          assert.ok(control.report.replayProofIds.length > 0);
          assert.deepEqual(report.countedDirections, control.report.countedDirections);
          assert.deepEqual(report.replayProofIds, control.report.replayProofIds);
        } else {
          assert.deepEqual(report.countedDirections.proofs, {});
          assert.deepEqual(report.replayProofIds, []);
        }

        assert.equal(evidence.routes.verified, count, 'verified routes must exclude ambiguous groups');
        assert.equal(evidence.routes.missingCount, 306 - count);
        assert.equal(evidence.live.qualifiedPairs, count);
        assert.equal(report.progress.directionsWithVerifiedExchange, count);
        assert.equal(report.counts.live.qualifiedPairs, count);
        assert.equal(report.counts.exchanges.verified, count);
        assert.equal(evidence.exchanges.verified, count);
        assert.deepEqual(evidence.exchanges.items.filter(item => item.verified).map(item => item.correlationId),
          count ? [clean[0].correlationId] : []);
      });
    }
  }
}
