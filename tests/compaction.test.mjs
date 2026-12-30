/**
 * node --test tests/compaction.test.mjs
 *
 * Isolated synthetic tests for local history compaction and restart/conflict
 * recovery only: every case builds its own store inside a fresh mkdtemp
 * directory and removes it afterwards. No real queue, spool, project, device or
 * network path is touched, no third-party dependency is used, and nothing here
 * reads or writes the staged snapshot files. The record ids and the
 * coordinator-style document are literals that reproduce the shapes the staged
 * queue snapshot really contains, scaled down so the suite stays a fast offline
 * check.
 *
 * What is asserted:
 *   - compact() retires superseded slots behind one checkpoint and the store
 *     still presents exactly the same records, conflicts and per-change history;
 *   - every durable idempotence key still resolves to its original receipt -
 *     same slot, revision, head and digest - and a mismatched replay is still
 *     refused, while a replay never appends a slot;
 *   - conflict copies, source/kind/id identity and the original slot numbers
 *     survive compaction, repeated compaction and further writes, including a
 *     delta encoded against a head whose slot has been reclaimed;
 *   - a crash between publishing a checkpoint and reclaiming the slots it
 *     covers, an abandoned staging directory and a superseded checkpoint are all
 *     read identically and are finished by recover();
 *   - a corrupted, forged, reordered or truncated checkpoint fails closed
 *     instead of degrading, and the store reads again once it is itself again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../modules/tasks/store.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Independent re-derivation of the store's canonical form: sorted keys, same values. */
const sorted = value => Array.isArray(value)
  ? value.map(sorted)
  : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]))
    : value;

const bodyDigest = body => sha256(JSON.stringify(sorted(body)));

/** Run a body against a private temp parent directory, then clean up. */
async function withTemp(body) {
  // realpath: macOS exposes /var and /tmp as symlinks, and the store refuses
  // roots that are not their own realpath.
  const parent = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'task-store-compaction-')));
  try {
    return await body(parent);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

const names = (root, prefix) =>
  fs.readdirSync(root).filter(name => new RegExp('^' + prefix + '\\d+$').test(name))
    .sort((a, b) => Number(a.replace(/\D+/g, '')) - Number(b.replace(/\D+/g, '')));

const slotDirs = root => names(root, 'change-');
const checkpointDirs = root => names(root, 'checkpoint-');
const stageDirs = root => fs.readdirSync(root).filter(name => name.startsWith('.stage-')).sort();

const rawEntry = (root, name) => JSON.parse(fs.readFileSync(join(root, name, 'entry'), 'utf8').slice(64));
const rawSlot = (root, slot) => rawEntry(root, 'change-' + slot);

/** Write an entry file the way the store publishes one: 0700 directory, 0600 entry. */
function writeEntry(root, name, value) {
  const json = JSON.stringify(value);
  const directory = join(root, name);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory);
  fs.writeFileSync(join(directory, 'entry'), sha256(json) + json);
  fs.chmodSync(join(directory, 'entry'), 0o600);
  fs.chmodSync(directory, 0o700);
}

/**
 * Version n of a coordinator document: a growing immutable slot list plus a few
 * fields that change on every mutation, i.e. the shape whose successive versions
 * the store stores as deltas.
 */
const doc = n => ({
  kind: 'coordinator',
  revision: n,
  updatedAt: '2026-12-15T00:00:' + String(n % 60).padStart(2, '0') + 'Z',
  owner: { session: 'v4-1368-compaction', role: 'coordinator', turn: n },
  slots: Array.from({ length: n }, (_, index) => ({
    n: index + 1,
    note: 'slot ' + (index + 1) + ' of the coordinator document',
  })),
});

const edit = (n, overrides = {}) => ({
  changeId: 'c-' + n, source: 'current', kind: 'task', id: '1368', base: n - 1, body: doc(n), ...overrides,
});

/**
 * A store that exercises every namespace: a long delta chain on one record, the
 * same ids in the other source and the other kind, a slug id, a note, and one
 * rejected attempt that must survive as a conflict copy. Returns each applied
 * change next to the receipt it produced, so a later case can replay the very
 * same change and compare against the very same receipt.
 */
function populate(store, versions) {
  const changes = [
    ...Array.from({ length: versions }, (_, index) => edit(index + 1)),
    { changeId: 'legacy-1', source: 'legacy', kind: 'task', id: '1368', base: 0, body: { title: 'legacy 1368' } },
    { changeId: 'note-1', source: 'current', kind: 'note', id: '1368', base: 0, body: { text: 'a note' } },
    { changeId: 'slug-1', source: 'current', kind: 'task', id: 'syc-05-poc', base: 0, body: { state: 'open' } },
    { changeId: 'stale-1', source: 'current', kind: 'task', id: '1368', base: 2, body: { title: 'stale attempt' } },
    { changeId: 'slug-2', source: 'current', kind: 'task', id: 'syc-05-poc', base: 1, body: { state: 'done' } },
  ];
  return changes.map(change => ({ change, receipt: store.apply(change) }));
}

const receiptOf = (applied, changeId) => applied.find(entry => entry.change.changeId === changeId).receipt;

test('compaction retires superseded slots and the store presents the same history', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    const versions = 24;
    populate(store, versions);

    const before = store.snapshot();
    assert.equal(before.checkpoint, null, 'an uncompacted store has no checkpoint');
    assert.equal(before.slots, versions + 5);
    assert.equal(slotDirs(root).length, versions + 5);
    assert.equal(checkpointDirs(root).length, 0);

    const receipt = store.compact();
    assert.equal(receipt.compacted, true);
    assert.equal(receipt.durable, true);
    assert.equal(receipt.verified, true);
    assert.equal(receipt.checkpoint, before.slots - 1, 'the checkpoint covers every slot but the newest');
    assert.equal(receipt.retained, 1, 'the newest change keeps a slot of its own');
    assert.equal(receipt.records, before.records.length);
    assert.equal(receipt.conflicts, before.conflicts.length);
    assert.equal(receipt.reclaimed.slots, before.slots - 1);
    assert.equal(receipt.reclaimed.checkpoints, 0);

    // On disk: one checkpoint plus the newest change slot, nothing staged.
    assert.deepEqual(checkpointDirs(root), ['checkpoint-' + (before.slots - 1)]);
    assert.deepEqual(slotDirs(root), ['change-' + before.slots],
      'a compacted store still holds a change slot, so a slot-prefix reader sees a gap, not an empty store');
    assert.deepEqual(stageDirs(root), []);
    assert.equal(fs.lstatSync(join(root, 'checkpoint-' + receipt.checkpoint)).mode & 0o7777, 0o700);
    assert.equal(fs.lstatSync(join(root, 'checkpoint-' + receipt.checkpoint, 'entry')).mode & 0o7777, 0o600);

    // A fresh handle - a restart - reads exactly the same store.
    const after = openStore(root).snapshot();
    assert.equal(after.checkpoint, receipt.checkpoint);
    assert.equal(after.slots, before.slots, 'compaction retires slots without renumbering or losing one');
    assert.ok(after.bytes < before.bytes,
      'compacted bytes ' + after.bytes + ' must be below the replayed bytes ' + before.bytes);
    assert.equal(slotDirs(root).length + checkpointDirs(root).length, 2,
      'a reader now replays two entries instead of ' + before.slots);
    assert.deepEqual(after.records, before.records, 'every record, body, revision and slot survives');
    assert.deepEqual(after.conflicts, before.conflicts, 'every conflict copy survives verbatim');
    assert.deepEqual(after.history, before.history, 'the full per-change history survives');
    assert.deepEqual(JSON.parse(JSON.stringify(after)), after, 'snapshot must be plain JSON');

    // Source, kind and id identity is untouched: #1368 in two sources and two
    // kinds is still three records, each keeping its own original number.
    assert.deepEqual(after.records.map(r => [r.source, r.kind, r.id, r.revision]), [
      ['current', 'task', '1368', versions],
      ['current', 'task', 'syc-05-poc', 2],
      ['current', 'note', '1368', 1],
      ['legacy', 'task', '1368', 1],
    ]);
  }));

test('every durable idempotence key still resolves to its original receipt', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    const applied = populate(store, 12);
    const slots = store.snapshot().slots;
    const compaction = store.compact();
    assert.equal(compaction.compacted, true);
    assert.ok(applied.some(entry => entry.receipt.status === 'conflict'),
      'the retired range must include a conflict receipt');

    const replayed = openStore(root);
    for (const { change, receipt } of applied) {
      const replay = replayed.apply(change);
      assert.equal(replay.duplicate, true, change.changeId + ' must still be known after compaction');
      assert.equal(replay.durable, true);
      assert.deepEqual({ ...replay, duplicate: false }, { ...receipt },
        change.changeId + ' must resolve to the receipt its own slot returned');
    }
    assert.equal(replayed.snapshot().slots, slots, 'a replay must not append a slot, compacted or not');

    // A replay of a retired changeId with different content is still refused.
    assert.throws(() => replayed.apply({
      changeId: 'note-1', source: 'current', kind: 'note', id: '1368', base: 0, body: { text: 'rewritten' },
    }), /Replay of changeId note-1 does not match the committed change/);
    // ... and a retired changeId can never be reused for a different record.
    assert.throws(() => replayed.apply({
      changeId: 'c-1', source: 'legacy', kind: 'note', id: '115b', base: 0, body: { text: 'x' },
    }), /Replay of changeId c-1 does not match the committed change/);
    assert.equal(replayed.snapshot().slots, slots);
  }));

test('writes continue after compaction, delta encoded against a reclaimed head slot', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    const versions = 20;
    const applied = populate(store, versions);
    const head = store.snapshot().records.find(r => r.kind === 'task' && r.source === 'current' && r.id === '1368');
    const compaction = store.compact();
    assert.ok(head.slot <= compaction.checkpoint, 'the head slot of the long chain must have been retired');
    assert.equal(fs.existsSync(join(root, 'change-' + head.slot)), false, 'the retired slot is really gone');

    // The next version of that record still lands, still as a delta, and the
    // delta still names the exact slot it supersedes - now held by the
    // checkpoint rather than by a directory of its own.
    const next = openStore(root).apply(edit(versions + 1));
    assert.equal(next.status, 'applied');
    assert.equal(next.revision, versions + 1);
    assert.equal(next.slot, compaction.slots + 1, 'a reclaimed slot number is never handed out again');
    const raw = rawSlot(root, next.slot);
    assert.equal(raw.body, undefined, 'the new version must still be delta encoded');
    assert.equal(raw.delta.from, head.slot, 'the delta names the head it was encoded against');
    assert.equal(raw.digest, bodyDigest(doc(versions + 1)));

    const state = openStore(root).snapshot();
    const record = state.records.find(r => r.kind === 'task' && r.source === 'current' && r.id === '1368');
    assert.deepEqual(record.body, sorted(doc(versions + 1)), 'the reconstructed body must equal the applied body');
    assert.equal(record.digest, bodyDigest(doc(versions + 1)));
    assert.equal(state.history.length, state.slots);
    assert.deepEqual(state.history.map(h => h.slot),
      Array.from({ length: state.slots }, (_, index) => index + 1), 'history stays dense across compaction');

    // A stale base after compaction is still a conflict against the real head,
    // read out of the checkpoint, and still survives as its own copy.
    const conflict = openStore(root).apply({
      changeId: 'stale-2', source: 'current', kind: 'task', id: '1368', base: 3, body: { title: 'late attempt' },
    });
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.head, versions + 1, 'the head comes from the checkpoint, not from a lost slot');
    assert.equal(conflict.revision, null);

    // Compacting again folds the new slots in and keeps both conflict copies.
    const again = openStore(root).compact();
    assert.equal(again.compacted, true);
    assert.equal(again.reclaimed.checkpoints, 1, 'the superseded checkpoint is dropped');
    assert.deepEqual(checkpointDirs(root), ['checkpoint-' + again.checkpoint]);
    const compacted = openStore(root).snapshot();
    assert.deepEqual(compacted.conflicts.map(c => [c.slot, c.changeId, c.base, c.head]), [
      [receiptOf(applied, 'stale-1').slot, 'stale-1', 2, versions],
      [conflict.slot, 'stale-2', 3, versions + 1],
    ]);
    assert.deepEqual(compacted.conflicts.map(c => c.body),
      [{ title: 'stale attempt' }, { title: 'late attempt' }], 'both rejected bodies survive');

    // A store with nothing new to retire is a no-op that writes nothing.
    const repeat = openStore(root).compact();
    assert.equal(repeat.compacted, false);
    assert.equal(repeat.checkpoint, again.checkpoint);
    assert.deepEqual(repeat.reclaimed, { slots: 0, checkpoints: 0, stages: 0 });
    assert.deepEqual(openStore(root).snapshot(), compacted, 'a second compaction changes nothing');
  }));

test('an empty or single-slot store is left exactly as it is', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    const empty = store.compact();
    assert.equal(empty.compacted, false);
    assert.equal(empty.checkpoint, null);
    assert.equal(empty.slots, 0);
    assert.deepEqual(fs.readdirSync(root), [], 'compacting an empty store writes nothing at all');

    store.apply({ changeId: 'only-1', source: 'current', kind: 'task', id: '115b', base: 0, body: { n: 1 } });
    const single = store.compact();
    assert.equal(single.compacted, false, 'one slot has nothing superseded to retire');
    assert.deepEqual(slotDirs(root), ['change-1']);
    assert.deepEqual(checkpointDirs(root), []);
    assert.equal(store.snapshot().records.length, 1);
  }));

test('an interrupted compaction, an abandoned stage and a superseded checkpoint all recover', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    populate(store, 10);

    // Keep the exact bytes of the slots compaction is about to reclaim, so the
    // crash window - checkpoint published, nothing reclaimed yet - can be
    // reproduced byte for byte rather than approximated.
    const saved = slotDirs(root).map(name => ({ name, bytes: fs.readFileSync(join(root, name, 'entry'), 'utf8') }));
    const compacted = store.compact();
    const expected = openStore(root).snapshot();
    assert.equal(expected.checkpoint, compacted.checkpoint);

    for (const slot of saved) {
      if (fs.existsSync(join(root, slot.name))) continue;
      fs.mkdirSync(join(root, slot.name));
      fs.writeFileSync(join(root, slot.name, 'entry'), slot.bytes);
      fs.chmodSync(join(root, slot.name, 'entry'), 0o600);
      fs.chmodSync(join(root, slot.name), 0o700);
    }
    assert.equal(slotDirs(root).length, saved.length, 'the crash window really has every covered slot back');
    assert.deepEqual(openStore(root).snapshot(), expected,
      'a store that crashed before reclaiming reads exactly like one that finished');

    // One abandoned staging directory from a killed writer, and one that a live
    // writer could still be filling: only the abandoned one may be reclaimed.
    for (const stage of ['.stage-abandoned', '.stage-live']) {
      fs.mkdirSync(join(root, stage));
      fs.writeFileSync(join(root, stage, 'entry'), 'partial');
      fs.chmodSync(join(root, stage, 'entry'), 0o600);
      fs.chmodSync(join(root, stage), 0o700);
    }
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(join(root, '.stage-abandoned'), old, old);

    const recovery = openStore(root).recover();
    assert.equal(recovery.durable, true);
    assert.equal(recovery.checkpoint, compacted.checkpoint);
    assert.equal(recovery.reclaimed.slots, saved.length - 1, 'every covered slot is reclaimed');
    assert.equal(recovery.reclaimed.stages, 1, 'only the abandoned stage is reclaimed');
    assert.deepEqual(stageDirs(root), ['.stage-live'], "a live writer's staging directory is left alone");
    assert.deepEqual(slotDirs(root), ['change-' + compacted.slots]);
    assert.deepEqual(openStore(root).snapshot(), expected, 'recovery frees space and changes nothing else');

    // Recovery is idempotent, and it never invents work on a clean store.
    const twice = openStore(root).recover();
    assert.deepEqual(twice.reclaimed, { slots: 0, checkpoints: 0, stages: 0 });
    assert.deepEqual(openStore(root).snapshot(), expected);

    // A checkpoint a later checkpoint superseded is ignored while it is there
    // and reclaimed when recovery runs.
    const stale = rawEntry(root, 'checkpoint-' + compacted.checkpoint);
    writeEntry(root, 'checkpoint-1', {
      number: 1,
      checkpoint: { schema: 1, changes: stale.checkpoint.changes.slice(0, 1), conflicts: [], records: [] },
    });
    assert.deepEqual(openStore(root).snapshot(), expected, 'the highest checkpoint is the one that counts');
    assert.equal(openStore(root).recover().reclaimed.checkpoints, 1);
    assert.deepEqual(checkpointDirs(root), ['checkpoint-' + compacted.checkpoint]);
    assert.deepEqual(openStore(root).snapshot(), expected);
  }));

test('a corrupted, forged or truncated checkpoint fails closed', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    populate(store, 6);
    const expected = store.snapshot();
    const compacted = store.compact();
    const name = 'checkpoint-' + compacted.checkpoint;
    const path = join(root, name, 'entry');
    const original = rawEntry(root, name);
    assert.ok(original.checkpoint.changes.length > 0 && original.checkpoint.records.length > 0);
    assert.equal(original.checkpoint.conflicts.length, 1, 'this case needs a retained conflict copy');

    // Each rewrite keeps the outer sha256 prefix valid, so only the checkpoint's
    // own ledger, digests and ordering rules can catch it.
    const rewrite = mutate => {
      const entry = mutate(JSON.parse(JSON.stringify(original)));
      const json = JSON.stringify(entry);
      fs.writeFileSync(path, sha256(json) + json);
      fs.chmodSync(path, 0o600);
    };
    const refuses = (pattern, message) =>
      assert.throws(() => openStore(root).snapshot(), pattern, message);

    rewrite(entry => { entry.checkpoint.records[0].body = { forged: true }; return entry; });
    refuses(/record body does not match its digest/, 'a rewritten record body must be caught by its digest');

    rewrite(entry => { entry.checkpoint.records[0].revision += 1; return entry; });
    refuses(/record does not match its ledger/, 'a bumped revision must be caught by the ledger');

    rewrite(entry => { entry.checkpoint.records[0].slot = 1; return entry; });
    refuses(/record does not match its ledger/, 'a record may not claim a slot its ledger does not give it');

    rewrite(entry => { entry.checkpoint.records[0].id = '999'; return entry; });
    refuses(/record is not in its ledger/, 'a record for an id the ledger never applied must be refused');

    rewrite(entry => { entry.checkpoint.records.pop(); return entry; });
    refuses(/missing a record its ledger applied/, 'a dropped record must be refused, not treated as absent');

    rewrite(entry => { entry.checkpoint.records.reverse(); return entry; });
    refuses(/records are out of order/, 'the record order is part of the checkpoint, not a detail');

    rewrite(entry => { entry.checkpoint.conflicts = []; return entry; });
    refuses(/does not retain every conflict copy/, 'a dropped conflict copy must be refused');

    rewrite(entry => { entry.checkpoint.conflicts[0].body = { title: 'rewritten' }; return entry; });
    refuses(/conflict copy does not match its digest/, 'a rewritten rejected body must be caught by its digest');

    rewrite(entry => { entry.checkpoint.conflicts[0].base += 1; return entry; });
    refuses(/conflict copy does not match its ledger/, 'a conflict copy may not disagree with its ledger row');

    rewrite(entry => { entry.checkpoint.changes.splice(2, 1); return entry; });
    refuses(/ledger is out of sequence/, 'a removed ledger row leaves a gap that must be refused');

    rewrite(entry => { entry.checkpoint.changes.pop(); return entry; });
    refuses(/does not cover every slot it claims/, 'a ledger that stops short of its own range must be refused');

    // A base and its revision moved together, so only the replay can catch them.
    rewrite(entry => { entry.checkpoint.changes[1][4] += 1; entry.checkpoint.changes[1][6] += 1; return entry; });
    refuses(/applies to a stale base/, 'a rewritten base must be caught by the replay');

    rewrite(entry => { entry.checkpoint.changes[1][4] += 1; return entry; });
    refuses(/ledger has an inconsistent revision/, 'a base that no longer implies its revision must be refused');

    rewrite(entry => { entry.checkpoint.changes[1][5] += 1; return entry; });
    refuses(/disagrees with its replayed head/, 'a rewritten head must be caught by the replay');

    rewrite(entry => { entry.checkpoint.changes[1][0] = entry.checkpoint.changes[0][0]; return entry; });
    refuses(/duplicate changeId/, 'two ledger rows may not share one changeId');

    rewrite(entry => { entry.checkpoint.changes[1][1] = 'queue'; return entry; });
    refuses(/ledger has an unknown namespace/, 'a ledger row may not invent a source');

    rewrite(entry => { entry.checkpoint.changes[1].pop(); return entry; });
    refuses(/ledger row is malformed/, 'a short ledger row must be refused');

    rewrite(entry => { entry.checkpoint.schema = 2; return entry; });
    refuses(/unsupported schema version/, 'an unknown checkpoint schema must be refused, not guessed');

    rewrite(entry => { delete entry.checkpoint.conflicts; return entry; });
    refuses(/checkpoint is malformed/, 'a checkpoint missing a section must be refused');

    rewrite(entry => { entry.body = { tampered: true }; return entry; });
    refuses(/checkpoint is malformed/, 'a checkpoint may not also carry a change body');

    rewrite(entry => { entry.number += 1; return entry; });
    refuses(/checkpoint is malformed/, 'a checkpoint may not cover a range its own name does not name');

    fs.writeFileSync(path, fs.readFileSync(path, 'utf8').slice(0, 48));
    refuses(/truncated/, 'a truncated checkpoint must be refused');

    const json = JSON.stringify(original);
    fs.writeFileSync(path, sha256(json) + json.replace('"coordinator"', '"forged"'));
    refuses(/failed its digest check/, 'a checkpoint whose bytes do not match its prefix must be refused');

    // Nothing above was repaired by the leftover slots or by the retained tail:
    // the store reads again exactly when the checkpoint is itself again.
    fs.writeFileSync(path, sha256(json) + json);
    fs.chmodSync(path, 0o600);
    const after = openStore(root).snapshot();
    assert.deepEqual(after.records, expected.records);
    assert.deepEqual(after.conflicts, expected.conflicts);
    assert.deepEqual(after.history, expected.history);

    // A checkpoint directory with unsafe permissions is refused for that.
    fs.chmodSync(join(root, name), 0o755);
    assert.equal(fs.lstatSync(join(root, name)).mode & 0o7777, 0o755);
    refuses(/unsafe permissions/, 'a group/world readable checkpoint must be refused');
    fs.chmodSync(join(root, name), 0o700);

    // A missing checkpoint is a missing history, not an empty store.
    fs.rmSync(join(root, name), { recursive: true });
    refuses(/missing or non-dense change slot/, 'the tail alone must not pass as a whole store');
  }));
