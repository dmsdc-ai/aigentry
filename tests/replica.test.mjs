/**
 * node --test cases for modules/sync/replica.mjs.
 * Offline only: stub store, synthetic ids, in-process injected identities.
 * No real devices, no secrets, no network, no filesystem writes.
 *
 * Contract note: the authenticated payload now binds
 * the sending device for both push and pull, so the helpers below sign
 * `{ changeId, device, source, kind, id, base, body }` and
 * `{ pull: true, device, since }`. Identical retries reuse the original
 * receipt without writing to the store.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCoordinator, __internals } from '../modules/sync/replica.mjs';

const { canonical } = __internals;

/** Stub single-writer store: one durable slot, JSON round-trip models a restart. */
function createStubStore() {
  let slot = null;
  let commits = 0;
  return {
    read: () => (slot === null ? null : JSON.parse(slot)),
    commit(doc) {
      slot = JSON.stringify(doc);
      commits += 1;
      return `commit-${commits}`;
    },
    commitCount: () => commits,
    raw: () => slot, // test-only: inspects exactly what was made durable
  };
}

/** Synthetic in-process identity. `key` is a test label, not a credential. */
function makeIdentity(deviceId, source) {
  const key = `synthetic-${deviceId}`;
  const sign = (payload) => createHash('sha256').update(`${key}\n${canonical(payload)}`).digest('hex');
  return { deviceId, source, sign, verify: (payload, proof) => proof === sign(payload) };
}

function delivery(identity, fields) {
  const payload = {
    changeId: fields.changeId,
    device: identity.deviceId,
    source: fields.source ?? identity.source,
    kind: fields.kind ?? 'task',
    id: fields.id,
    base: fields.base,
    body: fields.body,
  };
  return { ...payload, proof: identity.sign(payload) };
}

const pullArgs = (identity, since = 0) => ({
  device: identity.deviceId,
  since,
  proof: identity.sign({ pull: true, device: identity.deviceId, since }),
});

function harness() {
  const store = createStubStore();
  const device = makeIdentity('dev-a', 'current');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(device);
  return { store, device, coordinator };
}

test('creation at base 0 commits revision 1 with a durable ack', () => {
  const { coordinator, device } = harness();
  const r = coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  assert.equal(r.status, 'committed');
  assert.equal(r.revision, 1);
  assert.match(r.ack.commit, /^commit-\d+$/);
  const [entity] = coordinator.snapshot().entities;
  assert.deepEqual(entity.body, { title: 'alpha' });
  assert.equal(entity.id, 101);
});

test('replaying the same changeId is idempotent and stable', () => {
  const { coordinator, device, store } = harness();
  const d = delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } });
  const first = coordinator.apply(d);
  const before = store.commitCount();
  const durable = store.raw();
  const second = coordinator.apply(d);
  assert.equal(second.status, 'committed');
  assert.equal(second.revision, first.revision);
  assert.equal(second.replayed, true);
  assert.equal(coordinator.snapshot().entities[0].history.length, 1);
  assert.ok(first.ack.commit);
  assert.deepEqual(second.ack, first.ack);
  assert.equal(store.commitCount(), before, 'identical replay must not write metadata');
  assert.equal(store.raw(), durable);
});

test('unchanged retry under a new changeId creates no new revision', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  const retry = coordinator.apply(delivery(device, { changeId: 'c2', id: 101, base: 1, body: { title: 'alpha' } }));
  assert.equal(retry.status, 'unchanged');
  assert.equal(retry.revision, 1);
  assert.ok(retry.ack.commit);
  assert.equal(coordinator.snapshot().entities[0].history.length, 1);
});

test('a stale base conflicts and retains both sides', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  coordinator.apply(delivery(device, { changeId: 'c2', id: 101, base: 1, body: { title: 'beta' } }));
  const conflict = coordinator.apply(delivery(device, { changeId: 'c3', id: 101, base: 1, body: { title: 'gamma' } }));
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.retains, 'both');
  const [entity] = coordinator.snapshot().entities;
  assert.deepEqual(entity.body, { title: 'beta' }, 'head is preserved');
  assert.deepEqual(entity.retained.map((r) => r.body), [{ title: 'gamma' }], 'divergent edit is retained');
  assert.equal(coordinator.snapshot().conflicts.length, 1);
});

test('a tampered replay of a known changeId is quarantined and never applied', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  const tampered = coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'evil' } }));
  assert.equal(tampered.status, 'quarantined');
  assert.equal(tampered.reason, 'tampered-replay');
  assert.equal(tampered.ack, null);
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'alpha' });
});

test('every delivery is device-verified: forged proof and unknown device are quarantined', () => {
  const { coordinator, device } = harness();
  const forged = delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } });
  forged.body = { title: 'swapped-after-signing' };
  const bad = coordinator.apply(forged);
  assert.equal(bad.status, 'quarantined');
  assert.equal(bad.reason, 'bad-proof');

  const stranger = makeIdentity('dev-x', 'current'); // never registered
  const unknown = coordinator.apply(delivery(stranger, { changeId: 'c2', id: 102, base: 0, body: { title: 'x' } }));
  assert.equal(unknown.status, 'quarantined');
  assert.equal(unknown.reason, 'unknown-device');
  assert.equal(coordinator.snapshot().entities.length, 0);
});

test('offline edit survives a serialized restart and is acked only on reconnect commit', () => {
  const { coordinator, device, store } = harness();
  coordinator.goOffline();
  const queued = coordinator.apply(delivery(device, { changeId: 'c1', id: 'note-7', kind: 'note', base: 0, body: { text: 'offline' } }));
  assert.equal(queued.status, 'queued');
  assert.equal(queued.ack, null, 'no ack before a durable commit of the change');
  assert.equal(coordinator.snapshot().entities.length, 0);

  const restarted = createCoordinator({ store }); // same durable slot, fresh process
  restarted.registerDevice(device); // identities are re-injected in-process
  assert.equal(restarted.pending().length, 1, 'queued edit is durable across restart');

  const { flushed } = restarted.reconnect();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].status, 'committed');
  assert.ok(flushed[0].ack.commit, 'ack appears only once the change is committed');
  assert.equal(restarted.pending().length, 0);
  const [entity] = restarted.snapshot().entities;
  assert.equal(entity.kind, 'note');
  assert.deepEqual(entity.body, { text: 'offline' });
});

test('pull returns committed heads and retained conflict sides after the cursor', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  const firstPull = coordinator.pull(pullArgs(device, 0));
  assert.equal(firstPull.status, 'ok');
  assert.equal(firstPull.changes.length, 1);

  const cursor = firstPull.cursor;
  coordinator.apply(delivery(device, { changeId: 'c2', id: 101, base: 0, body: { title: 'divergent' } }));
  const second = coordinator.pull(pullArgs(device, cursor));
  assert.equal(second.changes.length, 1);
  assert.equal(second.changes[0].retained, true);

  const unsigned = coordinator.pull({ device: device.deviceId, proof: 'wrong', since: 0 });
  assert.equal(unsigned.status, 'quarantined', 'pull deliveries are verified too');
});

test('revocation quarantines the device and re-approval does not clear it', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  coordinator.revokeDevice(device.deviceId, 'key-withdrawn');

  const afterRevoke = coordinator.apply(delivery(device, { changeId: 'c2', id: 101, base: 1, body: { title: 'beta' } }));
  assert.equal(afterRevoke.status, 'quarantined');
  assert.equal(afterRevoke.reason, 'revoked-device');

  const reapproved = coordinator.registerDevice(device);
  assert.equal(reapproved.status, 'approved');
  assert.equal(reapproved.quarantined, true, 'quarantine outlives re-approval');
  const stillBlocked = coordinator.apply(delivery(device, { changeId: 'c3', id: 101, base: 1, body: { title: 'beta' } }));
  assert.equal(stillBlocked.status, 'quarantined');
  assert.equal(stillBlocked.reason, 'device-quarantined');
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'alpha' });
});

test('quarantine clears only through an explicit reviewed recovery', () => {
  const { coordinator, device } = harness();
  coordinator.revokeDevice(device.deviceId);
  assert.equal(coordinator.recoverDevice(device.deviceId, { reviewedBy: 'reviewer-1' }).status, 'not-approved');
  coordinator.registerDevice(device);
  assert.throws(() => coordinator.recoverDevice(device.deviceId), TypeError, 'reviewedBy is mandatory');

  const recovered = coordinator.recoverDevice(device.deviceId, { reviewedBy: 'reviewer-1', note: 'synthetic review' });
  assert.equal(recovered.status, 'recovered');
  const ok = coordinator.apply(delivery(device, { changeId: 'c9', id: 101, base: 0, body: { title: 'post-recovery' } }));
  assert.equal(ok.status, 'committed');
  assert.deepEqual(coordinator.snapshot().recoveries.map((r) => r.reviewedBy), ['reviewer-1']);
});

test('source and id identity keep current/legacy and number/string entities distinct', () => {
  const store = createStubStore();
  const current = makeIdentity('dev-a', 'current');
  const legacy = makeIdentity('dev-b', 'legacy');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(current);
  coordinator.registerDevice(legacy);

  coordinator.apply(delivery(current, { changeId: 'c1', id: 7, base: 0, body: { title: 'numeric current' } }));
  coordinator.apply(delivery(current, { changeId: 'c2', id: '7', base: 0, body: { title: 'string current' } }));
  coordinator.apply(delivery(legacy, { changeId: 'c3', id: 7, base: 0, body: { title: 'numeric legacy' } }));
  coordinator.apply(delivery(current, { changeId: 'c4', id: 7, kind: 'note', base: 0, body: { text: 'note 7' } }));

  const keys = coordinator.snapshot().entities.map((e) => e.key).sort();
  assert.equal(new Set(keys).size, 4);
  assert.deepEqual(keys, ['current/note/n:7', 'current/task/n:7', 'current/task/s:7', 'legacy/task/n:7']);
});

test('malformed deliveries fail fast without touching the store', () => {
  const { coordinator, device, store } = harness();
  const before = store.commitCount();
  const cases = [
    [{ changeId: 'c1', id: 1, base: -1, body: {} }, 'bad-base'],
    [{ changeId: 'c1', id: 1, base: 1.5, body: {} }, 'bad-base'],
    [{ changeId: 'c1', id: 1, kind: 'epic', base: 0, body: {} }, 'bad-kind'],
    [{ changeId: 'c1', id: '', base: 0, body: {} }, 'bad-id'],
    [{ changeId: '', id: 1, base: 0, body: {} }, 'bad-changeId'],
  ];
  for (const [fields, reason] of cases) {
    const r = coordinator.apply(delivery(device, fields));
    assert.equal(r.status, 'rejected');
    assert.equal(r.reason, reason);
  }
  assert.equal(coordinator.apply({ ...delivery(device, { changeId: 'c1', id: 1, base: 0, body: {} }), source: 'future' }).reason, 'bad-source');
  assert.equal(store.commitCount(), before, 'no write is attempted for invalid input');
});

test('snapshot() is JSON-serializable and the store rejects reentrant writes', () => {
  const { coordinator, device } = harness();
  coordinator.apply(delivery(device, { changeId: 'c1', id: 101, base: 0, body: { title: 'alpha' } }));
  const snap = coordinator.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);

  const reentrant = createCoordinator({
    store: {
      read: () => null,
      commit() {
        assert.throws(() => reentrant.registerDevice(device), /single writer/);
        return 'commit-1';
      },
    },
  });
  reentrant.registerDevice(device);
});

/* ------------------------------------------------------------------ *
 * Regression cases for the defects repaired in this recovery.
 * ------------------------------------------------------------------ */

test('regression: reconnect retains a revoked device\'s queued edits and does not block others', () => {
  const store = createStubStore();
  const a = makeIdentity('dev-a', 'current');
  const b = makeIdentity('dev-b', 'current');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(a);
  coordinator.registerDevice(b);

  coordinator.goOffline();
  coordinator.apply(delivery(a, { changeId: 'qa', id: 201, base: 0, body: { title: 'from-a' } }));
  coordinator.apply(delivery(b, { changeId: 'qb', id: 202, base: 0, body: { title: 'from-b' } }));
  assert.equal(coordinator.pending().length, 2);

  coordinator.revokeDevice(a.deviceId, 'key-withdrawn');
  const { flushed } = coordinator.reconnect();

  const byChange = Object.fromEntries(flushed.map((f) => [f.changeId, f]));
  assert.equal(byChange.qa.status, 'quarantined', 'revoked device edit is not applied');
  assert.equal(byChange.qa.reason, 'revoked-device');
  assert.equal(byChange.qa.held, true, 'and is retained, not dropped');
  assert.equal(byChange.qb.status, 'committed', 'a blocked device does not block other devices');

  const held = coordinator.held();
  assert.equal(held.length, 1);
  assert.equal(held[0].changeId, 'qa');
  assert.deepEqual(held[0].body, { title: 'from-a' }, 'the queued edit survives verbatim');
  assert.equal(coordinator.pending().length, 0);
  assert.deepEqual(coordinator.snapshot().entities.map((e) => e.id), [202]);
});

test('regression: held edits replay only after explicit re-approval and reviewed recovery', () => {
  const { coordinator, device } = harness();
  coordinator.goOffline();
  coordinator.apply(delivery(device, { changeId: 'q1', id: 301, base: 0, body: { title: 'queued-then-revoked' } }));
  coordinator.revokeDevice(device.deviceId);
  coordinator.reconnect();
  assert.equal(coordinator.held().length, 1);

  // Re-approval alone must not release anything: quarantine is still sticky.
  coordinator.registerDevice(device);
  assert.equal(coordinator.held().length, 1);
  assert.equal(coordinator.pending().length, 0);

  const recovered = coordinator.recoverDevice(device.deviceId, { reviewedBy: 'reviewer-2', note: 'synthetic review' });
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.released, 1, 'reviewed recovery releases the retained edits');
  assert.equal(coordinator.pending().length, 1);
  assert.equal(coordinator.held().length, 0);

  const { flushed } = coordinator.reconnect();
  assert.equal(flushed[0].status, 'committed');
  const [entity] = coordinator.snapshot().entities;
  assert.deepEqual(entity.body, { title: 'queued-then-revoked' }, 'no edit was lost across revoke -> recovery');
  assert.deepEqual(coordinator.snapshot().recoveries.map((r) => r.released), [1]);
});

test('regression: a missing base keeps the edit instead of discarding it', () => {
  const { coordinator, device } = harness();
  const r = coordinator.apply(delivery(device, { changeId: 'm1', id: 401, base: 3, body: { title: 'orphan' } }));
  assert.equal(r.status, 'conflict');
  assert.equal(r.reason, 'missing-base');
  assert.equal(r.retains, 'both');

  const [entity] = coordinator.snapshot().entities;
  assert.equal(entity.revision, 0, 'no head is invented for an unknown base');
  assert.equal(entity.body, null);
  assert.deepEqual(entity.retained.map((x) => x.body), [{ title: 'orphan' }], 'the edit is retained durably');
  assert.deepEqual(entity.retained.map((x) => x.reason), ['missing-base']);

  const pulled = coordinator.pull(pullArgs(device, 0));
  assert.equal(pulled.changes.length, 1, 'the retained side is replicated back');
  assert.equal(pulled.changes[0].retained, true);
  assert.deepEqual(pulled.changes[0].body, { title: 'orphan' });

  // A later creation at base 0 still works and both sides remain visible.
  const created = coordinator.apply(delivery(device, { changeId: 'm2', id: 401, base: 0, body: { title: 'real head' } }));
  assert.equal(created.status, 'committed');
  const [after] = coordinator.snapshot().entities;
  assert.deepEqual(after.body, { title: 'real head' });
  assert.equal(after.retained.length, 1, 'the missing-base edit is still retained');
});

test('regression: special JS keys cannot pollute the change, device or entity maps', () => {
  const store = createStubStore();
  const evil = makeIdentity('__proto__', 'current');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(evil);

  const first = coordinator.apply(delivery(evil, { changeId: '__proto__', id: '__proto__', base: 0, body: { title: 'p' } }));
  assert.equal(first.status, 'committed', 'a __proto__ changeId is an ordinary key');

  // Keys that exist on Object.prototype must not look like a prior change.
  for (const changeId of ['toString', 'constructor', 'hasOwnProperty']) {
    const r = coordinator.apply(delivery(evil, { changeId, id: `id-${changeId}`, base: 0, body: { title: changeId } }));
    assert.equal(r.status, 'committed', `${changeId} must not resolve to an inherited entry`);
  }

  // Replay of the __proto__ change is still idempotent and tamper-evident.
  assert.equal(
    coordinator.apply(delivery(evil, { changeId: '__proto__', id: '__proto__', base: 0, body: { title: 'p' } })).replayed,
    true,
  );
  assert.equal(
    coordinator.apply(delivery(evil, { changeId: '__proto__', id: '__proto__', base: 0, body: { title: 'tampered' } })).reason,
    'tampered-replay',
  );

  assert.equal({}.title, undefined, 'Object.prototype is untouched');
  assert.equal({}.status, undefined);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  const snap = coordinator.snapshot();
  assert.deepEqual(snap.devices.map((d) => d.deviceId), ['__proto__']);
  assert.equal(snap.entities.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
});

test('regression: a duplicate offline changeId with a changed payload is refused', () => {
  const { coordinator, device } = harness();
  coordinator.goOffline();
  coordinator.apply(delivery(device, { changeId: 'd1', id: 501, base: 0, body: { title: 'first' } }));

  const sameBytes = coordinator.apply(delivery(device, { changeId: 'd1', id: 501, base: 0, body: { title: 'first' } }));
  assert.equal(sameBytes.status, 'queued');
  assert.equal(sameBytes.duplicate, true, 'an identical retry is still an idempotent duplicate');

  const changed = coordinator.apply(delivery(device, { changeId: 'd1', id: 501, base: 0, body: { title: 'second' } }));
  assert.equal(changed.status, 'quarantined');
  assert.equal(changed.reason, 'duplicate-offline-id');
  assert.equal(changed.ack, null);

  const pending = coordinator.pending();
  assert.equal(pending.length, 1, 'the queue is not grown or overwritten by the conflicting duplicate');
  assert.deepEqual(pending[0].body, { title: 'first' });

  coordinator.reconnect();
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'first' });

  // The same id reused online after the commit is refused the same way.
  const online = coordinator.apply(delivery(device, { changeId: 'd1', id: 501, base: 0, body: { title: 'third' } }));
  assert.equal(online.reason, 'tampered-replay');
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'first' });
});

test('regression: a proof or changeId cannot be replayed by another device', () => {
  const store = createStubStore();
  const a = makeIdentity('dev-a', 'current');
  const b = makeIdentity('dev-b', 'current');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(a);
  coordinator.registerDevice(b);

  const original = delivery(a, { changeId: 'x1', id: 601, base: 0, body: { title: 'owned by a' } });
  assert.equal(coordinator.apply(original).status, 'committed');

  // 1. Stolen proof re-sent under another device id: the proof is device-bound.
  const stolen = { ...delivery(a, { changeId: 'x2', id: 602, base: 0, body: { title: 'stolen' } }), device: b.deviceId };
  const stolenResult = coordinator.apply(stolen);
  assert.equal(stolenResult.status, 'quarantined');
  assert.equal(stolenResult.reason, 'bad-proof');

  // 2. Another device re-using a changeId it does not own, with its own valid proof.
  const hijack = coordinator.apply(delivery(b, { changeId: 'x1', id: 601, base: 0, body: { title: 'owned by a' } }));
  assert.equal(hijack.status, 'quarantined');
  assert.equal(hijack.reason, 'cross-device-replay');

  // 3. The same, queued offline.
  coordinator.goOffline();
  coordinator.apply(delivery(a, { changeId: 'x3', id: 603, base: 0, body: { title: 'a offline' } }));
  const queuedHijack = coordinator.apply(delivery(b, { changeId: 'x3', id: 603, base: 0, body: { title: 'a offline' } }));
  assert.equal(queuedHijack.reason, 'cross-device-replay');
  assert.equal(coordinator.pending().length, 1);
  assert.equal(coordinator.pending()[0].device, 'dev-a');

  const entities = coordinator.snapshot().entities;
  assert.deepEqual(entities.map((e) => e.changeId), ['x1']);
  assert.deepEqual(entities[0].body, { title: 'owned by a' });
});

test('regression: nothing credential-like is written to the durable store', () => {
  const { coordinator, device, store } = harness();
  const d = delivery(device, { changeId: 'p1', id: 701, base: 0, body: { title: 'alpha' } });
  coordinator.goOffline();
  coordinator.apply(d);

  const queuedSlot = store.raw();
  assert.ok(!queuedSlot.includes(d.proof), 'the offline queue persists no proof');
  assert.ok(!queuedSlot.includes('"proof"'), 'and no proof field at all');
  assert.ok(JSON.parse(queuedSlot).pending[0].payloadDigest, 'only an integrity digest is kept');

  const bad = coordinator.apply(delivery(device, { changeId: 'p2', id: 702, base: 0, body: { title: 'x' } }));
  assert.equal(bad.status, 'queued');
  coordinator.reconnect();
  assert.ok(!store.raw().includes(d.proof), 'reconnect does not persist proofs either');
  assert.ok(!store.raw().includes('synthetic-dev-a'), 'no verifier material reaches the store');
  assert.equal(coordinator.snapshot().entities.length, 2);
});

test('regression: tampering with a durably queued edit is detected on reconnect', () => {
  const { coordinator, device, store } = harness();
  coordinator.goOffline();
  coordinator.apply(delivery(device, { changeId: 't1', id: 801, base: 0, body: { title: 'honest' } }));

  const tamperedStore = (() => {
    const doc = JSON.parse(store.raw());
    doc.pending[0].body = { title: 'tampered at rest' };
    let slot = JSON.stringify(doc);
    return { read: () => JSON.parse(slot), commit: (d) => ((slot = JSON.stringify(d)), 'commit-x'), raw: () => slot };
  })();

  const restarted = createCoordinator({ store: tamperedStore });
  restarted.registerDevice(device);
  const { flushed } = restarted.reconnect();
  assert.equal(flushed[0].status, 'quarantined');
  assert.equal(flushed[0].reason, 'queue-integrity');
  assert.equal(flushed[0].held, true, 'the suspect edit is retained for review, not silently dropped');
  assert.equal(restarted.snapshot().entities.length, 0, 'and never lands');
});

test('regression: identity scope confines a device to its own source', () => {
  const store = createStubStore();
  const current = makeIdentity('dev-a', 'current');
  const legacy = makeIdentity('dev-b', 'legacy');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(current);
  coordinator.registerDevice(legacy);

  coordinator.apply(delivery(current, { changeId: 's1', id: 901, base: 0, body: { title: 'current side' } }));
  coordinator.apply(delivery(legacy, { changeId: 's2', id: 902, base: 0, body: { title: 'legacy side' } }));

  const crossScope = coordinator.apply(delivery(legacy, { changeId: 's3', source: 'current', id: 903, base: 0, body: { title: 'wrong scope' } }));
  assert.equal(crossScope.status, 'quarantined');
  assert.equal(crossScope.reason, 'source-mismatch');
  assert.equal(coordinator.snapshot().entities.length, 2, 'the out-of-scope edit never lands');

  const pulledByCurrent = coordinator.pull(pullArgs(current, 0));
  assert.deepEqual(pulledByCurrent.changes.map((c) => c.source), ['current']);
  const pulledByLegacy = coordinator.pull(pullArgs(legacy, 0));
  assert.deepEqual(pulledByLegacy.changes.map((c) => c.source), ['legacy']);
});

test('regression: unauthenticated input cannot mutate the store or lock out a device', () => {
  const { coordinator, device, store } = harness();
  coordinator.apply(delivery(device, { changeId: 'u1', id: 1001, base: 0, body: { title: 'alpha' } }));
  const beforeCommits = store.commitCount();
  const beforeSnap = coordinator.snapshot();

  const stranger = makeIdentity('dev-unknown', 'current');
  const unknown = coordinator.apply(delivery(stranger, { changeId: 'u2', id: 1002, base: 0, body: { title: 'x' } }));
  assert.equal(unknown.reason, 'unknown-device');
  const unknownPull = coordinator.pull({ device: 'dev-unknown', proof: 'whatever', since: 0 });
  assert.equal(unknownPull.reason, 'unknown-device');
  assert.deepEqual(unknownPull.changes, []);
  assert.equal(store.commitCount(), beforeCommits, 'an unregistered device causes no durable write');
  assert.deepEqual(coordinator.snapshot(), beforeSnap, 'and changes no state at all');

  // A forged proof naming a real device must not quarantine that device.
  for (let i = 0; i < 3; i += 1) {
    const forged = delivery(device, { changeId: `f${i}`, id: 1001, base: 1, body: { title: 'forged' } });
    forged.proof = 'not-a-proof';
    assert.equal(coordinator.apply(forged).reason, 'bad-proof');
  }
  const stillWorks = coordinator.apply(delivery(device, { changeId: 'u3', id: 1001, base: 1, body: { title: 'beta' } }));
  assert.equal(stillWorks.status, 'committed', 'the legitimate device is still admissible');
  assert.equal(coordinator.snapshot().devices[0].quarantined, false);
  assert.ok(
    coordinator.snapshot().quarantine.every((q) => q.deviceStateChanged === false),
    'refusals are logged as evidence only',
  );
});

/* ------------------------------------------------------------------ *
 * Regression cases for the state defects repaired in this fix:
 * boot re-approval, journal growth from refused/read-only traffic,
 * and a revocation that cannot be made durable.
 * ------------------------------------------------------------------ */

test('regression: attachIdentity re-binds a verifier at boot without re-approving a revoked device', () => {
  const store = createStubStore();
  const device = makeIdentity('dev-r', 'current');
  const first = createCoordinator({ store });
  first.registerDevice(device);
  first.apply(delivery(device, { changeId: 'r1', id: 'keep', base: 0, body: { title: 'keep' } }));
  first.revokeDevice(device.deviceId, 'key-withdrawn');

  const booted = createCoordinator({ store }); // same durable slot, fresh process
  const attached = booted.attachIdentity(device);
  assert.equal(attached.status, 'revoked', 'the durable admission decision is preserved');
  assert.equal(attached.quarantined, true, 'quarantine survives the restart');
  assert.equal(attached.registered, false, 'an existing device is not re-registered');
  assert.equal(booted.snapshot().devices[0].status, 'revoked');

  assert.equal(
    booted.recoverDevice(device.deviceId, { reviewedBy: 'qa' }).status,
    'not-approved',
    'recovery after a restart still needs a new explicit approval',
  );
  const push = booted.apply(delivery(device, { changeId: 'r2', id: 'keep', base: 1, body: { title: 'after restart' } }));
  assert.equal(push.status, 'quarantined');
  assert.equal(push.reason, 'revoked-device');
  assert.deepEqual(booted.snapshot().entities[0].body, { title: 'keep' }, 'the revoked device cannot write');

  // The explicit approval path is unchanged: it re-approves but keeps quarantine.
  const reapproved = booted.registerDevice(device);
  assert.equal(reapproved.status, 'approved');
  assert.equal(reapproved.quarantined, true);
});

test('regression: identities injected at construction are attached, not re-approved', () => {
  const store = createStubStore();
  const device = makeIdentity('dev-r', 'current');
  const first = createCoordinator({ store });
  first.registerDevice(device);
  first.revokeDevice(device.deviceId);

  const booted = createCoordinator({ store, identities: [device] });
  assert.equal(booted.snapshot().devices[0].status, 'revoked', 'the boot loop does not flip status back');
  const push = booted.apply(delivery(device, { changeId: 'b1', id: 1, base: 0, body: { title: 'x' } }));
  assert.equal(push.reason, 'revoked-device');
  assert.equal(booted.snapshot().entities.length, 0);
});

test('regression: attachIdentity refuses a scope change and registers only a new device', () => {
  const store = createStubStore();
  const current = makeIdentity('dev-a', 'current');
  const rescoped = makeIdentity('dev-a', 'legacy'); // same id, different scope
  const coordinator = createCoordinator({ store });

  const fresh = coordinator.attachIdentity(current);
  assert.equal(fresh.registered, true, 'an empty/new device is registered at boot');
  assert.equal(fresh.status, 'approved');
  assert.equal(coordinator.apply(delivery(current, { changeId: 'a1', id: 1, base: 0, body: { t: 1 } })).status, 'committed');

  const commits = store.commitCount();
  const again = coordinator.attachIdentity(current);
  assert.equal(again.attached, true);
  assert.equal(again.registered, false);
  assert.equal(store.commitCount(), commits, 'attaching an already registered identity writes nothing');

  const scope = coordinator.attachIdentity(rescoped);
  assert.equal(scope.status, 'scope-mismatch');
  assert.equal(scope.attached, false);
  assert.equal(scope.source, 'current');
  assert.equal(scope.requested, 'legacy');
  assert.equal(store.commitCount(), commits, 'a rejected scope change is not durable');
  assert.equal(coordinator.snapshot().devices[0].source, 'current', 'the registered scope is unchanged');
  assert.equal(
    coordinator.apply(delivery(rescoped, { changeId: 'a2', id: 2, base: 0, body: { t: 2 } })).reason,
    'source-mismatch',
    'the out-of-scope identity cannot speak for the device',
  );
});

test('regression: forged pushes, unknown devices and read-only pulls consume no durable slots', () => {
  const { coordinator, device, store } = harness();
  coordinator.apply(delivery(device, { changeId: 'g1', id: 1101, base: 0, body: { title: 'alpha' } }));
  const commits = store.commitCount();
  const slot = store.raw();

  for (let i = 0; i < 40; i += 1) {
    const forged = delivery(device, { changeId: `fg${i}`, id: 1101, base: 1, body: { title: 'forged' } });
    forged.proof = 'not-a-proof';
    assert.equal(coordinator.apply(forged).reason, 'bad-proof');
  }
  const stranger = makeIdentity('dev-ghost', 'current'); // never registered
  for (let i = 0; i < 40; i += 1) {
    assert.equal(coordinator.apply(delivery(stranger, { changeId: `gh${i}`, id: 1102, base: 0, body: { t: i } })).reason, 'unknown-device');
    assert.equal(coordinator.pull({ device: stranger.deviceId, proof: 'whatever', since: 0 }).reason, 'unknown-device');
  }
  for (let i = 0; i < 40; i += 1) {
    assert.equal(coordinator.pull(pullArgs(device, 0)).status, 'ok', 'an accepted pull is read-only too');
    assert.equal(coordinator.pull({ device: device.deviceId, proof: 'forged', since: 0 }).reason, 'bad-proof');
  }

  assert.equal(store.commitCount(), commits, 'no refused or read-only operation consumed a store slot');
  assert.equal(store.raw(), slot, 'the durable document is byte-identical');
  assert.equal(coordinator.pending().length, 0, 'and nothing was queued');

  const snap = coordinator.snapshot();
  assert.ok(snap.quarantine.length >= 80, 'rejection evidence is still reported');
  assert.ok(snap.quarantine.length <= 500, 'and is bounded');
  assert.ok(snap.quarantine.every((q) => q.deviceStateChanged === false), 'refusals change no device state');
  assert.equal(snap.devices[0].quarantined, false, 'the named device is not locked out');
  assert.equal(
    coordinator.apply(delivery(device, { changeId: 'g2', id: 1101, base: 1, body: { title: 'beta' } })).status,
    'committed',
    'the legitimate device is still usable',
  );
});

test('regression: released held edits replay exactly once and stay tamper-evident', () => {
  const { coordinator, device, store } = harness();
  coordinator.goOffline();
  coordinator.apply(delivery(device, { changeId: 'h1', id: 1301, base: 0, body: { title: 'held' } }));
  coordinator.revokeDevice(device.deviceId);
  coordinator.reconnect();
  assert.equal(coordinator.held().length, 1);

  coordinator.registerDevice(device);
  assert.equal(coordinator.recoverDevice(device.deviceId, { reviewedBy: 'reviewer-3' }).released, 1);
  const { flushed } = coordinator.reconnect();
  assert.equal(flushed[0].status, 'committed');
  const { revision } = flushed[0];

  assert.deepEqual(coordinator.reconnect().flushed, [], 'a second reconnect does not re-apply the released edit');
  const replay = coordinator.apply(delivery(device, { changeId: 'h1', id: 1301, base: 0, body: { title: 'held' } }));
  assert.equal(replay.replayed, true, 'a live replay of the released edit is idempotent');
  assert.equal(replay.revision, revision);
  assert.equal(coordinator.snapshot().entities[0].history.length, 1, 'no second revision is created');

  const commits = store.commitCount();
  const tampered = coordinator.apply(delivery(device, { changeId: 'h1', id: 1301, base: 0, body: { title: 'rewritten' } }));
  assert.equal(tampered.reason, 'tampered-replay');
  assert.equal(store.commitCount(), commits, 'a tampered replay consumes no slot');
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'held' });
  assert.equal(coordinator.held().length, 0);
});

test('regression: a revocation that cannot be made durable fails closed', () => {
  let slot = null;
  let commits = 0;
  let failing = false;
  const store = {
    read: () => (slot === null ? null : JSON.parse(slot)),
    commit(doc) {
      if (failing) throw new Error('store exceeds its total byte limit');
      slot = JSON.stringify(doc);
      commits += 1;
      return `commit-${commits}`;
    },
  };
  const device = makeIdentity('dev-a', 'current');
  const coordinator = createCoordinator({ store });
  coordinator.registerDevice(device);
  coordinator.apply(delivery(device, { changeId: 'fc1', id: 1201, base: 0, body: { title: 'alpha' } }));

  failing = true;
  assert.throws(() => coordinator.revokeDevice(device.deviceId, 'key-withdrawn'), /byte limit/);

  const push = coordinator.apply(delivery(device, { changeId: 'fc2', id: 1201, base: 1, body: { title: 'after' } }));
  assert.equal(push.status, 'rejected');
  assert.equal(push.reason, 'revocation-not-durable', 'writes are refused while the revocation is not durable');
  const pulled = coordinator.pull(pullArgs(device, 0));
  assert.equal(pulled.status, 'rejected');
  assert.equal(pulled.reason, 'revocation-not-durable', 'pulls are refused too');
  assert.deepEqual(pulled.changes, []);
  assert.equal(coordinator.reconnect().reason, 'revocation-not-durable');
  assert.equal(coordinator.recoverDevice(device.deviceId, { reviewedBy: 'qa' }).reason, 'revocation-not-durable');

  // The store recovering is not enough: only a successful revocation re-opens it.
  failing = false;
  assert.equal(
    coordinator.apply(delivery(device, { changeId: 'fc3', id: 1201, base: 1, body: { title: 'after' } })).reason,
    'revocation-not-durable',
    'the fail-closed state is sticky',
  );
  assert.equal(coordinator.revokeDevice(device.deviceId, 'key-withdrawn').status, 'revoked');
  const afterRetry = coordinator.apply(delivery(device, { changeId: 'fc4', id: 1201, base: 1, body: { title: 'after' } }));
  assert.equal(afterRetry.reason, 'revoked-device', 'and the device is now properly revoked');
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'alpha' });
});

/* ------------------------------------------------------------------ *
 * Whole numbers beyond 2^53 - 1, in either direction. The task store
 * refuses them in every new change, so a new edit that carries one is
 * refused for good and leaves nothing behind. Saved edits keep their
 * answers.
 * ------------------------------------------------------------------ */

const REFUSED = { status: 'rejected', reason: 'invalid-body', ack: null };
const UNSAFE = [2 ** 53, -(2 ** 53), 2 ** 64, -1e300];
const bodiesWith = (n) => [{ n }, { list: [1, [2, n]] }, { a: { b: [{ part: 0.5, n }] } }];

/** The whole answer is the refusal, and nothing was saved, queued, held, logged or remembered. */
function assertRefused(coordinator, store, edit) {
  const state = () => ({
    saved: store.raw(),
    commits: store.commitCount(),
    pending: coordinator.pending(),
    held: coordinator.held(),
    shown: coordinator.snapshot(),
  });
  const before = state();
  assert.deepEqual(coordinator.apply(edit), REFUSED);
  assert.deepEqual(state(), before, 'a refused edit left something behind');
}

/** The stub store, but it throws at such a number, as the task store does. */
function createStrictStore() {
  const store = createStubStore();
  return {
    ...store,
    commit(doc) {
      JSON.stringify(doc, (key, value) => {
        if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
          throw new Error(`store: ${key} is not an exact integer`);
        }
        return value;
      });
      return store.commit(doc);
    },
  };
}

test('unsafe numbers: a new edit is refused online, whatever it is based on', () => {
  const { coordinator, device, store } = harness();
  coordinator.apply(delivery(device, { changeId: 'n1', id: 1401, base: 0, body: { title: 'kept' } }));

  let count = 0;
  // A new entry, the next revision, a stale base and a missing base are handled apart.
  for (const [id, base] of [[1402, 0], [1401, 1], [1401, 0], [1403, 2]]) {
    for (const body of UNSAFE.flatMap(bodiesWith)) {
      count += 1;
      assertRefused(coordinator, store, delivery(device, { changeId: `bad-${count}`, id, base, body }));
    }
  }
  assert.equal(count, 48);
  assert.deepEqual(coordinator.pull(pullArgs(device)).changes.map((c) => c.body), [{ title: 'kept' }]);
});

test('unsafe numbers: a new edit is refused offline and never enters the queue', () => {
  const { coordinator, device, store } = harness();
  coordinator.goOffline();
  coordinator.apply(delivery(device, { changeId: 'q1', id: 1411, base: 0, body: { title: 'waiting' } }));

  UNSAFE.flatMap(bodiesWith).forEach((body, i) => {
    assertRefused(coordinator, store, delivery(device, { changeId: `bad-${i}`, id: 1412, base: 0, body }));
  });
  assert.deepEqual(coordinator.pending().map((p) => p.changeId), ['q1']);
  assert.deepEqual(coordinator.reconnect().flushed.map((f) => [f.changeId, f.status]), [['q1', 'committed']]);
});

for (const mode of ['online', 'offline']) {
  test(`unsafe numbers: a refusal ${mode} holds up neither its own id nor the edits after it`, () => {
    const store = createStrictStore();
    const device = makeIdentity('dev-a', 'current');
    const coordinator = createCoordinator({ store });
    coordinator.registerDevice(device);
    if (mode === 'offline') coordinator.goOffline();
    const edit = (changeId, base, body) => delivery(device, { changeId, id: 1421, base, body });
    const accepted = mode === 'offline' ? 'queued' : 'committed';

    const first = edit('s1', 0, { size: 2 ** 53 });
    assertRefused(coordinator, store, first);
    assertRefused(coordinator, store, first); // sent again, still the same answer
    // The id was not used up: the corrected edit is a new one, not a changed repeat.
    assert.equal(coordinator.apply(edit('s1', 0, { size: '9007199254740992' })).status, accepted);
    assertRefused(coordinator, store, edit('s2', 1, { list: [[-(2 ** 53)]] }));
    assert.equal(coordinator.apply(edit('s3', 1, { size: 2 })).status, accepted);

    const restarted = createCoordinator({ store });
    restarted.registerDevice(device);
    const { flushed } = restarted.reconnect();
    assert.deepEqual(flushed.map((f) => [f.changeId, f.status, f.revision, typeof f.ack.commit]),
      mode === 'offline' ? [['s1', 'committed', 1, 'string'], ['s3', 'committed', 2, 'string']] : []);
    assert.deepEqual([restarted.pending(), restarted.held()], [[], []]);
    assert.equal(restarted.apply(edit('s4', 2, { size: 3 })).status, 'committed');

    const { entities, changeIds, quarantine } = restarted.snapshot();
    assert.deepEqual(entities.map((e) => [e.id, e.revision, e.body, e.retained]), [[1421, 3, { size: 3 }, []]]);
    assert.deepEqual(changeIds, ['c:s1', 'c:s3', 'c:s4']);
    assert.deepEqual(quarantine, []);
  });
}

test('unsafe numbers: as the id or the base of a new edit they are refused the same way', () => {
  for (const offline of [false, true]) {
    const { coordinator, device, store } = harness();
    if (offline) coordinator.goOffline();
    const body = { title: 'sound' };
    for (const id of UNSAFE) assertRefused(coordinator, store, delivery(device, { changeId: 'i1', id, base: 0, body }));
    // A negative base has its own, older refusal.
    for (const base of UNSAFE.filter((n) => n > 0)) {
      assertRefused(coordinator, store, delivery(device, { changeId: 'i1', id: 1431, base, body }));
    }
  }
});

test('unsafe numbers: safe edges, decimals and numbers as text stay exact, also across a restart', () => {
  const body = {
    edges: [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0],
    parts: { small: [0.1, -2.75, 1e-7], large: 2 ** 51 + 0.5 },
    text: '9007199254740993',
  };
  for (const offline of [false, true]) {
    const store = createStrictStore();
    const device = makeIdentity('dev-a', 'current');
    const coordinator = createCoordinator({ store });
    coordinator.registerDevice(device);
    if (offline) coordinator.goOffline();
    const edit = delivery(device, { changeId: 'e1', id: Number.MAX_SAFE_INTEGER, base: 0, body });
    assert.equal(coordinator.apply(edit).status, offline ? 'queued' : 'committed');

    const restarted = createCoordinator({ store });
    restarted.registerDevice(device);
    assert.equal(restarted.reconnect().flushed.length, offline ? 1 : 0);
    const [change] = restarted.pull(pullArgs(device)).changes;
    assert.deepEqual([change.id, change.revision, change.body], [Number.MAX_SAFE_INTEGER, 1, body]);
  }
});

test('unsafe numbers: a known id with another payload keeps its old refusal', () => {
  const { coordinator, device, store } = harness();
  const other = makeIdentity('dev-b', 'current');
  coordinator.registerDevice(other);
  const edit = (who, body) => delivery(who, { changeId: 'k1', id: 1441, base: 0, body });
  const answer = (who) => {
    const { status, reason, ack } = coordinator.apply(edit(who, { list: [2 ** 53] }));
    return [status, reason, ack];
  };

  coordinator.goOffline();
  coordinator.apply(edit(device, { title: 'first' }));
  const queued = store.raw();
  assert.deepEqual(answer(device), ['quarantined', 'duplicate-offline-id', null]);
  assert.deepEqual(answer(other), ['quarantined', 'cross-device-replay', null]);
  assert.equal(store.raw(), queued);

  coordinator.reconnect();
  const landed = store.raw();
  assert.deepEqual(answer(device), ['quarantined', 'tampered-replay', null]);
  assert.deepEqual(answer(other), ['quarantined', 'cross-device-replay', null]);
  coordinator.goOffline(); // the id is known from a commit now, not from the queue
  assert.deepEqual(answer(device), ['quarantined', 'duplicate-offline-id', null]);
  assert.deepEqual(answer(other), ['quarantined', 'cross-device-replay', null]);
  assert.equal(store.raw(), landed);
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'first' });
});

test('unsafe numbers: device and proof come first, and an accessor is never read', () => {
  const { coordinator, device, store } = harness();
  const gone = makeIdentity('dev-gone', 'current');
  coordinator.registerDevice(gone);
  coordinator.revokeDevice(gone.deviceId);
  const stranger = makeIdentity('dev-x', 'current'); // never registered
  const edit = (who, more = {}) => delivery(who, { changeId: 'o1', id: 1451, base: 0, body: { n: 2 ** 53 }, ...more });
  const saved = store.raw();

  let reads = 0;
  const hidden = () => Object.defineProperty({}, 'n', { enumerable: true, get: () => { reads += 1; return 2 ** 53; } });
  for (const offline of [false, true]) {
    if (offline) coordinator.goOffline();
    assert.equal(coordinator.apply({ ...edit(device), proof: 'not-a-proof' }).reason, 'bad-proof');
    assert.equal(coordinator.apply(edit(device, { source: 'legacy' })).reason, 'source-mismatch');
    assert.equal(coordinator.apply(edit(stranger)).reason, 'unknown-device');
    assert.equal(coordinator.apply(edit(gone)).reason, 'revoked-device');
    for (const body of [hidden(), { list: [hidden()] }]) {
      assertRefused(coordinator, store, { ...edit(device), body });
    }
  }
  assert.equal(reads, 0);
  assert.equal(store.raw(), saved);
  assert.deepEqual(coordinator.pending(), []);
});

test('unsafe numbers: edits an older version has saved are answered as before', () => {
  const { digestOf, proofPayload } = __internals;
  const { coordinator, device, store } = harness();
  const edit = (changeId, id, n) => delivery(device, { changeId, id, base: 0, body: { n } });
  coordinator.apply(edit('o1', 1461, 1));
  coordinator.goOffline();
  coordinator.apply(edit('o2', 1462, 1));

  // Put the number into both at rest, with the digests an older version wrote for it.
  const [landed, waiting] = [edit('o1', 1461, 2 ** 53), edit('o2', 1462, 2 ** 53)];
  const doc = store.read();
  const payloadDigest = digestOf(proofPayload(landed));
  Object.assign(doc.entities['current/task/n:1461'].head,
    { body: landed.body, payloadDigest, bodyDigest: digestOf(landed.body) });
  Object.assign(doc.changes['c:o1'], { payloadDigest });
  Object.assign(doc.pending[0], { body: waiting.body, payloadDigest: digestOf(proofPayload(waiting)) });
  store.commit(doc);

  const restarted = createCoordinator({ store: { ...store, tokenForSeq: (seq) => `saved-${seq}` } });
  restarted.registerDevice(device);
  const { seq } = doc.changes['c:o1'];
  const receipt = {
    status: 'committed', key: 'current/task/n:1461', revision: 1, replayed: true,
    ack: { changeId: 'o1', commit: `saved-${seq}`, seq },
  };
  assert.deepEqual(restarted.apply(landed), receipt, 'a saved edit still gets its own receipt');
  assert.deepEqual(restarted.apply(waiting), { status: 'queued', changeId: 'o2', duplicate: true, ack: null });

  const { flushed, heldCount } = restarted.reconnect();
  assert.deepEqual(flushed.map((f) => [f.changeId, f.status, f.revision, typeof f.ack.commit]),
    [['o2', 'committed', 1, 'string']]);
  assert.deepEqual([heldCount, restarted.pending()], [0, []]);
  assert.deepEqual(restarted.apply(landed), receipt);
  assert.deepEqual(restarted.snapshot().entities.map((e) => e.body), [{ n: 2 ** 53 }, { n: 2 ** 53 }]);
});
