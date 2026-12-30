/**
 * node --test tests/delta.test.mjs
 *
 * Isolated synthetic tests for the on-disk delta encoding only: every case
 * builds its own store inside a fresh mkdtemp directory and removes it
 * afterwards. No real queue, spool, project, device or network path is touched,
 * no third-party dependency is used, and nothing here reads or writes an
 * existing store. The document shape is a literal coordinator-style body, which
 * makes a store of full copies grow quadratically (one immutable slot repeating
 * the whole document on every mutation). It is scaled down so the suite stays a
 * fast offline check.
 *
 * What is asserted: bytes grow subquadratically for a growing document, every
 * version still round-trips byte-exactly on reopen against an independently
 * recomputed digest, full-body slots written by an older build still replay and
 * can be extended, and a corrupted, mis-targeted or prototype-injecting delta
 * fails closed instead of degrading.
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
  const parent = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'task-store-delta-')));
  try {
    return await body(parent);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

/**
 * Version n of a coordinator document: a growing immutable slot list plus a few
 * fields that change on every mutation. Version n+1 extends version n's list,
 * which is exactly the shape the append-only store used to repeat in full.
 */
const doc = n => ({
  kind: 'coordinator',
  revision: n,
  updatedAt: '2026-12-15T00:00:' + String(n % 60).padStart(2, '0') + 'Z',
  owner: { session: 'delta-session', role: 'coordinator', turn: n },
  slots: Array.from({ length: n }, (_, index) => ({
    n: index + 1,
    note: 'slot ' + (index + 1) + ' of the coordinator document',
  })),
});

const edit = (n, body = doc(n)) => ({
  changeId: 'c-' + n, source: 'current', kind: 'task', id: '1368', base: n - 1, body,
});

/** Apply versions 1..n of the coordinator document, asserting each landed. */
function grow(store, versions) {
  for (let n = 1; n <= versions; n++) {
    const receipt = store.apply(edit(n));
    assert.equal(receipt.status, 'applied', 'version ' + n + ' must be applied');
    assert.equal(receipt.revision, n);
    assert.equal(receipt.durable, true);
  }
}

const rawSlot = (root, slot) =>
  JSON.parse(fs.readFileSync(join(root, 'change-' + slot, 'entry'), 'utf8').slice(64));

test('a growing coordinator document costs subquadratic bytes', () =>
  withTemp(parent => {
    const versions = 160;
    const root = join(parent, 'store');
    const store = openStore(root);
    grow(store, versions);

    const state = store.snapshot();
    assert.equal(state.slots, versions);
    assert.equal(state.records.length, 1);
    assert.equal(state.records[0].revision, versions);

    // What the old encoding would have cost: every slot repeating the whole
    // document, i.e. a sum that is quadratic in the number of edits.
    const repeated = Array.from({ length: versions }, (_, index) =>
      JSON.stringify(sorted(doc(index + 1))).length).reduce((a, b) => a + b, 0);
    assert.ok(state.bytes * 5 < repeated,
      'delta bytes ' + state.bytes + ' must be far below the repeated-document bytes ' + repeated);
    assert.ok(state.bytes < versions * 1024,
      'per-edit cost ' + Math.round(state.bytes / versions) + ' B must stay bounded, not grow with the document');

    // A delta is used for the successive versions, never for the first one, and
    // a delta slot does not repeat the body it supersedes.
    assert.equal(rawSlot(root, 1).delta, undefined, 'the first version must be a full body');
    assert.ok(rawSlot(root, 1).body, 'the first version must carry its body');
    for (const slot of [2, 60, versions]) {
      const raw = rawSlot(root, slot);
      assert.ok(raw.delta, 'slot ' + slot + ' must be delta encoded');
      assert.equal(raw.body, undefined, 'a delta slot must not repeat the document');
      assert.equal(raw.delta.from, slot - 1, 'a delta must name the slot it supersedes');
      assert.equal(raw.digest, bodyDigest(doc(slot)), 'the recorded digest is of the body, not of the delta');
    }
  }));

test('per-edit cost does not grow with the document, so growth is not quadratic', () =>
  withTemp(parent => {
    const bytesFor = versions => {
      const store = openStore(join(parent, 'store-' + versions));
      grow(store, versions);
      return store.snapshot().bytes;
    };
    const small = bytesFor(50);
    const large = bytesFor(100);
    assert.ok(large > small, 'an append-only history must still grow with its edits');
    assert.ok(large < small * 2.5,
      'doubling the edits took ' + small + ' -> ' + large + ' bytes; quadratic growth would be about 4x');
  }));

test('every version round-trips losslessly on reopen, with conflicts and history intact', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    const store = openStore(root);
    const versions = 40;
    grow(store, versions);

    // A version that also removes a field, so the delta carries a drop as well.
    const handover = doc(versions + 1);
    delete handover.owner;
    handover.note = 'owner handed over';
    assert.equal(store.apply(edit(versions + 1, handover)).revision, versions + 1);

    // An unrelated record and a stale-base attempt, interleaved with the deltas.
    assert.equal(store.apply({
      changeId: 'other', source: 'legacy', kind: 'note', id: '115b', base: 0, body: { text: 'x' },
    }).status, 'applied');
    const conflict = store.apply({
      changeId: 'stale', source: 'current', kind: 'task', id: '1368', base: 7, body: { title: 'stale' },
    });
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.head, versions + 1);

    // A fresh handle re-reads the committed slots and reconstructs them.
    const state = openStore(root).snapshot();
    const record = state.records.find(r => r.source === 'current' && r.id === '1368');
    assert.equal(record.revision, versions + 1);
    assert.deepEqual(record.body, sorted(handover), 'the reconstructed body must equal the applied body');
    assert.equal(record.digest, bodyDigest(handover));
    assert.deepEqual(state.records.find(r => r.source === 'legacy').body, { text: 'x' });

    assert.equal(state.slots, versions + 3);
    assert.deepEqual(state.history.map(h => h.slot),
      Array.from({ length: versions + 3 }, (_, index) => index + 1));
    assert.deepEqual(state.history.slice(0, versions + 1).map(h => h.status),
      Array(versions + 1).fill('applied'));
    assert.deepEqual(state.history.map(h => h.digest).slice(0, versions),
      Array.from({ length: versions }, (_, index) => bodyDigest(doc(index + 1))),
      'the full history keeps a digest of every version, delta encoded or not');
    assert.equal(state.conflicts.length, 1);
    assert.deepEqual(state.conflicts[0].body, { title: 'stale' }, 'the rejected attempt must survive');
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'snapshot must be plain JSON');

    // On disk: the drop is encoded as a drop, and neither a first version of
    // another record nor a conflict is ever delta encoded.
    assert.deepEqual(rawSlot(root, versions + 1).delta.op.drop, ['owner']);
    assert.equal(rawSlot(root, versions + 2).delta, undefined, 'a first version stays a full body');
    assert.equal(rawSlot(root, versions + 3).delta, undefined, 'a conflict is never delta encoded');

    // A replay still resolves to the same durable slot and appends nothing.
    const replay = openStore(root).apply(edit(versions, doc(versions)));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.slot, versions);
    assert.equal(openStore(root).snapshot().slots, versions + 3);
  }));

test('slots written with a full body still replay and can be extended by a delta', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    openStore(root);
    // Two successive versions of one record, both written the old way: the whole
    // document in the body of every slot.
    for (const number of [1, 2]) {
      const entry = {
        number,
        changeId: 'old-' + number,
        source: 'current',
        kind: 'task',
        id: '1368',
        base: number - 1,
        head: number - 1,
        status: 'applied',
        revision: number,
        digest: bodyDigest(doc(number)),
        body: sorted(doc(number)),
      };
      const json = JSON.stringify(entry);
      const slot = join(root, 'change-' + number);
      fs.mkdirSync(slot);
      fs.writeFileSync(join(slot, 'entry'), sha256(json) + json);
      fs.chmodSync(join(slot, 'entry'), 0o600);
      fs.chmodSync(slot, 0o700);
    }

    const store = openStore(root);
    assert.equal(store.snapshot().slots, 2);
    assert.deepEqual(store.snapshot().records[0].body, sorted(doc(2)), 'an old full-body slot reads unchanged');

    assert.equal(store.apply(edit(3)).revision, 3);
    assert.equal(rawSlot(root, 3).delta.from, 2, 'a delta may be encoded against a full-body predecessor');
    assert.deepEqual(openStore(root).snapshot().records[0].body, sorted(doc(3)));
  }));

test('a corrupted, mis-targeted or injected delta fails closed', () =>
  withTemp(parent => {
    const root = join(parent, 'store');
    grow(openStore(root), 3);
    const path = join(root, 'change-3', 'entry');
    const original = rawSlot(root, 3);
    assert.ok(original.delta, 'slot 3 must be delta encoded for this case to mean anything');
    assert.ok(original.delta.op.obj.revision, 'the op must patch the fields this case rewrites');

    // Each rewrite keeps the outer sha256 prefix valid, so only reconstruction
    // and the recorded body digest can catch it.
    const rewrite = mutate => {
      const entry = mutate(JSON.parse(JSON.stringify(original)));
      const json = JSON.stringify(entry);
      fs.writeFileSync(path, sha256(json) + json);
      fs.chmodSync(path, 0o600);
    };
    const refuses = (pattern, message) =>
      assert.throws(() => openStore(root).snapshot(), pattern, message);

    rewrite(entry => { entry.delta.op.obj.revision = { set: 99 }; return entry; });
    refuses(/does not match its digest/, 'a silently altered field must be caught by the body digest');

    rewrite(entry => { entry.delta.op.obj.slots = { append: [{ n: 99, note: 'forged' }] }; return entry; });
    refuses(/does not match its digest/, 'a forged append must be caught by the body digest');

    rewrite(entry => { entry.delta.from = 1; return entry; });
    refuses(/does not resolve to the slot it was encoded against/, 'a delta may only name the slot it supersedes');

    rewrite(entry => { entry.delta.from = 3; return entry; });
    refuses(/does not resolve to the slot it was encoded against/, 'a delta may not name itself or a later slot');

    rewrite(entry => { entry.body = { tampered: true }; return entry; });
    refuses(/both a body and a delta/, 'a slot may not carry two encodings of its body');

    rewrite(entry => { delete entry.delta; return entry; });
    refuses(/body must be a plain JSON object/, 'a slot with no body at all must be refused');

    rewrite(entry => { entry.status = 'conflict'; entry.revision = null; return entry; });
    refuses(/applied slot may be delta encoded/, 'a conflict may not be delta encoded');

    rewrite(entry => { entry.delta = { from: 2 }; return entry; });
    refuses(/malformed delta/, 'a delta missing its op must be refused');

    rewrite(entry => { entry.delta.op = { unknown: 1 }; return entry; });
    refuses(/op is malformed/, 'an unknown op shape must be refused, not ignored');

    rewrite(entry => { entry.delta.op = { append: [1] }; return entry; });
    refuses(/appends to a non-array/, 'an append against an object must be refused');

    rewrite(entry => { entry.delta.op = { obj: { revision: { set: 3 } }, drop: ['revision'] }; return entry; });
    refuses(/op is malformed/, 'a key may not be dropped and patched at once');

    // Prototype and path injection through the op keys.
    for (const op of ['{"obj":{"__proto__":{"set":{"polluted":true}}}}',
      '{"obj":{"owner":{"obj":{"__proto__":{"set":1}}}}}',
      '{"obj":{"revision":{"set":1}},"drop":["__proto__"]}']) {
      rewrite(entry => { entry.delta.op = JSON.parse(op); return entry; });
      refuses(/op is malformed/, 'a __proto__ path must be refused: ' + op);
    }
    assert.equal({}.polluted, undefined, 'no delta may reach Object.prototype');
    assert.equal(Object.prototype.polluted, undefined, 'no delta may reach Object.prototype');

    // The store is readable again as soon as the slot is itself again, so the
    // refusals above are about the delta, not about a store left broken.
    const json = JSON.stringify(original);
    fs.writeFileSync(path, sha256(json) + json);
    fs.chmodSync(path, 0o600);
    assert.deepEqual(openStore(root).snapshot().records[0].body, sorted(doc(3)));
  }));
