/**
 * Integration tests for the journal adapter.
 *
 * Offline only: real temporary directories, real durable store, in-process
 * identities. No network, no devices, no credentials on disk.
 * Run from the integrated root: node --test tests/journal.test.mjs
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac, generateKeyPairSync, sign as signWith } from 'node:crypto';

import { createDeviceSync } from '../apps/server/device-sync.mjs';
import { openJournal, createJournaledCoordinator } from '../modules/sync/journal.mjs';
import { __internals, createCoordinator, rebuildRecovery, takeRecovery } from '../modules/sync/replica.mjs';
import { openStore, reviseJournal } from '../modules/tasks/store.mjs';

const { canonical, proofPayload } = __internals;

const temps = [];
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const base = fs.mkdtempSync(join(os.tmpdir(), 'journal-'));
  temps.push(base);
  return { base, meta: join(base, 'sync-meta'), data: join(base, 'tasks') };
}

/** In-memory identity: the secret never leaves this closure. */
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

/** Everything the journal directory actually has on disk. */
function rawSlots(dir) {
  return fs.readdirSync(dir)
    .filter((name) => /^change-\d+$/.test(name))
    .map((name) => fs.readFileSync(join(dir, name, 'entry'), 'utf8'))
    .join('\n');
}

test('metadata is isolated in its own directory under the reserved record', () => {
  const ws = workspace();
  const data = openStore(ws.data);
  data.apply({ changeId: 'task-12-create', source: 'current', kind: 'task', id: '12', base: 0, body: { title: 'real task' } });

  // Opening a directory that holds real task data is refused immediately, with
  // no read() and no write of any kind.
  assert.throws(() => openJournal(ws.data), /not isolated/);
  assert.equal(data.snapshot().slots, 1, 'the refused open wrote nothing');

  const dev = device('dev-a');
  const { coordinator, journal } = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const out = coordinator.apply(signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 12, base: 0, body: { title: 'synced' } }));
  assert.equal(out.status, 'committed');

  const records = journal.store.snapshot().records;
  assert.equal(records.length, 1);
  assert.deepEqual(
    { source: records[0].source, kind: records[0].kind, id: records[0].id },
    { source: 'current', kind: 'note', id: '1' },
  );
  assert.notEqual(journal.dir, openStore(ws.data).dir);
  const after = data.snapshot();
  assert.equal(after.records.length, 1);
  assert.deepEqual(after.records[0].body, { title: 'real task' });

  // A directory that becomes mixed later is refused on the next open, before a write.
  data.apply({ changeId: 'meta-squat', source: 'current', kind: 'note', id: '1', base: 0, body: { layout: 1, seq: 0, doc: { seq: 0 } } });
  assert.throws(() => openJournal(ws.data), /not isolated/);
  assert.throws(() => createJournaledCoordinator({ dir: ws.data, identities: [dev.identity] }), /not isolated/);
  assert.equal(data.snapshot().slots, 2, 'still no journal write into the shared directory');
});

test('acks are emitted only after a durable apply and reference that receipt', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const { coordinator, journal } = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });

  const out = coordinator.apply(signed(dev, { changeId: 'c1', source: 'current', kind: 'note', id: 7, base: 0, body: { text: 'hello' } }));
  assert.equal(out.status, 'committed');
  assert.equal(typeof out.ack.commit, 'string');

  const receipt = journal.receipt(out.ack.commit);
  assert.ok(receipt, 'ack token resolves to a receipt');
  assert.equal(receipt.durable, true);
  assert.equal(receipt.status, 'applied');
  assert.equal(receipt.duplicate, false);
  assert.match(receipt.changeId, /^j1\.\d+\.[a-f0-9]{32}$/);
  assert.equal(receipt.slot, journal.store.snapshot().slots);
  assert.equal(journal.seq(), out.ack.seq);
});

test('offline task and note are durably queued, then drained after a restart', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  first.coordinator.goOffline();

  const task = signed(dev, { changeId: 'c-task', source: 'current', kind: 'task', id: 12, base: 0, body: { title: 'offline task' } });
  const note = signed(dev, { changeId: 'c-note', source: 'current', kind: 'note', id: 12, base: 0, body: { text: 'offline note' } });
  for (const delivery of [task, note]) {
    const queued = first.coordinator.apply(delivery);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.ack, null, 'no ack while offline');
  }
  assert.equal(first.coordinator.snapshot().pendingCount, 2);
  assert.equal(first.coordinator.snapshot().entities.length, 0);

  // Restart: fresh journal + coordinator over the same directory.
  const second = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  assert.equal(second.coordinator.snapshot().pendingCount, 2);
  assert.ok(second.coordinator.pending().every((entry) => entry.proof === undefined));

  const { flushed } = second.coordinator.reconnect();
  assert.deepEqual(flushed.map((f) => [f.changeId, f.status]), [['c-task', 'committed'], ['c-note', 'committed']]);
  for (const f of flushed) assert.equal(second.journal.receipt(f.ack.commit).durable, true);

  const snap = second.coordinator.snapshot();
  assert.equal(snap.pendingCount, 0);
  // Same original number 12 in two kinds stays two distinct records.
  assert.deepEqual(
    snap.entities.map((e) => [e.key, e.revision, e.body]).sort(),
    [
      ['current/task/n:12', 1, { title: 'offline task' }],
      ['current/note/n:12', 1, { text: 'offline note' }],
    ].sort(),
  );
});

test('a stale base conflicts without losing either side', () => {
  const ws = workspace();
  const a = device('dev-a');
  const b = device('dev-b');
  const { coordinator, journal } = createJournaledCoordinator({ dir: ws.meta, identities: [a.identity, b.identity] });

  const head = coordinator.apply(signed(a, { changeId: 'c1', source: 'current', kind: 'task', id: 9, base: 0, body: { title: 'from A' } }));
  assert.equal(head.status, 'committed');
  const stale = coordinator.apply(signed(b, { changeId: 'c2', source: 'current', kind: 'task', id: 9, base: 0, body: { title: 'from B' } }));
  assert.equal(stale.status, 'conflict');
  assert.equal(stale.retains, 'both');
  assert.equal(stale.headRevision, 1);

  const entity = coordinator.snapshot().entities.find((e) => e.key === 'current/task/n:9');
  assert.deepEqual(entity.body, { title: 'from A' });
  assert.deepEqual(entity.retained.map((r) => r.body), [{ title: 'from B' }]);
  // The conflict survives a restart because it was durably journalled.
  const reopened = createJournaledCoordinator({ dir: ws.meta, identities: [a.identity, b.identity] });
  assert.equal(reopened.coordinator.snapshot().conflicts.length, 1);
  assert.ok(journal.store.snapshot().slots >= 3);
});

test('a tampered replay is quarantined without locking the legitimate sender out', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const { coordinator } = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const delivery = signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 3, base: 0, body: { title: 'once' } });

  const first = coordinator.apply(delivery);
  const replay = coordinator.apply(delivery);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(coordinator.snapshot().entities.length, 1);

  // Same changeId, different bytes: refused, logged as evidence, never applied.
  const tampered = signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 3, base: 0, body: { title: 'swapped' } });
  const out = coordinator.apply(tampered);
  assert.equal(out.status, 'quarantined');
  assert.equal(out.reason, 'tampered-replay');
  assert.equal(out.ack, null, 'a quarantined delivery is never acked');
  const afterTamper = coordinator.snapshot();
  assert.equal(afterTamper.entities.length, 1);
  assert.deepEqual(afterTamper.entities[0].body, { title: 'once' }, 'the prior body survives untouched');

  // No forged lockout: a failed proof on the wire must not revoke or quarantine
  // the device whose id it carried.
  const device_ = afterTamper.devices.find((d) => d.deviceId === 'dev-a');
  assert.equal(device_.quarantined, false);
  assert.equal(device_.status, 'approved');
  const logged = afterTamper.quarantine.at(-1);
  assert.equal(logged.reason, 'tampered-replay');
  assert.equal(logged.deviceStateChanged, false);

  // The legitimate sender can therefore still make progress with a fresh,
  // correctly signed change on the current head.
  const fresh = coordinator.apply(signed(dev, { changeId: 'c2', source: 'current', kind: 'task', id: 3, base: 1, body: { title: 'second' } }));
  assert.equal(fresh.status, 'committed');
  assert.equal(fresh.revision, 2);
  assert.equal(fresh.ack.changeId, 'c2');
  assert.deepEqual(coordinator.snapshot().entities[0].body, { title: 'second' });

  // Only a real revocation denies the sender - and it denies it immediately.
  assert.equal(coordinator.revokeDevice('dev-a', 'test-revocation').status, 'revoked');
  const denied = coordinator.apply(signed(dev, { changeId: 'c3', source: 'current', kind: 'task', id: 3, base: 2, body: { title: 'after revocation' } }));
  assert.equal(denied.status, 'quarantined');
  assert.equal(denied.reason, 'revoked-device');
  assert.equal(denied.ack, null);
  const end = coordinator.snapshot();
  assert.deepEqual(end.entities[0].body, { title: 'second' }, 'nothing landed after revocation');
  assert.equal(end.entities[0].revision, 2);
});

test('a concurrent stale head and a duplicate seq are both refused', () => {
  const ws = workspace();
  const left = openJournal(ws.meta);
  const right = openJournal(ws.meta);
  assert.equal(left.read(), null);
  assert.equal(right.read(), null);

  const doc = (seq) => ({ version: 1, seq, entities: {}, devices: {} });
  const token = left.commit(doc(1));
  assert.equal(typeof token, 'string');

  assert.throws(() => right.commit(doc(1)), /concurrent write rejected/);
  assert.throws(() => left.commit(doc(1)), /stale or duplicate write/);
  assert.throws(() => left.commit(doc(0)), /stale or duplicate write/);
  assert.equal(left.store.snapshot().slots, 1, 'no extra slot was written');

  // After re-reading the winner's state, the loser can commit again.
  assert.deepEqual(right.read(), doc(1));
  assert.equal(typeof right.commit(doc(2)), 'string');
  assert.equal(right.store.snapshot().slots, 2);
  assert.throws(() => left.commit(doc(3)), /concurrent write rejected/);
});

test('revocation persists across restart; recovery needs explicit re-approval then review', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const first = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  assert.equal(first.coordinator.apply(signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 5, base: 0, body: { v: 1 } })).status, 'committed');
  assert.equal(first.coordinator.revokeDevice('dev-a', 'test-revocation').status, 'revoked');
  assert.equal(first.coordinator.apply(signed(dev, { changeId: 'c2', source: 'current', kind: 'task', id: 5, base: 1, body: { v: 2 } })).status, 'quarantined');

  // Restart: the boot-time loop attaches the identity, so the durable revocation
  // is still in force - startup is not an implicit re-approval.
  const second = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const booted = second.coordinator.snapshot().devices.find((d) => d.deviceId === 'dev-a');
  assert.equal(booted.status, 'revoked', 'attaching an identity at boot does not re-approve it');
  assert.equal(booted.quarantined, true);
  const blocked = second.coordinator.apply(signed(dev, { changeId: 'c3', source: 'current', kind: 'task', id: 5, base: 1, body: { v: 3 } }));
  assert.equal(blocked.status, 'quarantined');
  assert.equal(blocked.reason, 'revoked-device');
  assert.equal(blocked.ack, null);

  // A reviewed recovery alone cannot undo a revocation: without a fresh approval
  // decision there is nothing to recover to.
  assert.throws(() => second.coordinator.recoverDevice('dev-a'), /reviewedBy/);
  const premature = second.coordinator.recoverDevice('dev-a', { reviewedBy: 'controller', note: 'offline review' });
  assert.equal(premature.status, 'not-approved');
  assert.equal(premature.quarantined, true);
  assert.equal(second.coordinator.snapshot().recoveries.length, 0, 'a refused recovery is not recorded');
  assert.equal(
    second.coordinator.apply(signed(dev, { changeId: 'c3b', source: 'current', kind: 'task', id: 5, base: 1, body: { v: 3 } })).reason,
    'revoked-device',
  );

  // Explicit re-approval, then the reviewed recovery: approval re-admits the
  // device but deliberately leaves the sticky quarantine in place.
  const reapproved = second.coordinator.registerDevice(dev.identity);
  assert.equal(reapproved.status, 'approved');
  assert.equal(reapproved.quarantined, true);
  const stillHeld = second.coordinator.apply(signed(dev, { changeId: 'c3c', source: 'current', kind: 'task', id: 5, base: 1, body: { v: 3 } }));
  assert.equal(stillHeld.status, 'quarantined');
  assert.equal(stillHeld.reason, 'device-quarantined');

  assert.equal(second.coordinator.recoverDevice('dev-a', { reviewedBy: 'controller', note: 'offline review' }).status, 'recovered');
  const recovered = second.coordinator.apply(signed(dev, { changeId: 'c4', source: 'current', kind: 'task', id: 5, base: 1, body: { v: 4 } }));
  assert.equal(recovered.status, 'committed');
  assert.equal(recovered.revision, 2);

  const third = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const snap = third.coordinator.snapshot();
  assert.deepEqual(snap.recoveries.map((r) => [r.deviceId, r.reviewedBy]), [['dev-a', 'controller']]);
  assert.deepEqual(snap.entities.find((e) => e.key === 'current/task/n:5').body, { v: 4 });
  // Attaching at boot preserves the recovered state too: approved, not quarantined.
  const back = snap.devices.find((d) => d.deviceId === 'dev-a');
  assert.equal(back.status, 'approved');
  assert.equal(back.quarantined, false);
});

test('credential-like fields are refused and nothing secret reaches the disk', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const { coordinator, journal } = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const good = coordinator.apply(signed(dev, { changeId: 'c1', source: 'current', kind: 'note', id: 1, base: 0, body: { text: 'ok' } }));
  assert.equal(good.status, 'committed');
  const slotsBefore = journal.store.snapshot().slots;
  const seqBefore = coordinator.snapshot().seq;

  assert.throws(
    () => coordinator.apply(signed(dev, { changeId: 'c2', source: 'current', kind: 'note', id: 2, base: 0, body: { apiKey: 'leak-me' } })),
    /credential-like field/,
  );
  assert.equal(journal.store.snapshot().slots, slotsBefore, 'the refused write never became a slot');
  assert.equal(coordinator.snapshot().seq, seqBefore, 'coordinator state did not advance');

  // The writer is not wedged: a clean change still commits.
  const next = coordinator.apply(signed(dev, { changeId: 'c3', source: 'current', kind: 'note', id: 3, base: 0, body: { text: 'still works' } }));
  assert.equal(next.status, 'committed');

  const raw = rawSlots(journal.dir);
  assert.ok(!raw.includes(SECRET), 'no identity secret on disk');
  assert.ok(!raw.includes('leak-me'), 'no refused payload on disk');
  assert.ok(!raw.includes('"verify"'), 'no verifier persisted');
  assert.equal(fs.statSync(journal.dir).mode & 0o7777, 0o700);
});

test('a leased commit refuses devices that a leased read would refuse', () => {
  const ws = workspace();
  const lease = { assertOwned() {} };
  const journal = openJournal(ws.meta, lease);
  assert.equal(journal.read(), null);

  const row = { deviceId: 'dev-b', source: 'current', status: 'approved', quarantined: false };
  const missing = { version: 2, seq: 1, entities: {} };
  for (const doc of [missing, ...[null, [], 'none', { 'd:dev-a': row }, { 'd:dev-a': null }]
    .map((devices) => ({ ...missing, devices }))]) {
    assert.throws(() => journal.commit(doc), /invalid device bindings/, JSON.stringify(doc.devices));
  }
  assert.equal(journal.store.snapshot().slots, 0, 'no refused document became a slot');

  const good = { ...missing, devices: { 'd:dev-b': row } };
  assert.equal(typeof journal.commit(good), 'string');
  assert.equal(journal.store.snapshot().slots, 1);
  assert.deepEqual(openJournal(ws.meta, lease).read(), good);
});

test('an old journal without devices still reads without a lease', () => {
  const ws = workspace();
  const old = { version: 1, seq: 1, entities: {} };
  openJournal(ws.meta).store.apply({
    changeId: 'old-writer', source: 'current', kind: 'note', id: '1', base: 0,
    body: { layout: 1, seq: 1, doc: old },
  });
  assert.deepEqual(openJournal(ws.meta).read(), old);
  assert.throws(() => openJournal(ws.meta, { assertOwned() {} }).read(), /invalid device bindings/);
});

test('only a recovery that lifts a quarantine is offered as one, for one use', () => {
  const dev = device('dev-a');
  const review = { reviewedBy: 'controller', note: 'offline review' };
  const taken = [];
  let last;
  const coordinator = createCoordinator({
    store: {
      read: () => null,
      commit(doc) {
        last = doc;
        // A copy says the same and is worth nothing. The object itself is, once.
        taken.push([structuredClone(doc), doc, doc].map((one) => takeRecovery(one) !== null));
        return `token-${doc.seq}`;
      },
    },
    identities: [dev.identity],
  });
  coordinator.apply(signed(dev, { changeId: 'c1', source: 'current', kind: 'task', id: 1, base: 0, body: { v: 1 } }));
  coordinator.revokeDevice('dev-a');
  coordinator.registerDevice(dev.identity);
  assert.equal(taken.length, 5);
  assert.ok(taken.flat().every((marked) => marked === false), 'another commit was offered as a recovery');

  taken.length = 0;
  assert.equal(coordinator.recoverDevice('dev-a', review).status, 'recovered');
  // Again, with nothing left to lift: it still succeeds, and is an ordinary commit.
  assert.equal(coordinator.recoverDevice('dev-a', review).status, 'recovered');
  assert.deepEqual(taken, [[false, true, false], [false, false, false]]);
  assert.equal(coordinator.snapshot().recoveries.length, 2);
  for (const other of [last, null, undefined, 'dev-a', review, {}]) assert.equal(takeRecovery(other), null);
});

test('an offer ends with the commit it was made for', () => {
  const dev = device('dev-a');
  const kept = [];
  let failing = false;
  const coordinator = createCoordinator({
    store: {
      read: () => null,
      commit(doc) {
        kept.push(doc);
        if (failing) throw new Error('store failed');
        return `token-${doc.seq}`;
      },
    },
    identities: [dev.identity],
  });
  coordinator.revokeDevice('dev-a');
  coordinator.registerDevice(dev.identity);
  failing = true;
  assert.throws(() => coordinator.recoverDevice('dev-a', { reviewedBy: 'controller' }), /store failed/);
  assert.equal(takeRecovery(kept.at(-1)), null, 'a failed commit left its offer behind');
  assert.equal(coordinator.snapshot().devices[0].quarantined, true);
  failing = false;
  assert.equal(coordinator.recoverDevice('dev-a', { reviewedBy: 'controller' }).status, 'recovered');
  assert.equal(takeRecovery(kept.at(-1)), null, 'an unused offer stayed open');
});

test('the one permitted document is made again from the held one', () => {
  const held = {
    version: 2, seq: 7, entities: {}, changes: {}, conflicts: [], quarantine: [], pending: [],
    devices: { 'd:dev-a': { deviceId: 'dev-a', source: 'current', status: 'approved', quarantined: true } },
  };
  const before = structuredClone(held);
  const waiting = [2, 1].map((queuedAt) => ({ changeId: `c${queuedAt}`, device: 'dev-a', queuedAt, heldAtSeq: 6, reason: 'revoked-device' }));
  // `held` is a field an older writer may not have written yet.
  for (const saved of [held, { ...held, held: waiting }]) {
    for (const replayHeld of [true, false]) {
      let made;
      let offered;
      const coordinator = createCoordinator({
        store: {
          read: () => saved,
          commit(doc) {
            offered = doc;
            const ticket = takeRecovery(doc);
            made = rebuildRecovery(ticket, saved);
            assert.equal(rebuildRecovery(ticket, saved), null, 'a ticket was opened twice');
            return 'token';
          },
        },
      });
      coordinator.recoverDevice('dev-a', { reviewedBy: 'controller', note: 'n', replayHeld });
      assert.equal(made.device, 'd:dev-a');
      assert.deepEqual(made.held, made.startedFrom);
      assert.deepEqual(made.rebuilt, made.produced);
      assert.deepEqual([made.held.seq, made.rebuilt.seq], [7, 8]);
      assert.equal(made.rebuilt.text, canonical(offered));
    }
  }
  assert.deepEqual(held, before, 'the held document was changed');
  for (const forged of [null, {}, Object.freeze({}), 'dev-a', held]) assert.equal(rebuildRecovery(forged, held), null);
});

test('without a standing new approval a recovery commits nothing', () => {
  const ws = workspace();
  const dev = device('dev-a');
  const { coordinator, journal } = createJournaledCoordinator({ dir: ws.meta, identities: [dev.identity] });
  const attempt = () => {
    const { slots } = journal.store.snapshot();
    const out = coordinator.recoverDevice('dev-a', { reviewedBy: 'controller' });
    assert.deepEqual([out.status, out.quarantined], ['not-approved', true]);
    assert.equal(journal.store.snapshot().slots, slots);
    assert.equal(openJournal(ws.meta).read().devices['d:dev-a'].quarantined, true);
  };
  coordinator.revokeDevice('dev-a');
  attempt();
  // Revoked once more after the approval: the approval no longer stands.
  coordinator.registerDevice(dev.identity);
  coordinator.revokeDevice('dev-a');
  attempt();
});

// Journals of an earlier release. It saved whole numbers beyond the exact range,
// which a new change may not hold. The number is carried on inside the entry it
// was saved with; nothing else may bring one in.
const { digestOf, pullPayload } = __internals;
const EARLIER_STORE = new URL('../runtime/compat/fixtures/work/modules/tasks/store.mjs', import.meta.url);
const EARLIER_SHA256 = '2258f71321f49a1772d3fb8f9ef4f2dd2f032755cd70257311fb8fb89c17b79e';
const LARGE = 2 ** 53;
const STAND_IN = 2 ** 52 + 1;
const BODY_LIMIT = 1024 * 1024 - 4096;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const files = (dir) => fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(join(dir, name, 'entry'), 'utf8')]);
const push = ({ coordinator }, dev, fields) => coordinator.apply(signed(dev, { source: 'current', ...fields }));
const pull = ({ coordinator }, dev) =>
  coordinator.pull({ device: dev.deviceId, since: 0, proof: dev.sign(pullPayload(dev.deviceId, 0)) });

/** The change that saves a document as the next revision of its journal, in layout 1. */
function journalChange(doc) {
  const { seq } = doc;
  const hash = sha256(`journal.meta.v1\n${seq}\n${canonical(doc)}`);
  return {
    changeId: `j1.${seq}.${hash.slice(0, 32)}`,
    source: 'current', kind: 'note', id: '1', base: seq - 1, body: { layout: 1, seq, doc },
  };
}

/** The frozen store of that release. It needs Node built-ins only. */
async function openEarlier(dir) {
  assert.equal(sha256(fs.readFileSync(EARLIER_STORE)), EARLIER_SHA256, 'the writer must be the frozen earlier store');
  return (await import(EARLIER_STORE.href)).openStore(dir);
}

/**
 * The folder that release left behind: 2^53 in a head, in a kept conflict copy
 * and as a record id, and in an edit that still waits if `queued` is set.
 *
 * The current coordinator makes each document, with an exact stand-in for the
 * number. The number and the digests over it are put in before the earlier
 * store commits the document, so nothing on disk is changed afterwards.
 * `large: false` keeps the stand-in and gives a twin with exact numbers only.
 */
async function earlierJournal({ large = true, queued = false, padding = 0 } = {}) {
  const { base, meta } = workspace();
  const [a, b] = ['dev-a', 'dev-b'].map((deviceId) => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    // The kind of proof that the server checks as well.
    const sign = (payload) => signWith(null, Buffer.from(canonical(payload)), privateKey).toString('base64');
    const verify = (payload, proof) => proof === sign(payload);
    return { deviceId, sign, identity: { deviceId, source: 'current', publicKey, verify } };
  });
  const real = (value) => (large ? JSON.parse(JSON.stringify(value).replaceAll(`${STAND_IN}`, `${LARGE}`)) : value);
  const edits = [
    [a, 'task', 1, { size: STAND_IN, list: [1, { deep: -STAND_IN }] }],
    [b, 'task', 1, { size: STAND_IN, title: 'the other side' }],
    [b, 'note', STAND_IN, { text: 'a large id' }],
    [b, 'note', 2, { text: 'plain' + 'x'.repeat(padding) }],
    [a, 'note', 6, { size: STAND_IN }],
  ].map(([dev, kind, id, body], i) => [dev, { changeId: `old-${i + 1}`, source: 'current', kind, id, base: 0, body }]);
  const digests = edits.flatMap(([dev, fields]) => {
    const draft = proofPayload({ ...fields, device: dev.deviceId });
    return [[digestOf(draft.body), digestOf(real(draft).body)], [digestOf(draft), digestOf(real(draft))]];
  });

  const earlier = await openEarlier(join(base, 'earlier'));
  let doc;
  function commit(draft) {
    doc = JSON.parse(digests.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(real(draft))));
    const receipt = earlier.apply(journalChange(doc));
    assert.deepEqual([receipt.status, receipt.durable, receipt.duplicate], ['applied', true, false]);
    return receipt.digest;
  }
  const writer = { coordinator: createCoordinator({ store: { read: () => null, commit }, identities: [a.identity, b.identity] }) };
  const saved = edits.slice(0, 4);
  assert.deepEqual(saved.map(([dev, fields]) => push(writer, dev, fields).status),
    ['committed', 'conflict', 'committed', 'committed']);
  if (queued) {
    writer.coordinator.goOffline();
    assert.equal(push(writer, ...edits[4]).status, 'queued');
  }

  fs.renameSync(earlier.dir, meta);
  assert.equal(rawSlots(meta).includes(`"size":${LARGE}`), large, 'the digits on disk');
  return {
    base, dir: meta, doc, a, b,
    bytes: Buffer.byteLength(JSON.stringify({ layout: 1, seq: doc.seq, doc })),
    deliveries: saved.map(([dev, fields]) => signed(dev, real(fields))),
    open: (options) => createJournaledCoordinator({ dir: meta, identities: [a.identity, b.identity], ...options }),
  };
}

/** What the old edits left in a document, apart from the plain note that later edits replace. */
const oldParts = ({ entities, conflicts, changes }) => ({
  entities: Object.fromEntries(Object.entries(entities)
    .filter(([key, row]) => key !== 'current/note/n:2' && row.history[0].changeId.startsWith('old-'))),
  conflicts: conflicts.filter((row) => row.changeId.startsWith('old-')),
  changes: Object.fromEntries(Object.entries(changes).filter(([key]) => key.startsWith('c:old-'))),
});

for (const compacted of [false, true]) {
  test(`an earlier journal with large integers takes later edits${compacted ? ' after compaction' : ''}`, async () => {
    const old = await earlierJournal();
    if (compacted) assert.equal(openJournal(old.dir).store.compact().checkpoint, old.doc.seq - 1);
    const before = files(old.dir);
    const first = old.open();
    assert.deepEqual(first.journal.read(), old.doc);
    // Every old edit is known by its digest: a repeat gets its first receipt.
    for (const [i, delivery] of old.deliveries.entries()) {
      const { replayed, ack } = first.coordinator.apply(delivery);
      assert.deepEqual([replayed, ack.changeId, ack.seq], [true, delivery.changeId, i + 3]);
      assert.equal(first.journal.receipt(ack.commit).revision, ack.seq);
    }
    assert.deepEqual(files(old.dir), before, 'opening and repeating must not write');

    assert.equal(push(first, old.b, { changeId: 'new-1', kind: 'note', id: 3, base: 0, body: { text: 'new' } }).status, 'committed');
    assert.equal(push(first, old.a, { changeId: 'new-2', kind: 'note', id: 2, base: 1, body: { text: 'next' } }).status, 'committed');
    assert.deepEqual(oldParts(first.journal.read()), oldParts(old.doc));

    // After a restart the old record can be replaced as well. Its conflict copy stays.
    const second = old.open();
    assert.equal(push(second, old.a, { changeId: 'new-3', kind: 'task', id: 1, base: 1, body: { size: 7 } }).status, 'committed');
    const saved = second.journal.read();
    const row = saved.entities['current/task/n:1'];
    assert.deepEqual([row.head.revision, row.head.body], [2, { size: 7 }]);
    assert.deepEqual(row.retained, old.doc.entities['current/task/n:1'].retained);

    assert.equal(second.journal.store.compact().compacted, true);
    const third = old.open();
    assert.deepEqual(third.journal.read(), saved);
    assert.equal(push(third, old.b, { changeId: 'new-4', kind: 'note', id: 4, base: 0, body: { text: 'last' } }).status, 'committed');

    // It is still a folder that the earlier store can open.
    const doc = third.journal.read();
    const back = join(old.base, 'back');
    fs.renameSync(old.dir, back);
    assert.deepEqual((await openEarlier(back)).snapshot().records.map(({ body }) => body), [{ layout: 1, seq: doc.seq, doc }]);
  });
}

for (const state of ['as it was left', 'after compaction', 'at the size limit']) {
  test(`a device of an earlier journal with large integers is revoked for good, ${state}`, async () => {
    const full = state === 'at the size limit';
    const old = await earlierJournal({ padding: full ? BODY_LIMIT - (await earlierJournal()).bytes : 0 });
    if (full) assert.equal(old.bytes, BODY_LIMIT);
    const compact = (journal) => {
      if (state === 'after compaction') assert.equal(journal.store.compact().compacted, true);
    };
    compact(openJournal(old.dir));

    let owned = true;
    let entries;
    const lease = {
      assertOwned() {
        if (!owned) throw new Error('the lease is lost');
        entries = fs.readdirSync(old.dir).length;
      },
    };
    const first = old.open({ lease, openMode: 'existing' });
    const before = files(old.dir);
    owned = false;
    assert.throws(() => first.coordinator.revokeDevice('dev-a'), /the lease is lost/);
    assert.deepEqual(files(old.dir), before);
    owned = true;
    assert.deepEqual(first.coordinator.revokeDevice('dev-a'), { status: 'revoked', deviceId: 'dev-a', quarantined: true });
    assert.equal(entries, fs.readdirSync(old.dir).length, 'the lease must be checked after the last write too');
    assert.equal(first.journal.store.snapshot().records[0].body.layout, full ? 2 : 1);
    compact(first.journal);

    const assertRevoked = (service) => {
      const doc = service.journal.read();
      const { status, quarantined } = doc.devices['d:dev-a'];
      assert.deepEqual([status, quarantined], ['revoked', true]);
      assert.deepEqual(doc.quarantine.map((row) => [row.deviceId, row.reason]), [['dev-a', 'revoked']]);
      assert.deepEqual(oldParts(doc), oldParts(old.doc));
      const late = push(service, old.a, { changeId: 'late', kind: 'note', id: 5, base: 0, body: { text: 'late' } });
      assert.deepEqual([late.status, late.reason, late.ack], ['quarantined', 'revoked-device', null]);
      const denied = pull(service, old.a);
      assert.deepEqual([denied.status, denied.changes], ['quarantined', []]);
    };
    const second = old.open();
    assertRevoked(second);
    // A good change of the other device neither undoes the revocation nor is lost.
    assert.equal(push(second, old.b, { changeId: 'new-1', kind: 'note', id: 2, base: 1, body: { text: 'short' } }).status, 'committed');
    const third = old.open();
    assertRevoked(third);
    const { status, changes } = pull(third, old.b);
    assert.equal(status, 'ok');
    const bodies = Object.fromEntries(changes.map((row) => [row.changeId, row.body]));
    const [head, conflict, largeId] = old.deliveries;
    assert.deepEqual(bodies, { 'old-1': head.body, 'old-2': conflict.body, 'old-3': largeId.body, 'new-1': { text: 'short' } });
  });
}

test('a server start revokes a device of an earlier journal with large integers for good', async () => {
  const old = await earlierJournal();
  // The server keeps the journal under this name, and its lease beside it.
  const dir = join(old.base, 'device-sync');
  fs.renameSync(old.dir, dir);
  const before = files(dir);
  const start = (revoked) => createDeviceSync(old.base, {
    devices: [old.a, old.b].map(({ deviceId, identity: { source, publicKey } }) => ({
      deviceId, source, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), revoked: revoked.includes(deviceId),
    })),
  });
  const assertServed = async (server) => {
    assert.deepEqual(fs.readdirSync(old.base).sort(), ['.device-sync.lease', 'device-sync']);
    const pullBy = ({ deviceId, sign }) =>
      server({ op: 'pull', query: { device: deviceId, since: 0, proof: sign(pullPayload(deviceId, 0)) } });
    const pulled = await pullBy(old.a);
    assert.deepEqual([pulled.status, pulled.changes], ['quarantined', []]);
    const late = signed(old.a, { changeId: 'late', source: 'current', kind: 'note', id: 5, base: 0, body: { text: 'late' } });
    const refused = await server({ op: 'push', delivery: late });
    assert.deepEqual([refused.status, refused.reason, refused.ack], ['quarantined', 'revoked-device', null]);

    // The other device still gets every old edit, and the first receipt for its own.
    const { status, changes } = await pullBy(old.b);
    assert.equal(status, 'ok');
    assert.deepEqual(changes.map((row) => [row.changeId, row.body]), old.deliveries.map((row) => [row.changeId, row.body]));
    const again = await server({ op: 'push', delivery: old.deliveries[1] });
    assert.deepEqual([again.status, again.replayed, again.ack.seq], ['conflict', true, 4]);
  };

  const first = start(['dev-a']);
  await assertServed(first);
  first.close();
  assert.deepEqual(fs.readdirSync(old.base), ['device-sync'], 'no lease may stay behind');
  const denied = files(dir);
  assert.equal(denied.length, before.length + 2, 'the request and its completion');
  assert.deepEqual(denied.slice(0, before.length), before);

  // The next start does not name the device as revoked. Only the journal still does.
  const second = start([]);
  await assertServed(second);
  assert.deepEqual(files(dir), denied);
  const good = signed(old.b, { changeId: 'new-1', source: 'current', kind: 'note', id: 3, base: 0, body: { text: 'new' } });
  assert.equal((await second({ op: 'push', delivery: good })).status, 'committed');
  second.close();
  assert.deepEqual(fs.readdirSync(old.base), ['device-sync']);

  const doc = openJournal(dir).read();
  assert.deepEqual(Object.values(doc.devices).map((row) => [row.deviceId, row.status, row.quarantined]),
    [['dev-a', 'revoked', true], ['dev-b', 'approved', false]]);
  assert.deepEqual(oldParts(doc), oldParts(old.doc));
  assert.deepEqual(files(dir).slice(0, denied.length), denied);
});

test('new large integers stay refused in an earlier journal, and nothing is written', async () => {
  const old = await earlierJournal();
  const service = old.open();
  const before = files(old.dir);
  const { body } = old.doc.entities['current/task/n:1'].head;
  const edits = [
    { kind: 'task', id: 1, base: 1, body }, // the saved body, but as a new edit
    { kind: 'task', id: 1, base: 0, body }, // the same as a conflict
    { kind: 'note', id: 2, base: 1, body: { text: 'plain', size: LARGE } },
    { kind: 'task', id: 3, base: 0, body: { list: [{ deep: -LARGE }] } },
    { kind: 'note', id: LARGE, base: 1, body: { text: 'an old id' } },
    { kind: 'note', id: LARGE + 2, base: 0, body: { text: 'a new id' } },
  ];
  for (const [i, fields] of edits.entries()) {
    assert.deepEqual(push(service, old.a, { changeId: `new-${i}`, ...fields }),
      { status: 'rejected', reason: 'invalid-body', ack: null }, `edit ${i}`);
  }

  // The stores take no such document from a caller either, not even the saved one.
  const [record] = service.journal.store.snapshot().records;
  for (const store of [service.journal.store, openStore(old.dir)]) {
    for (const base of [record.revision, 0]) {
      assert.throws(() => store.apply({ changeId: 'direct', source: 'current', kind: 'note', id: '1', base, body: record.body }),
        /integers must be exactly representable/);
    }
  }
  assert.deepEqual(files(old.dir), before);

  const exact = { changeId: 'new-exact', kind: 'task', id: 3, base: 0, body: { size: Number.MAX_SAFE_INTEGER } };
  assert.equal(push(service, old.a, exact).status, 'committed');
  assert.deepEqual(oldParts(old.open().journal.read()), oldParts(old.doc));
});

test('only an unchanged entry in its old place carries a large integer into the next document', async () => {
  const task = (doc) => doc.entities['current/task/n:1'];
  const withLargeId = (doc) => Object.values(doc.entities).find((row) => row.id >= STAND_IN);
  const changes = {
    'another value in the same field': (doc) => { task(doc).head.body.size += 2; },
    'the value in another field': (doc) => { const { body } = task(doc).head; body.other = body.size; delete body.size; },
    'another text beside the value': (doc) => { task(doc).head.body.title = 'new'; },
    'another change': (doc) => { task(doc).head.changeId = 'new-1'; },
    'another digest': (doc) => { task(doc).head.payloadDigest = '0'.repeat(64); },
    'another sequence': (doc) => { task(doc).head.seq += 1; },
    'another revision': (doc) => { task(doc).head.revision += 1; },
    'another text in the conflict copy': (doc) => { task(doc).retained[0].body.title = 'new'; },
    'another source of the conflict copy': (doc) => { task(doc).retained[0].deviceId = 'dev-a'; },
    'the conflict copy as the head': (doc) => { task(doc).head = { ...task(doc).retained[0], revision: 1 }; },
    'the body in another record': (doc) => { doc.entities['current/note/n:2'].head.body = structuredClone(task(doc).head.body); },
    'the whole record in another place': (doc) => {
      doc.entities['current/task/n:9'] = { ...task(doc), key: 'current/task/n:9', id: 9 };
      delete doc.entities['current/task/n:1'];
    },
    'another large id': (doc) => { withLargeId(doc).id += 2; },
    'a new record with a large id': (doc) => {
      const id = withLargeId(doc).id + 2;
      doc.entities[`current/note/n:${id}`] = { ...structuredClone(withLargeId(doc)), key: `current/note/n:${id}`, id };
    },
    'the body in a waiting edit': (doc) => {
      const { body, payloadDigest } = structuredClone(task(doc).head);
      doc.pending.push({ changeId: 'new-1', device: 'dev-a', source: 'current', kind: 'task', id: 1, base: 1, body,
        payloadDigest, verifiedAtSeq: doc.seq, queuedAt: doc.seq });
    },
    'the body in a held edit': (doc) => {
      changes['the body in a waiting edit'](doc);
      doc.held.push({ ...doc.pending.pop(), heldAtSeq: doc.seq, reason: 'revoked-device' });
    },
    'the value in the history': (doc) => { task(doc).history[0].revision = task(doc).head.body.size; },
    'the value in a device row': (doc) => { doc.devices['d:dev-a'].revokeRequestedAt = task(doc).head.body.size; },
  };
  const inexact = 'Change body integers must be exactly representable';
  const changed = { message: `${inexact}, except in a saved edit that stays as it is` };
  // The twin takes every one of these documents, so the number is the only reason to refuse them.
  for (const large of [false, true]) {
    const old = await earlierJournal({ large });
    const { journal } = old.open();
    const nextWith = (change) => {
      const doc = { ...structuredClone(old.doc), seq: journal.seq() + 1 };
      change(doc);
      return doc;
    };
    const attempt = (target, doc, name) => {
      const before = files(target.dir);
      if (large) {
        assert.throws(() => target.commit(doc), changed, name);
        assert.deepEqual(files(target.dir), before, name);
      } else {
        assert.equal(typeof target.commit(doc), 'string', name);
      }
    };
    for (const [name, change] of Object.entries(changes)) attempt(journal, nextWith(change), name);

    // At the size limit a revocation moves the journal to layout 2. The next document stays there.
    const full = (await earlierJournal({ large, padding: BODY_LIMIT - old.bytes })).open();
    assert.equal(full.coordinator.revokeDevice('dev-a').status, 'revoked');
    const packed = { ...full.journal.read(), seq: full.journal.seq() + 1 };
    changes['another value in the same field'](packed);
    attempt(full.journal, packed, 'layout 2');
    assert.equal(full.journal.store.snapshot().records[0].body.layout, 2);

    // An empty journal holds nothing that could be carried on.
    const empty = openJournal(join(old.base, 'empty'));
    const start = { ...structuredClone(old.doc), seq: 1 };
    if (large) assert.throws(() => empty.commit(start), { message: inexact });
    else assert.equal(typeof empty.commit(start), 'string');
    assert.equal(fs.readdirSync(empty.dir).length, large ? 0 : 1);

    const good = nextWith((doc) => { doc.entities['current/note/n:2'].head.body.text = 'changed'; });
    assert.equal(typeof journal.commit(good), 'string');
    assert.deepEqual(openJournal(old.dir).read(), good);
  }
});

test('a prepared change of an earlier journal is refused after another writer has saved', async () => {
  const old = await earlierJournal();
  const [one, two] = [openStore(old.dir), openStore(old.dir)];
  const nextDoc = (seq, text) => {
    const doc = { ...structuredClone(old.doc), seq };
    doc.entities['current/note/n:2'].head.body.text = text;
    return doc;
  };
  const prepare = (store, doc) => reviseJournal(store, journalChange(doc));
  const seq = old.doc.seq + 1;
  const [lateDoc, savedDoc] = [nextDoc(seq, 'late'), nextDoc(seq, 'saved')];
  const [saveLate, save] = [prepare(one, lateDoc), prepare(two, savedDoc)];
  const { status, durable, duplicate, revision } = save();
  assert.deepEqual([status, durable, duplicate, revision], ['applied', true, false, seq]);

  // Unchecked, the late change would be kept as a conflict copy and the repeated one confirmed as a duplicate.
  const before = files(old.dir);
  const moved = { message: 'Sync journal head moved, nothing was written' };
  for (const again of [saveLate, save, saveLate, () => prepare(one, lateDoc)]) assert.throws(again, moved);
  assert.deepEqual(files(old.dir), before);
  const { slots, conflicts, records } = one.snapshot();
  assert.deepEqual([slots, conflicts, records.map(({ body }) => body.doc)], [seq, [], [savedDoc]]);

  // On the new head the same handle can save, so the head was the only reason.
  const nextSaved = nextDoc(seq + 1, 'next');
  assert.equal(prepare(one, nextSaved)().status, 'applied');
  assert.deepEqual(openJournal(old.dir).read(), nextSaved);
});

test('a waiting edit with a large integer is not saved, dropped or confirmed, and blocks no revocation', async () => {
  // With an exact number the same edit is saved.
  const twin = (await earlierJournal({ large: false, queued: true })).open();
  assert.deepEqual(twin.coordinator.reconnect().flushed.map((row) => [row.changeId, row.status]), [['old-5', 'committed']]);

  const old = await earlierJournal({ queued: true });
  const waiting = old.doc.pending;
  assert.deepEqual(waiting.map((row) => [row.changeId, row.body]), [['old-5', { size: LARGE }]]);
  const assertStuck = () => {
    const { coordinator, journal } = old.open();
    const before = files(old.dir);
    assert.throws(() => coordinator.reconnect(), Error);
    assert.deepEqual(files(old.dir), before);
    assert.deepEqual([coordinator.pending(), coordinator.held()], [waiting, []]);
    assert.equal(Object.hasOwn(journal.read().changes, 'c:old-5'), false);
  };
  assertStuck();
  assert.equal(old.open().coordinator.revokeDevice('dev-a').status, 'revoked');
  assert.equal(old.open().journal.read().devices['d:dev-a'].status, 'revoked');
  assertStuck();
});
