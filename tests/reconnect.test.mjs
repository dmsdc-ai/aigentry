/**
 * Restart and reconnect regression tests for the durable coordinator
 * journal.
 *
 * These cases pin the persistence properties that only fail *across a restart*,
 * which is exactly where a durable journal is supposed to earn its keep. Each
 * case names the gap it reproduces:
 *
 *   R1  a durability token handed out in an ack could not be resolved after a
 *       restart: the journal answered acks from an in-memory map only, so the
 *       proof became unverifiable at the first restart it was meant to survive.
 *   R2  a coordinator booted "online" with a non-empty durable queue, so a live
 *       edit could overtake the older queued edits and the queue then landed as
 *       a conflict (or as a missing-base retention) purely because of the
 *       restart.
 *   R3  the fail-closed state of a revocation that could not be made durable
 *       lived only in memory, so a restart served the device again. The
 *       decision is now recorded durably before it is finished.
 *   R4  held edit + revocation + reviewed recovery, carried across two
 *       restarts, including the ack of the replayed edit.
 *   R5  conflict safety: the head and the retained divergent side both survive
 *       the restart that follows the conflict.
 *   R6  a restart that is missing its injected identities must retain the queue
 *       for review, never drop it.
 *
 * Offline only: real temporary directories, the real durable store, in-process
 * identities, synthetic ids. No network, no real devices, no credentials on
 * disk, no deployment.
 *
 * Run from the integrated root: node --test tests/reconnect.test.mjs
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

import { openJournal, createJournaledCoordinator } from '../modules/sync/journal.mjs';
import { createCoordinator, __internals } from '../modules/sync/replica.mjs';

const { canonical, proofPayload, pullPayload } = __internals;

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A private workspace. The base is resolved to its realpath because the store
 * refuses a root reached through a symlink, and on some hosts the system temp
 * directory is one (macOS /var -> /private/var).
 */
function workspace() {
  const base = fs.mkdtempSync(join(fs.realpathSync.native(os.tmpdir()), 'reconnect-0001-'));
  temps.push(base);
  return { base, meta: join(base, 'sync-meta') };
}

/** In-memory identity: the secret never leaves this closure and is never stored. */
const SECRET = 'in-memory-test-secret-never-persisted';
function device(deviceId, source = 'current') {
  const sign = (payload) => createHmac('sha256', `${SECRET}/${deviceId}`).update(canonical(payload)).digest('hex');
  return {
    deviceId,
    sign,
    identity: {
      deviceId,
      source,
      verify: (payload, proof) => typeof proof === 'string' && proof === sign(payload),
    },
  };
}

function signed(dev, fields) {
  const delivery = { ...fields, device: dev.deviceId };
  return { ...delivery, proof: dev.sign(proofPayload(delivery)) };
}

const pullArgs = (dev, since = 0) => ({
  device: dev.deviceId,
  since,
  proof: dev.sign(pullPayload(dev.deviceId, since)),
});

/**
 * Stub single-writer store whose durability can be withdrawn on demand. The
 * JSON round-trip models a restart over the same durable slot; `allowOnly(n)`
 * lets the next n commits succeed and fails every later one, which reproduces
 * an interrupted revocation without needing a real filesystem failure.
 */
function fragileStore() {
  let slot = null;
  let commits = 0;
  let allowance = Infinity;
  return {
    read: () => (slot === null ? null : JSON.parse(slot)),
    commit(doc) {
      if (allowance <= 0) throw new Error('synthetic durability failure: the store is unavailable');
      allowance -= 1;
      commits += 1;
      slot = JSON.stringify(doc);
      return `commit-${commits}`;
    },
    allowOnly: (n) => { allowance = n; },
    allowAll: () => { allowance = Infinity; },
    commits: () => commits,
  };
}

const TOKEN = /^receipt:([1-9]\d*):([a-f0-9]{16})$/;

test('R1 — a durability token handed out in an ack still resolves after a restart', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });

  const out = first.coordinator.apply(
    signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 12, base: 0, body: { title: 'acked' } }),
  );
  assert.equal(out.status, 'committed');
  const token = out.ack.commit;
  const live = first.journal.receipt(token);
  assert.equal(live.durable, true, 'the ack resolves while the issuing handle is open');

  // Restart: a fresh handle over the same directory holds no in-memory
  // receipts, so the token can only be answered from the durable slots.
  const second = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const resolved = second.journal.receipt(token);
  assert.ok(resolved, 'the ack issued before the restart is still resolvable');
  assert.deepEqual(resolved, live, 'and resolves to the same receipt, field for field');
  assert.equal(resolved.durable, true);
  assert.equal(resolved.status, 'applied');
  assert.equal(resolved.duplicate, false);
  assert.equal(resolved.slot, second.journal.store.snapshot().slots);
  assert.deepEqual(
    { source: resolved.source, kind: resolved.kind, id: resolved.id },
    { source: 'current', kind: 'note', id: '1' },
    'the token belongs to the one reserved metadata record',
  );
  assert.match(resolved.changeId, /^j1\.\d+\.[a-f0-9]{32}$/);

  // Only a token that really matches a committed slot resolves.
  const [, slot, prefix] = TOKEN.exec(token);
  assert.equal(second.journal.receipt(`receipt:${Number(slot) + 99}:${prefix}`), null, 'unknown slot');
  assert.equal(second.journal.receipt(`receipt:${slot}:${'0'.repeat(16)}`), null, 'digest mismatch');
  for (const bogus of ['', 'commit-1', token.slice(1), `receipt:0:${prefix}`, `receipt::${prefix}`,
    `receipt:${slot}:zz`, `receipt:${slot}:${prefix}a`, `receipt:${slot}:${prefix} `, null, undefined, 42, {}, [token]]) {
    assert.equal(second.journal.receipt(bogus), null, `malformed token ${String(bogus)}`);
  }

  // A plain journal handle (no coordinator) resolves the same token the same way.
  assert.deepEqual(openJournal(ws.meta).receipt(token), live);
});

test('R2 — a restart with a queued edit reflushes before it serves live traffic', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  first.coordinator.goOffline();
  const queued = first.coordinator.apply(
    signed(dev, { changeId: 'q1', source: 'current', kind: 'task', id: 12, base: 0, body: { title: 'offline first' } }),
  );
  assert.equal(queued.status, 'queued');
  assert.equal(queued.ack, null, 'no ack while offline');

  const second = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  assert.equal(second.coordinator.snapshot().pendingCount, 1, 'the queued edit is durable across the restart');
  assert.equal(second.coordinator.isOnline(), false, 'a boot with a queued edit does not resume as online');

  // A live edit that builds on the queued one must not overtake it: before this
  // fix it landed first and the older queued edit was then retained as a
  // missing-base conflict purely because of the restart.
  const live = second.coordinator.apply(
    signed(dev, { changeId: 'q2', source: 'current', kind: 'task', id: 12, base: 1, body: { title: 'second edit' } }),
  );
  assert.equal(live.status, 'queued', 'a live edit queues behind the reflush');
  assert.equal(live.ack, null);
  assert.equal(second.coordinator.snapshot().entities.length, 0, 'nothing landed ahead of the queue');
  assert.deepEqual(second.coordinator.pending().map((p) => p.changeId), ['q1', 'q2'], 'queue order is preserved');

  const { flushed, online } = second.coordinator.reconnect();
  assert.equal(online, true, 'reconnect is the one entry point that goes online');
  assert.deepEqual(
    flushed.map((f) => [f.changeId, f.status, f.revision]),
    [['q1', 'committed', 1], ['q2', 'committed', 2]],
    'the queue lands in order, each edit on the revision it expected',
  );
  for (const entry of flushed) {
    assert.equal(second.journal.receipt(entry.ack.commit).durable, true, 'each flushed edit is acked with its own durable token');
  }

  const snap = second.coordinator.snapshot();
  assert.equal(snap.pendingCount, 0);
  assert.equal(snap.heldCount, 0);
  assert.equal(snap.conflicts.length, 0, 'the restart created no conflict of its own');
  assert.deepEqual(snap.entities.map((e) => [e.key, e.revision, e.body]), [['current/task/n:12', 2, { title: 'second edit' }]]);
  assert.equal(snap.entities[0].history.length, 2, 'both edits became revisions of the same record');

  // A later restart with an empty queue is online again.
  const third = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  assert.equal(third.coordinator.isOnline(), true);
  assert.equal(
    third.coordinator.apply(signed(dev, { changeId: 'q3', source: 'current', kind: 'task', id: 12, base: 2, body: { title: 'third edit' } })).status,
    'committed',
  );
});

test('R3 — a revocation interrupted before it finished keeps the coordinator closed after a restart', () => {
  const store = fragileStore();
  const dev = device('dev-a');
  const edit = (changeId, base, title) =>
    signed(dev, { changeId, source: 'current', kind: 'task', id: 'keep', base, body: { title } });

  const first = createCoordinator({ store });
  assert.equal(first.registerDevice(dev.identity).status, 'approved');
  assert.equal(first.apply(edit('r1', 0, 'keep')).status, 'committed');

  // The decision becomes durable, then the finishing write fails.
  store.allowOnly(1);
  assert.throws(() => first.revokeDevice(dev.deviceId, 'key-withdrawn'), /synthetic durability failure/);
  store.allowAll();
  assert.equal(first.apply(edit('r2', 1, 'after')).reason, 'revocation-not-durable', 'fail closed in this process');

  // Restart: the decision is in the document, not only in this process's memory.
  const booted = createCoordinator({ store, identities: [dev.identity] });
  const record = booted.snapshot().devices.find((d) => d.deviceId === 'dev-a');
  assert.equal(record.status, 'revoking', 'the recorded revocation survives the restart');
  assert.equal(record.quarantined, true, 'and the device is durably quarantined by it');
  assert.ok(
    booted.snapshot().quarantine.some((q) => q.reason === 'key-withdrawn' && q.durable === true && q.deviceStateChanged === true),
    'with its durable evidence',
  );

  for (const refused of [
    booted.apply(edit('r3', 1, 'after restart')),
    booted.recoverDevice('dev-a', { reviewedBy: 'controller' }),
    booted.registerDevice(dev.identity),
  ]) {
    assert.equal(refused.status, 'rejected');
    assert.equal(refused.reason, 'revocation-not-durable', 'pushes, recovery and approval stay closed');
  }
  const pulled = booted.pull(pullArgs(dev, 0));
  assert.equal(pulled.reason, 'revocation-not-durable', 'pulls stay closed too');
  assert.deepEqual(pulled.changes, []);
  assert.equal(booted.reconnect().reason, 'revocation-not-durable');
  assert.deepEqual(booted.snapshot().entities.map((e) => e.body), [{ title: 'keep' }], 'nothing landed while closed');

  // Only a successful retry re-opens the coordinator.
  assert.equal(booted.revokeDevice('dev-a', 'key-withdrawn').status, 'revoked');
  assert.equal(booted.snapshot().devices[0].status, 'revoked');
  assert.equal(
    booted.snapshot().quarantine.filter((q) => q.deviceStateChanged === true).length,
    1,
    'the retry finishes the recorded decision instead of logging it twice',
  );

  // The verifier has to be re-attached: while closed, boot made no admission
  // decision at all, so the device is only properly denied once it is known.
  assert.equal(booted.attachIdentity(dev.identity).attached, true);
  assert.equal(booted.apply(edit('r4', 1, 'after retry')).reason, 'revoked-device');
  assert.deepEqual(booted.snapshot().entities.map((e) => e.body), [{ title: 'keep' }]);

  // The document stays within the shape the read-only CLI verbs validate.
  const raw = store.read();
  assert.equal(raw.version, __internals.DOC_VERSION);
  for (const field of ['entities', 'changes', 'devices']) {
    assert.ok(raw[field] && typeof raw[field] === 'object' && !Array.isArray(raw[field]), `${field} is a map`);
  }
  for (const field of ['conflicts', 'quarantine', 'pending', 'held', 'recoveries']) {
    assert.ok(Array.isArray(raw[field]), `${field} is a list`);
  }
  assert.ok(Number.isInteger(raw.refusalsDropped) && raw.refusalsDropped >= 0);
  assert.ok(!JSON.stringify(raw).includes(SECRET), 'no identity secret reaches the durable document');
});

test('R4 — a queued edit held by a revocation survives a restart and replays after a reviewed recovery', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  first.coordinator.goOffline();
  assert.equal(
    first.coordinator.apply(signed(dev, { changeId: 'h1', source: 'current', kind: 'note', id: 7, base: 0, body: { text: 'written offline' } })).status,
    'queued',
  );
  assert.equal(first.coordinator.revokeDevice('dev-a', 'key-withdrawn').status, 'revoked');
  assert.deepEqual(
    first.coordinator.reconnect().flushed.map((f) => [f.changeId, f.status, f.reason, f.held]),
    [['h1', 'quarantined', 'revoked-device', true]],
    'the edit of a revoked device is retained, not applied and not dropped',
  );

  // Restart: the held edit, the revocation and the quarantine are all durable.
  const second = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const booted = second.coordinator.snapshot();
  assert.equal(booted.heldCount, 1);
  assert.equal(booted.pendingCount, 0);
  assert.equal(booted.entities.length, 0, 'the held edit never landed');
  assert.deepEqual(
    second.coordinator.held().map((h) => [h.changeId, h.reason, h.body]),
    [['h1', 'revoked-device', { text: 'written offline' }]],
    'the queued edit survives verbatim',
  );
  assert.equal(booted.devices.find((d) => d.deviceId === 'dev-a').status, 'revoked');
  assert.ok(second.coordinator.held().every((h) => h.proof === undefined), 'and still carries no proof');

  // Recovery after a restart still needs the explicit approval first, then the
  // reviewed decision; neither step is implied by the restart itself.
  assert.equal(second.coordinator.recoverDevice('dev-a', { reviewedBy: 'controller' }).status, 'not-approved');
  assert.equal(second.coordinator.held().length, 1);
  assert.equal(second.coordinator.registerDevice(dev.identity).quarantined, true, 're-approval keeps the sticky quarantine');
  const recovered = second.coordinator.recoverDevice('dev-a', { reviewedBy: 'controller', note: 'offline review' });
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.released, 1);
  assert.equal(second.coordinator.snapshot().pendingCount, 1);

  const { flushed } = second.coordinator.reconnect();
  assert.deepEqual(flushed.map((f) => [f.changeId, f.status]), [['h1', 'committed']]);
  const token = flushed[0].ack.commit;
  assert.equal(second.journal.receipt(token).durable, true);

  // One more restart: the replayed edit, its ack and the review are all durable.
  const third = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const end = third.coordinator.snapshot();
  assert.deepEqual(end.entities.map((e) => [e.key, e.revision, e.body]), [['current/note/n:7', 1, { text: 'written offline' }]]);
  assert.equal(end.heldCount, 0);
  assert.equal(end.pendingCount, 0);
  assert.deepEqual(end.recoveries.map((r) => [r.deviceId, r.reviewedBy, r.released]), [['dev-a', 'controller', 1]]);
  assert.deepEqual(third.journal.receipt(token), second.journal.receipt(token), 'the reconnect ack resolves after the restart too');
});

test('R5 — a conflict created by a reflushed offline edit survives the restart that follows it', () => {
  const ws = workspace();
  const a = device('dev-a');
  const b = device('dev-b');
  const identities = [a.identity, b.identity];
  const first = createJournaledCoordinator({ dir: ws.meta, identities });
  assert.equal(
    first.coordinator.apply(signed(a, { changeId: 'a1', source: 'current', kind: 'task', id: 9, base: 0, body: { title: 'from A' } })).status,
    'committed',
  );
  first.coordinator.goOffline();
  assert.equal(
    first.coordinator.apply(signed(b, { changeId: 'b1', source: 'current', kind: 'task', id: 9, base: 0, body: { title: 'from B offline' } })).status,
    'queued',
  );

  const second = createJournaledCoordinator({ dir: ws.meta, identities });
  const { flushed } = second.coordinator.reconnect();
  assert.equal(flushed[0].status, 'conflict');
  assert.equal(flushed[0].retains, 'both');
  assert.equal(flushed[0].headRevision, 1);
  assert.ok(flushed[0].ack.commit, 'a conflict that retains both sides is itself durably acked');

  const third = createJournaledCoordinator({ dir: ws.meta, identities });
  const snap = third.coordinator.snapshot();
  const entity = snap.entities.find((e) => e.key === 'current/task/n:9');
  assert.deepEqual(entity.body, { title: 'from A' }, 'the head is preserved');
  assert.deepEqual(
    entity.retained.map((r) => [r.deviceId, r.body]),
    [['dev-b', { title: 'from B offline' }]],
    'and the divergent offline edit is retained verbatim',
  );
  assert.equal(snap.conflicts.length, 1);
  assert.equal(entity.revision, 1, 'the conflict did not invent a revision');

  // Both sides are still replicated back to the device that lost the race.
  const pulled = third.coordinator.pull(pullArgs(b, 0));
  assert.equal(pulled.status, 'ok');
  assert.deepEqual(
    pulled.changes.map((c) => [c.changeId, c.retained === true]),
    [['a1', false], ['b1', true]],
  );
});

test('R6 — a restart without its identities holds the queue instead of dropping it', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  first.coordinator.goOffline();
  assert.equal(
    first.coordinator.apply(signed(dev, { changeId: 'o1', source: 'current', kind: 'task', id: 21, base: 0, body: { title: 'queued' } })).status,
    'queued',
  );

  // Boot with no identity injected at all: the verifier cannot be re-bound, so
  // the queued edit is not admissible - it must be retained for review.
  const second = createJournaledCoordinator({ dir: ws.meta });
  assert.deepEqual(
    second.coordinator.reconnect().flushed.map((f) => [f.changeId, f.reason, f.held]),
    [['o1', 'unknown-device', true]],
  );
  assert.equal(second.coordinator.snapshot().entities.length, 0, 'and never lands unverified');
  assert.deepEqual(second.coordinator.held().map((h) => h.body), [{ title: 'queued' }]);

  // Attaching the identity re-binds the verifier without making an admission
  // decision, so the edit is released only by an explicit reviewed recovery.
  assert.equal(second.coordinator.attachIdentity(dev.identity).attached, true);
  assert.equal(second.coordinator.snapshot().heldCount, 1, 'attaching alone releases nothing');
  assert.equal(second.coordinator.recoverDevice('dev-a', { reviewedBy: 'controller', note: 'boot without identity' }).released, 1);

  assert.deepEqual(
    second.coordinator.reconnect().flushed.map((f) => [f.changeId, f.status, f.revision]),
    [['o1', 'committed', 1]],
  );
  assert.deepEqual(
    second.coordinator.snapshot().entities.map((e) => [e.key, e.body]),
    [['current/task/n:21', { title: 'queued' }]],
    'the edit is intact after the detour',
  );
});
