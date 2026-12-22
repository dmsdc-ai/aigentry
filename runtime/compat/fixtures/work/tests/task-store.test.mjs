/**
 * node --test tests/task-store.test.mjs
 *
 * Isolated synthetic tests only: every case builds its own store inside a fresh
 * mkdtemp directory and removes it afterwards. No real queue, spool, project or
 * network path is touched, and no third-party dependency is used. The id cases
 * reproduce the shapes observed in the staged queue snapshot (numeric ids,
 * three decimal JSON numbers 642.2 / 690.1 / 697.1, 42 non-numeric slug ids
 * including 115b, and slugs up to 39 characters) as literals - the snapshot
 * file itself is never read or written by these tests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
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

test('accepts the id shapes the staged queue snapshot really contains', () =>
  withStore(store => {
    const cases = [
      // Plain queue numbers, as a JSON number, as a string and with the # prefix.
      [1368, '1368'], ['646', '646'], ['#115', '115'], [0, '0'],
      // Decimal follow-up numbers: three appear as JSON numbers in the snapshot.
      [642.2, '642.2'], [690.1, '690.1'], [697.1, '697.1'],
      // The same shape also appears quoted.
      ['650.1', '650.1'], ['643.2', '643.2'], ['12.4.5', '12.4.5'],
      // Non-numeric slug ids, including the trailing-letter and digit-segment forms.
      ['115b', '115b'], ['515b', '515b'], ['529b', '529b'], ['646-x1', '646-x1'],
      ['ah-m5', 'ah-m5'], ['ah-m6', 'ah-m6'], ['kt-01', 'kt-01'],
      ['syc-00', 'syc-00'], ['syc-05', 'syc-05'], ['syc-05-poc', 'syc-05-poc'],
      ['ah-fix-anchor', 'ah-fix-anchor'], ['garage-cert-sw', 'garage-cert-sw'],
      ['ux-public-front-door', 'ux-public-front-door'],
      ['delib-ci-crossplatform-flaky', 'delib-ci-crossplatform-flaky'],
      ['dispatch-respawn-unique-sid-guard', 'dispatch-respawn-unique-sid-guard'],
      ['wh-headless-fallback-silent-degrade', 'wh-headless-fallback-silent-degrade'],
      // The two longest slugs in the snapshot: 37 and 39 characters.
      ['s3-dispatch-surface-incident-recovery', 's3-dispatch-surface-incident-recovery'],
      ['fable5-safeguard-fallback-investigation', 'fable5-safeguard-fallback-investigation'],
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
      [{ kind: 'epic' }, /kind must be task or note/],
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
