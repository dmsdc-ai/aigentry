/**
 * node --test tests/task-store.test.mjs
 *
 * Isolated synthetic tests only: every case builds its own store inside a fresh
 * mkdtemp directory and removes it afterwards. No real queue, spool, project or
 * network path is touched, and no third-party dependency is used. The id cases
 * cover the supported shapes (numeric ids, dotted numbers given as JSON numbers
 * and as strings, slug ids including trailing-letter forms such as 115b, and
 * slugs up to 39 characters) as literals - an existing queue file is never read
 * or written by these tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '../modules/tasks/store.mjs';

const STORE_MODULE = new URL('../modules/tasks/store.mjs', import.meta.url).href;

/** Run a body against a private temp parent directory, then clean up. */
async function withTemp(body) {
  // realpath: macOS exposes /var and /tmp as symlinks, and the store refuses
  // roots that are not their own realpath.
  const parent = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'task-store-')));
  try {
    return await body(parent);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

const withStore = body => withTemp(parent => body(openStore(join(parent, 'store')), parent));

const change = (overrides = {}) => ({
  changeId: 'c-1', source: 'current', id: '12', kind: 'task', base: 0, body: { title: 'a' }, ...overrides,
});

const slotDirs = root => fs.readdirSync(root).filter(name => /^change-\d+$/.test(name)).sort();

test('creates records, returns durable receipts and preserves the original numbers per source', () =>
  withStore(store => {
    const created = store.apply(change({ changeId: 'c-1', id: '12', body: { status: 'open' } }));
    assert.equal(created.status, 'applied');
    assert.equal(created.revision, 1);
    assert.equal(created.slot, 1);
    assert.equal(created.durable, true);
    assert.equal(created.duplicate, false);

    // Same number in the other source is a different record; nothing is renumbered.
    const legacy = store.apply(change({ changeId: 'c-2', id: '12', source: 'legacy', body: { status: 'done' } }));
    assert.equal(legacy.revision, 1);
    const dotted = store.apply(change({ changeId: 'c-3', id: '#12.4', body: { status: 'open' } }));
    assert.equal(dotted.id, '12.4');

    const state = store.snapshot();
    assert.equal(state.slots, 3);
    assert.deepEqual(state.records.map(r => [r.source, r.kind, r.id, r.revision]), [
      ['current', 'task', '12', 1],
      ['current', 'task', '12.4', 1],
      ['legacy', 'task', '12', 1],
    ]);
    assert.deepEqual(state.records.find(r => r.source === 'legacy').body, { status: 'done' });
    assert.equal(state.conflicts.length, 0);
    assert.deepEqual(state.history.map(h => h.slot), [1, 2, 3]);
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'snapshot must be plain JSON');
  }));

test('a receipt implies the change is already on disk and digest-checked', () =>
  withStore((store, parent) => {
    const receipt = store.apply(change());
    const bytes = fs.readFileSync(join(parent, 'store', 'change-1', 'entry'), 'utf8');
    const entry = JSON.parse(bytes.slice(64));
    assert.equal(entry.changeId, receipt.changeId);
    assert.equal(entry.digest, receipt.digest);
    assert.equal((fs.lstatSync(join(parent, 'store', 'change-1', 'entry')).mode & 0o7777), 0o600);
    assert.equal((fs.lstatSync(join(parent, 'store', 'change-1')).mode & 0o7777), 0o700);
    assert.equal(fs.readdirSync(join(parent, 'store')).filter(n => n.startsWith('.stage-')).length, 0);
  }));

test('a duplicate changeId returns the existing receipt on reconnect and after restart', () =>
  withStore((store, parent) => {
    const first = store.apply(change());
    const reconnect = openStore(join(parent, 'store')).apply(change());
    const restart = openStore(join(parent, 'store')).apply(change());
    for (const repeat of [store.apply(change()), reconnect, restart]) {
      assert.equal(repeat.duplicate, true);
      assert.equal(repeat.slot, first.slot);
      assert.equal(repeat.revision, first.revision);
      assert.equal(repeat.digest, first.digest);
    }
    assert.equal(store.snapshot().slots, 1, 'a duplicate must not append a slot');
  }));

test('a changed replay of a known changeId is rejected', () =>
  withStore(store => {
    store.apply(change());
    for (const mutation of [{ body: { title: 'b' } }, { id: '13' }, { source: 'legacy' }, { kind: 'note' }]) {
      assert.throws(() => store.apply(change(mutation)), /does not match the committed change/);
    }
    assert.equal(store.snapshot().slots, 1);
  }));

test('a stale base reports a conflict and retains both the record and the attempt', () =>
  withStore(store => {
    store.apply(change({ changeId: 'c-1', body: { title: 'a' } }));
    store.apply(change({ changeId: 'c-2', base: 1, body: { title: 'b' } }));

    const stale = store.apply(change({ changeId: 'c-3', base: 1, body: { title: 'stale' } }));
    assert.equal(stale.status, 'conflict');
    assert.equal(stale.revision, null);
    assert.equal(stale.head, 2, 'the conflict must report the real head');
    assert.equal(stale.durable, true);

    const state = store.snapshot();
    const record = state.records.find(r => r.id === '12');
    assert.equal(record.revision, 2);
    assert.deepEqual(record.body, { title: 'b' }, 'the committed record must survive');
    assert.equal(state.conflicts.length, 1);
    assert.deepEqual(state.conflicts[0].body, { title: 'stale' }, 'the rejected attempt must survive');
    assert.equal(state.conflicts[0].slot, 3);

    // The conflict is itself immutable and idempotent: replaying it resolves to
    // the slot already committed at slot 3 and appends nothing.
    const replay = store.apply(change({ changeId: 'c-3', base: 1, body: { title: 'stale' } }));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.status, 'conflict');
    assert.equal(replay.slot, 3);
    assert.equal(store.snapshot().slots, 3, 'a duplicate conflict must not append a slot');

    // Creation against an existing record is a conflict too, never an overwrite,
    // and that next real change is what moves the store to a fourth slot.
    const recreate = store.apply(change({ changeId: 'c-4', base: 0, body: { title: 'again' } }));
    assert.equal(recreate.status, 'conflict');
    assert.equal(recreate.slot, 4);
    assert.equal(store.snapshot().slots, 4, 'the writer may continue after a conflict');
    assert.equal(store.snapshot().records.find(r => r.id === '12').revision, 2);
  }));

test('a duplicate is only reported from an already durable slot', () =>
  withStore((store, parent) => {
    const root = join(parent, 'store');
    const created = store.apply(change({ changeId: 'd-1', id: '115b' }));
    assert.deepEqual(slotDirs(root), ['change-1']);

    const replay = store.apply(change({ changeId: 'd-1', id: '115b' }));
    assert.equal(replay.duplicate, true);
    assert.equal(replay.durable, true);
    assert.equal(replay.slot, created.slot);
    assert.deepEqual(slotDirs(root), ['change-1'], 'a duplicate must not append a slot');

    // The slot the duplicate points at is really on disk and carries the same change.
    const entry = JSON.parse(fs.readFileSync(join(root, 'change-' + replay.slot, 'entry'), 'utf8').slice(64));
    assert.equal(entry.changeId, 'd-1');
    assert.equal(entry.digest, replay.digest);
    assert.equal(entry.status, 'applied');

    // The same holds for a conflict: it occupies its own durable slot, and the
    // replay of that conflict reports that slot without creating another one.
    const conflict = store.apply(change({ changeId: 'd-2', id: '115b', base: 7 }));
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.slot, 2);
    const conflictReplay = store.apply(change({ changeId: 'd-2', id: '115b', base: 7 }));
    assert.equal(conflictReplay.duplicate, true);
    assert.equal(conflictReplay.slot, 2);
    assert.deepEqual(slotDirs(root), ['change-1', 'change-2']);
    assert.equal(store.snapshot().slots, slotDirs(root).length);
    assert.equal(fs.readdirSync(root).filter(n => n.startsWith('.stage-')).length, 0);
  }));

test('accepts numeric, dotted and slug id shapes', () =>
  withStore(store => {
    const cases = [
      // Plain queue numbers, as a JSON number, as a string and with the # prefix.
      [1368, '1368'], ['646', '646'], ['#115', '115'], [0, '0'],
      // Dotted follow-up numbers, given as JSON numbers.
      [642.2, '642.2'], [690.1, '690.1'], [697.1, '697.1'],
      // The same shape, given as strings.
      ['650.1', '650.1'], ['643.2', '643.2'], ['12.4.5', '12.4.5'],
      // Non-numeric slug ids, including the trailing-letter and digit-segment forms.
      ['115b', '115b'], ['215b', '215b'], ['329b', '329b'], ['646-x1', '646-x1'],
      ['ab-c5', 'ab-c5'], ['ab-c6', 'ab-c6'], ['de-01', 'de-01'],
      ['abc-00', 'abc-00'], ['abc-05', 'abc-05'], ['abc-05-def', 'abc-05-def'],
      ['an-old-sample', 'an-old-sample'], ['sample-slug-id', 'sample-slug-id'],
      ['on-simple-words-only', 'on-simple-words-only'],
      ['words-in-lowercasetext-parts', 'words-in-lowercasetext-parts'],
      ['multiple-segment-sample-for-tests', 'multiple-segment-sample-for-tests'],
      ['an-extended-multiple-letter-example', 'an-extended-multiple-letter-example'],
      // Two long slugs: 37 and 39 characters.
      ['a1-multiple-segment-extended-examples', 'a1-multiple-segment-extended-examples'],
      ['words5-segmented-multiple-lowercasetext', 'words5-segmented-multiple-lowercasetext'],
    ];
    assert.equal(cases.at(-1)[0].length, 39, 'the long-id case must stay a long id');

    cases.forEach(([id, expected], index) => {
      const receipt = store.apply(change({ changeId: 'a-' + index, id, body: { n: index } }));
      assert.equal(receipt.id, expected, 'id ' + JSON.stringify(id) + ' must normalize to ' + expected);
      assert.equal(receipt.status, 'applied');
      assert.equal(receipt.revision, 1);
      assert.equal(receipt.durable, true);
    });

    // Legacy keeps its own namespace for the very same identifiers.
    for (const [index, id] of ['115b', '1368', '642.2'].entries()) {
      const receipt = store.apply(change({ changeId: 'l-' + index, id, source: 'legacy', body: { n: index } }));
      assert.equal(receipt.status, 'applied');
      assert.equal(receipt.revision, 1);
    }

    const state = store.snapshot();
    assert.equal(state.slots, cases.length + 3);
    assert.equal(state.records.length, cases.length + 3);
    assert.equal(state.conflicts.length, 0);
    // Queue numbers sort ahead of slug ids, numerically and segment by segment;
    // slug ids follow in code-unit order, so the order is total and stable.
    const current = state.records.filter(r => r.source === 'current').map(r => r.id);
    assert.deepEqual(current.slice(0, 10),
      ['0', '12.4.5', '115', '642.2', '643.2', '646', '650.1', '690.1', '697.1', '1368']);
    assert.deepEqual(current.slice(10), [...current.slice(10)].sort());
    assert.deepEqual(current.filter(id => id.startsWith('64')),
      ['642.2', '643.2', '646', '646-x1'], 'numeric and slug ids coexist without colliding');
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'snapshot must be plain JSON');
  }));

test('source, kind and id are one key after # and number normalization', () =>
  withStore(store => {
    const first = store.apply(change({ changeId: 'u-1', id: 642.2, body: { v: 1 } }));
    assert.equal(first.id, '642.2');

    // '#642.2' is the same record, so a second creation is a conflict, not a new slot.
    const alias = store.apply(change({ changeId: 'u-2', id: '#642.2', base: 0, body: { v: 2 } }));
    assert.equal(alias.status, 'conflict');
    assert.equal(alias.head, 1, 'the alias must see the head of the normalized record');
    const next = store.apply(change({ changeId: 'u-3', id: '642.2', base: 1, body: { v: 3 } }));
    assert.equal(next.status, 'applied');
    assert.equal(next.revision, 2);

    // A different source or kind is a different key for the identical id.
    assert.equal(store.apply(change({ changeId: 'u-4', id: '#642.2', source: 'legacy' })).status, 'applied');
    assert.equal(store.apply(change({ changeId: 'u-5', id: 642.2, kind: 'note' })).status, 'applied');
    assert.equal(store.apply(change({ changeId: 'u-6', id: '115b' })).status, 'applied');
    assert.equal(store.apply(change({ changeId: 'u-7', id: '115b', source: 'legacy' })).status, 'applied');

    const state = store.snapshot();
    const keys = state.records.map(r => [r.source, r.kind, r.id].join('|'));
    assert.equal(new Set(keys).size, keys.length, 'source+kind+id must be unique after normalization');
    assert.deepEqual(keys, [
      'current|task|642.2', 'current|task|115b', 'current|note|642.2',
      'legacy|task|642.2', 'legacy|task|115b',
    ]);
    assert.equal(state.records.find(r => r.source === 'current' && r.kind === 'task' && r.id === '642.2').revision, 2);
    assert.equal(state.conflicts.length, 1);
  }));

test('rejects whitespace, path, malformed, unsafe and alias-corrupting ids', () =>
  withStore(store => {
    const rejected = [
      // whitespace
      ' 12', '12 ', ' 115b', '115b ', 'ah m5', '115b\n', '115b\t', '\u00a0115b', '12\u200b',
      // path and traversal
      '.', '..', '../515b', 'a/b', '/12', 'queue/115b', '115b/', '..\\515b', 'c:\\12',
      // malformed numbers
      '007', '0.07', '12.', '.12', '12..3', '1.2.3.4.5', '+12', '-12',
      '12345678901234567', 'Infinity',
      // malformed slugs ('1e3' and '0x10' are NOT here: they are the same shape
      // as the real '115b' and are accepted as ordinary slug ids)
      '', '-ah', 'ah-', 'ah--m5', 'ah_m5', 'ah.m5', 'a'.repeat(65),
      // unsafe bytes and lookalikes
      '115b\u0000', 'ah\u2014m5', '\u0661\u0662\u0663', 'ah-m5\u202e',
      // alias corruption: case folding and a # on a slug would merge two records
      'AH-M5', '115B', 'Syc-05', '#115b', '#ah-m5', '#', '##12',
      // wrong types
      true, null, {}, ['12'], -1, -0, Number.NaN, Number.POSITIVE_INFINITY,
      1e21, 1e16, 0.1 + 0.2, 1.5e-7,
    ];
    for (const id of rejected) {
      assert.throws(() => store.apply(change({ changeId: 'r-1', id })),
        /id must be a queue number/, 'id ' + JSON.stringify(String(id)) + ' must be refused');
    }
    assert.equal(store.snapshot().slots, 0, 'a refused id must not reach the disk');

    // A refused id is refused, never silently folded onto the record it imitates.
    store.apply(change({ changeId: 'ok-1', id: 'ah-m5' }));
    assert.throws(() => store.apply(change({ changeId: 'ok-2', id: 'AH-M5', base: 1 })), /id must be a queue number/);
    assert.deepEqual(store.snapshot().records.map(r => r.id), ['ah-m5']);
    assert.equal(store.snapshot().slots, 1);
  }));

test('tasks and notes are separate append-only streams with a full history', () =>
  withStore(store => {
    store.apply(change({ changeId: 'n-1', kind: 'note', id: '12', body: { text: 'one' } }));
    store.apply(change({ changeId: 'n-2', kind: 'note', id: '12', base: 1, body: { text: 'two' } }));
    store.apply(change({ changeId: 't-1', kind: 'task', id: '12', body: { title: 'a' } }));

    const state = store.snapshot();
    assert.deepEqual(state.records.map(r => [r.kind, r.revision]), [['task', 1], ['note', 2]]);
    assert.deepEqual(state.records.find(r => r.kind === 'note').body, { text: 'two' });
    assert.deepEqual(state.history.map(h => [h.slot, h.kind, h.base, h.revision]), [
      [1, 'note', 0, 1], [2, 'note', 1, 2], [3, 'task', 0, 1],
    ]);
  }));

test('rejects malformed changes before writing anything', () =>
  withStore(store => {
    const cases = [
      [{ changeId: '' }, /Invalid changeId/],
      [{ changeId: 'bad id' }, /Invalid changeId/],
      [{ source: 'queue' }, /source must be current or legacy/],
      [{ kind: 'epic' }, /kind must be one of task, note, decision-link$/],
      [{ id: '007' }, /id must be a queue number/],
      [{ id: -1 }, /id must be a queue number/],
      [{ base: -1 }, /base must be a natural number/],
      [{ base: 1.5 }, /base must be a natural number/],
      [{ body: [1, 2] }, /body must be a plain JSON object/],
      [{ body: 'text' }, /plain JSON/],
      [{ body: { at: new Date() } }, /plain JSON data/],
      [{ body: { nan: Number.NaN } }, /numbers must be finite/],
      [{ body: { missing: undefined } }, /must not contain undefined/],
      [{ extra: 1 }, /unknown field/],
    ];
    for (const [mutation, pattern] of cases) assert.throws(() => store.apply(change(mutation)), pattern);
    assert.equal(store.snapshot().slots, 0);
    assert.throws(() => store.apply(null), /plain object/);
  }));

test('fails closed on a corrupted slot, a missing slot, bad permissions and a symlinked root', async () => {
  await withStore((store, parent) => {
    const root = join(parent, 'store');
    store.apply(change({ changeId: 'c-1' }));
    const entry = join(root, 'change-1', 'entry');
    const bytes = fs.readFileSync(entry, 'utf8');
    fs.writeFileSync(entry, bytes.slice(0, 64) + bytes.slice(64).replace('"a"', '"z"'));
    assert.throws(() => openStore(root).snapshot(), /digest check/);
    assert.throws(() => openStore(root).apply(change({ changeId: 'c-2' })), /digest check/);
    fs.writeFileSync(entry, bytes.slice(0, 32));
    assert.throws(() => openStore(root).snapshot(), /truncated/);
  });

  await withStore((store, parent) => {
    const root = join(parent, 'store');
    for (const id of ['1', '2', '3']) store.apply(change({ changeId: 'c-' + id, id }));
    fs.rmSync(join(root, 'change-2'), { recursive: true });
    assert.throws(() => openStore(root).snapshot(), /missing or non-dense/);
  });

  await withTemp(parent => {
    const loose = join(parent, 'loose');
    fs.mkdirSync(loose);
    // mkdir's mode argument is masked by the caller's umask (077 leaves 0700,
    // 022 leaves 0755), so the bad permissions this case is about are set by an
    // explicit chmod, which no umask masks, and then asserted on disk.
    fs.chmodSync(loose, 0o755);
    assert.equal(fs.lstatSync(loose).mode & 0o7777, 0o755, 'the fixture must really be group/world readable');
    assert.throws(() => openStore(loose), /unsafe permissions/);

    const real = join(parent, 'real');
    const link = join(parent, 'link');
    fs.mkdirSync(real);
    fs.chmodSync(real, 0o700);
    assert.equal(fs.lstatSync(real).mode & 0o7777, 0o700, 'the link target must really be owner-only');
    fs.symlinkSync(real, link);
    // A symlink is refused for what it is, not for its mode bits: lstat reports
    // 0777 masked by the caller's umask for the link itself (0700 under umask
    // 077, 0755 under 022) and there is no portable lchmod to pin that down, so
    // the only deterministic reason is that the root is not a private regular
    // entry. The target behind it is a perfectly valid 0700 store directory.
    assert.throws(() => openStore(link), /not a private regular entry/);

    // ... and a root reached through a symlinked parent is refused by realpath
    // BEFORE mkdir, so the rejected root is never created behind the link.
    assert.throws(() => openStore(join(link, 'nested')), /must not be reached through a symlink/);
    assert.deepEqual(fs.readdirSync(real), [], 'a rejected root must not be created through the link');
    assert.equal(fs.existsSync(join(real, 'nested')), false, 'nothing may be written through a symlinked parent');

    const store = openStore(real);
    store.apply(change());
    fs.chmodSync(join(real, 'change-1', 'entry'), 0o644);
    assert.throws(() => openStore(real).snapshot(), /unsafe permissions/);
  });
});

test('concurrent writers each land a dense durable slot and share changeId identity', async () => {
  await withTemp(async parent => {
    const root = join(parent, 'store');
    openStore(root);
    const child = env => new Promise((resolve, reject) => {
      const code = [
        'const { openStore } = await import(process.env.STORE_MODULE);',
        'const store = openStore(process.env.STORE_DIR);',
        'const receipt = store.apply({',
        '  changeId: process.env.CHANGE_ID, source: "current", id: process.env.RECORD_ID,',
        '  kind: "task", base: 0, body: { n: process.env.RECORD_ID },',
        '});',
        'process.stdout.write(JSON.stringify(receipt));',
      ].join('\n');
      const proc = spawn(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, STORE_MODULE, STORE_DIR: root, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', chunk => { out += chunk; });
      proc.stderr.on('data', chunk => { err += chunk; });
      proc.on('error', reject);
      proc.on('close', status => status === 0
        ? resolve(JSON.parse(out))
        : reject(new Error('writer exited ' + status + ': ' + err)));
    });

    // Four distinct records, numeric and slug, plus one change submitted twice at once.
    const receipts = await Promise.all([
      child({ CHANGE_ID: 'p-1', RECORD_ID: '1' }),
      child({ CHANGE_ID: 'p-2', RECORD_ID: '642.2' }),
      child({ CHANGE_ID: 'p-3', RECORD_ID: '115b' }),
      child({ CHANGE_ID: 'p-4', RECORD_ID: 'syc-05-poc' }),
      child({ CHANGE_ID: 'p-5', RECORD_ID: '646-x1' }),
      child({ CHANGE_ID: 'p-5', RECORD_ID: '646-x1' }),
    ]);

    const state = openStore(root).snapshot();
    assert.equal(state.slots, 5, 'one slot per distinct changeId, none lost or doubled');
    assert.deepEqual(state.records.map(r => r.id), ['1', '642.2', '115b', '646-x1', 'syc-05-poc']);
    assert.deepEqual(state.history.map(h => h.slot), [1, 2, 3, 4, 5]);
    assert.equal(new Set(state.history.map(h => h.changeId)).size, 5);
    assert.deepEqual(state.history.map(h => h.status), Array(5).fill('applied'));
    for (const receipt of receipts) {
      assert.equal(receipt.durable, true);
      assert.equal(receipt.status, 'applied');
      assert.equal(receipt.revision, 1);
    }
    const twins = receipts.filter(r => r.changeId === 'p-5');
    assert.equal(twins[0].slot, twins[1].slot, 'the same changeId resolves to one slot');
    assert.equal(twins[0].digest, twins[1].digest);
    assert.equal(fs.readdirSync(root).filter(n => n.startsWith('.stage-')).length, 0);
  });
});

// Whole numbers beyond the exact range. An earlier version of the store accepted
// them, so a folder may still hold some. The frozen copy of that version writes
// the folders of these cases; it needs Node built-ins only.
const EARLIER_STORE = new URL('../runtime/compat/fixtures/work/modules/tasks/store.mjs', import.meta.url);
const EARLIER_SHA256 = '2258f71321f49a1772d3fb8f9ef4f2dd2f032755cd70257311fb8fb89c17b79e';
const LARGE = 2 ** 53;
const NOT_EXACT = /integers must be exactly representable/;

// Canonical body texts. What is read back is compared with these, not with a parsed number.
const PAD = 'x'.repeat(256);
const FIRST = `{"list":[1,{"deep":-9007199254740992}],"size":9007199254740992,"text":"${PAD}"}`;
const CLASH = '{"list":[[9007199254740992]],"size":0,"text":"rejected"}';
const LATER = `{"list":[1,{"deep":-9007199254740992},9007199254740992],"size":1e+300,"text":"${PAD}"}`;
const PLAIN = '{"title":"a"}';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const stored = (root, name) => fs.readFileSync(join(root, name, 'entry'), 'utf8');
const files = root => fs.readdirSync(root).sort().map(name => [name, stored(root, name)]);
const write = (store, changeId, base, text, id = '12') =>
  store.apply(change({ changeId, id, base, body: JSON.parse(text) })).status;

/** The earlier store writes a folder and is done; only then does the current one get it. */
const withEarlier = (fill, body) => withTemp(async parent => {
  assert.equal(sha256(fs.readFileSync(EARLIER_STORE)), EARLIER_SHA256, 'the writer must be the frozen earlier store');
  const earlier = (await import(EARLIER_STORE.href)).openStore(join(parent, 'earlier'));
  fill(earlier);
  const expected = earlier.snapshot();
  const root = join(parent, 'store');
  fs.renameSync(earlier.dir, root);
  await body(root, expected);
});

/** Record 12 holds such numbers as first revision, conflict copy and later delta; record 13 holds none. */
function writeLarge(store) {
  assert.deepEqual([
    write(store, 'o-1', 0, FIRST),
    write(store, 'o-2', 0, CLASH),
    write(store, 'o-3', 1, LATER),
    write(store, 'o-4', 0, PLAIN, '13'),
  ], ['applied', 'conflict', 'applied', 'applied']);
}

test('reads large integers of an earlier store in a first revision, a conflict copy and a later delta', () =>
  withEarlier(writeLarge, (root, expected) => {
    // The folder really holds the numbers, one of them only inside a delta.
    assert.ok(stored(root, 'change-1').includes('"body":' + FIRST));
    assert.ok(stored(root, 'change-2').includes('"body":' + CLASH));
    const later = JSON.parse(stored(root, 'change-3').slice(64));
    assert.equal(Object.hasOwn(later, 'body'), false);
    assert.deepEqual(later.delta,
      { from: 1, op: { obj: { list: { append: [LARGE] }, size: { set: 1e300 } } } });

    const before = files(root);
    const state = openStore(root).snapshot();
    assert.deepEqual(state, expected);
    assert.equal(JSON.stringify(state.records.find(r => r.id === '12').body), LATER);
    assert.equal(JSON.stringify(state.conflicts[0].body), CLASH);
    assert.deepEqual(state.history.map(h => h.digest), [FIRST, CLASH, LATER, PLAIN].map(sha256));
    assert.deepEqual(files(root), before, 'reading must not rewrite the folder');
  }));

test('reads large integers of an earlier store in a checkpoint and in the changes after it, and compacts them', () => {
  const LAST = LATER.replace('1e+300', '9007199254740992');
  return withEarlier(earlier => {
    writeLarge(earlier);
    assert.equal(earlier.compact().checkpoint, 3);
    assert.equal(write(earlier, 'o-5', 2, LAST), 'applied');
    assert.equal(write(earlier, 'o-6', 0, FIRST), 'conflict');
    assert.equal(write(earlier, 'o-7', 1, PLAIN, '13'), 'applied');
  }, (root, expected) => {
    assert.deepEqual(slotDirs(root), ['change-4', 'change-5', 'change-6', 'change-7']);
    const point = JSON.parse(stored(root, 'checkpoint-3').slice(64)).checkpoint;
    assert.deepEqual([...point.records, ...point.conflicts].map(row => JSON.stringify(row.body)), [LATER, CLASH]);
    assert.deepEqual(JSON.parse(stored(root, 'change-5').slice(64)).delta,
      { from: 3, op: { obj: { size: { set: LARGE } } } });

    const store = openStore(root);
    const state = store.snapshot();
    assert.deepEqual(state, expected);
    assert.equal(JSON.stringify(state.records.find(r => r.id === '12').body), LAST);
    assert.deepEqual(state.conflicts.map(c => JSON.stringify(c.body)), [CLASH, FIRST]);
    assert.deepEqual(state.history.map(h => h.digest), [FIRST, CLASH, LATER, PLAIN, LAST, FIRST, PLAIN].map(sha256));

    // A new checkpoint takes the stored values over as they are.
    assert.equal(store.compact().checkpoint, 6);
    assert.deepEqual(slotDirs(root), ['change-7']);
    const { records, conflicts, history } = openStore(root).snapshot();
    assert.deepEqual({ records, conflicts, history },
      { records: expected.records, conflicts: expected.conflicts, history: expected.history });
  });
});

test('refuses every new large integer in a folder that already holds some, and takes other changes', () =>
  withEarlier(writeLarge, (root, expected) => {
    const store = openStore(root);
    assert.deepEqual(store.snapshot(), expected);
    const before = files(root);

    const bodies = [{ size: LARGE }, { size: -LARGE }, { size: 1e300 }, { list: [1, { deep: [LARGE] }] }];
    for (const method of ['apply', 'applyEditor', 'applyManagedEditor', 'applyReplica', 'applyVerifiedReplica']) {
      for (const body of bodies) {
        assert.throws(() => store[method](change({ changeId: 'n-1', id: '14', body }), () => true), NOT_EXACT, method);
      }
    }
    // The stored text is no permit either: not as the next revision, not as a stale attempt.
    for (const base of [2, 0]) assert.throws(() => write(store, 'n-1', base, LATER), NOT_EXACT);
    assert.deepEqual(files(root), before, 'a refused change must not write anything');

    // The folder stays in use: another record, and the same record with the number as text.
    const fixed = '{"list":[],"size":"9007199254740992","text":"b"}';
    assert.equal(write(store, 'n-1', 0, PLAIN, '14'), 'applied');
    assert.equal(write(store, 'n-2', 2, fixed), 'applied');
    const state = openStore(root).snapshot();
    assert.equal(JSON.stringify(state.records.find(r => r.id === '12').body), fixed);
    assert.deepEqual(state.conflicts, expected.conflicts);
    assert.deepEqual(state.history.slice(0, 4), expected.history);
  }));

test('refuses damaged entries that hold large integers of an earlier store', async () => {
  const refuses = (root, expected, name, damage, pattern) => {
    const entry = join(root, name, 'entry');
    const intact = stored(root, name);
    assert.deepEqual(openStore(root).snapshot(), expected, 'the intact folder must be readable');
    fs.writeFileSync(entry, damage(intact));
    const damaged = files(root);
    assert.notEqual(stored(root, name), intact);
    assert.throws(() => openStore(root).snapshot(), pattern);
    assert.throws(() => openStore(root).apply(change({ changeId: 'n-1', id: '14' })), pattern);
    assert.deepEqual(files(root), damaged, 'a refused folder must stay as it is');
    fs.writeFileSync(entry, intact);
  };
  // Another large integer under a valid outer digest: only the digest of the body can tell.
  const altered = edit => bytes => {
    const value = JSON.parse(bytes.slice(64));
    edit(value);
    const json = JSON.stringify(value);
    return sha256(json) + json;
  };

  await withEarlier(writeLarge, (root, expected) => {
    const body = /slot body does not match its digest/;
    for (const [name, damage, pattern] of [
      ['change-1', bytes => bytes.replace(':9007199254740992', ':9007199254740994'), /failed its digest check/],
      ['change-1', bytes => bytes.slice(0, 32), /truncated/],
      ['change-1', altered(value => { value.body.size += 2; }), body],
      ['change-2', altered(value => { value.body.list[0][0] += 2; }), body],
      ['change-3', altered(value => { value.delta.op.obj.list.append[0] += 2; }), body],
    ]) refuses(root, expected, name, damage, pattern);
  });

  await withEarlier(earlier => {
    writeLarge(earlier);
    assert.equal(earlier.compact().checkpoint, 3);
  }, (root, expected) => {
    for (const [damage, pattern] of [
      [altered(value => { value.checkpoint.records[0].body.list[2] += 2; }), /record body does not match its digest/],
      [altered(value => { value.checkpoint.conflicts[0].body.list[0][0] += 2; }),
        /conflict copy does not match its digest/],
    ]) refuses(root, expected, 'checkpoint-3', damage, pattern);
  });
});

test('keeps the largest exact integers across both store versions and refuses the next one', () => {
  const edge = { high: Number.MAX_SAFE_INTEGER, low: Number.MIN_SAFE_INTEGER, part: 0.5 };
  return withEarlier(earlier => { earlier.apply(change({ body: edge })); }, (root, expected) => {
    const store = openStore(root);
    assert.deepEqual(store.snapshot(), expected);
    assert.equal(store.apply(change({ body: edge })).duplicate, true);
    const next = { ...edge, part: 1.5 };
    assert.equal(store.apply(change({ changeId: 'c-2', base: 1, body: next })).status, 'applied');

    const before = files(root);
    for (const body of [{ ...next, high: LARGE }, { ...next, low: -LARGE }]) {
      assert.throws(() => store.apply(change({ changeId: 'c-3', base: 2, body })), NOT_EXACT);
    }
    assert.deepEqual(files(root), before);
    assert.deepEqual(openStore(root).snapshot().records[0].body, next);
  });
});

// Digits that no parsed number can hold: JSON.parse rounds ...993 to ...992.
const nudged = text => text.replaceAll('9007199254740992', '9007199254740993');

test('refuses a stored large integer whose digits changed, although it still parses to the same number', async () => {
  // Both digests fit after this change. Only the text of the file differs.
  const swap = (root, name, part) => {
    const entry = join(root, name, 'entry');
    const intact = stored(root, name);
    const json = intact.slice(64);
    assert.equal(json.split(part).length, 2, 'the place to change must be the only one');
    const text = json.replace(part, () => nudged(part));
    assert.notEqual(text, json);
    assert.deepEqual(JSON.parse(text), JSON.parse(json));
    fs.writeFileSync(entry, sha256(text) + text);
    return () => fs.writeFileSync(entry, intact);
  };
  const refuses = (fill, places) => withEarlier(earlier => {
    fill(earlier);
    const before = earlier.snapshot();
    for (const [name, part] of places) {
      const restore = swap(earlier.dir, name, part);
      assert.deepEqual(earlier.snapshot(), before, 'the earlier store must not notice the change');
      restore();
    }
  }, (root, expected) => {
    const store = openStore(root);
    for (const [name, part] of places) {
      assert.deepEqual(store.snapshot(), expected, 'the intact folder must be readable');
      const restore = swap(root, name, part);
      const damaged = files(root);
      for (const use of [
        () => store.snapshot(),
        () => store.apply(change({ changeId: 'n-1', id: '14' })),
        () => store.compact(),
        () => store.recover(),
      ]) assert.throws(use, NOT_EXACT, `${name} ${part}`);
      assert.deepEqual(files(root), damaged, 'a refused folder must stay as it is');
      restore();
    }
  });

  await refuses(writeLarge, [
    ['change-1', '"size":9007199254740992'],
    ['change-1', '"deep":-9007199254740992'],
    ['change-2', '[[9007199254740992]]'],
    ['change-3', '"append":[9007199254740992]'],
  ]);
  await refuses(earlier => { writeLarge(earlier); earlier.compact(); }, [
    ['checkpoint-3', '},9007199254740992]'],
    ['checkpoint-3', '[[9007199254740992]]'],
  ]);
});

test('refuses to repeat a stored change with a large integer, keeps it, and still answers a safe repeat', () =>
  withEarlier(earlier => {
    writeLarge(earlier);
    // The earlier store confirms a number it does not hold: ...993 is sent, ...992 is stored.
    const wrong = earlier.apply(change({ changeId: 'o-1', body: JSON.parse(nudged(FIRST)) }));
    assert.deepEqual([wrong.duplicate, wrong.slot, wrong.digest], [true, 1, sha256(FIRST)]);
  }, (root, expected) => {
    const store = openStore(root);
    const repeat = () => {
      const before = files(root);
      const state = store.snapshot();
      for (const [changeId, base, text] of [['o-1', 0, FIRST], ['o-2', 0, CLASH], ['o-3', 1, LATER]]) {
        for (const sent of [text, nudged(text)]) {
          assert.throws(() => write(store, changeId, base, sent), NOT_EXACT, changeId);
        }
      }
      // With the numbers as text it is another body, not a repeat.
      const asText = FIRST.replace(/-?9007199254740992/g, '"$&"');
      assert.throws(() => write(store, 'o-1', 0, asText), /does not match the committed change/);
      const safe = store.apply(change({ changeId: 'o-4', id: '13', body: JSON.parse(PLAIN) }));
      assert.deepEqual([safe.status, safe.duplicate, safe.slot, safe.digest], ['applied', true, 4, sha256(PLAIN)]);

      assert.deepEqual(files(root), before, 'a repeat must not write anything');
      assert.deepEqual(store.snapshot(), state);
      // The sender can still find each change by its id and digest.
      assert.deepEqual(state.history.slice(0, 4), expected.history);
      assert.deepEqual(state.history.slice(0, 4).map(h => [h.changeId, h.digest]),
        [['o-1', FIRST], ['o-2', CLASH], ['o-3', LATER], ['o-4', PLAIN]].map(([id, text]) => [id, sha256(text)]));
      assert.deepEqual(state.conflicts, expected.conflicts);
    };
    assert.deepEqual(store.snapshot(), expected);
    repeat();

    // The answers are the same when a checkpoint holds all four changes.
    assert.equal(write(store, 'n-1', 0, PLAIN, '14'), 'applied');
    assert.equal(store.compact().checkpoint, 4);
    repeat();
  }));
