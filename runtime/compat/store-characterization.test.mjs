/**
 * Characterization suite for the WORK task store (G01 / G09 / C02 receipt shape).
 *
 * This suite records what `modules/tasks/store.mjs` ACTUALLY does today. It is a
 * characterization harness, not an acceptance suite: nothing here asserts a new
 * contract, a release decision, or a Rust reader. Every expectation was derived
 * from observed behaviour of the staged module and then cross-checked against the
 * Korean specs G01 (기존 저장소 읽기), G09 (무결성 검사) and the C02/S4 receipt row.
 *
 * Run:
 *   AIGENTRY_WORK_FIXTURE=<dir containing modules/tasks/store.mjs> \
 *     node --test --test-reporter=tap store-characterization.test.mjs
 *
 * The WORK tree is never written to. Every store lives in a fresh directory under
 * a private temp root that is removed when the suite ends. No real store, no
 * network, no production queue is touched.
 *
 * Windows has no POSIX owner or permission bits and flushes no directory. There
 * `support/legacy-posix.mjs` models them for the captured store; its header lists
 * every stand-in. A pass over that model is marked and counted apart from the
 * `WIN-NATIVE` cases, which assert what Windows itself answers. See "Windows" in
 * README.md.
 *
 * Side artifact: the final test writes `snapshot.json` into AIGENTRY_SNAPSHOT_OUT
 * (default: the suite's private temp root, removed on exit) - a
 * minimal synthetic snapshot (dense history, delta-encoded second version,
 * conflict copy, active checkpoint) for later Rust reader cases. It contains no
 * filesystem paths.
 */
import { after, before, describe, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync as hostMkdirSync } from 'node:fs';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { join, posix, resolve, toNamespacedPath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { asOtherUser, capturedUrl, fs, getuid } from './support/legacy-posix.mjs';
import { windowsEvidence } from './support/windows-evidence.mjs';

const evidence = windowsEvidence('store', nodeTest);
const { test } = evidence; // node:test itself, except on Windows

// --- module under characterization -----------------------------------------

const WORK = process.env.AIGENTRY_WORK_FIXTURE;
assert.ok(
  WORK,
  'AIGENTRY_WORK_FIXTURE must point at the WORK tree that contains modules/tasks/store.mjs',
);
const STORE_MODULE = join(WORK, 'modules', 'tasks', 'store.mjs');
assert.ok(fs.existsSync(STORE_MODULE), 'AIGENTRY_WORK_FIXTURE has no modules/tasks/store.mjs');

const storeModule = await import(capturedUrl(STORE_MODULE));
const { openStore } = storeModule;

// --- local helpers (independent of the module under test) -------------------

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Independent re-implementation of the store's canonical ordering, for digests. */
function sortedCanonical(value) {
  if (Array.isArray(value)) return value.map(sortedCanonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortedCanonical(value[key]);
    return out;
  }
  return value;
}
const bodyDigest = body => sha256(JSON.stringify(sortedCanonical(body)));

let TMP_ROOT;
let counter = 0;

before(() => {
  // realpath: macOS $TMPDIR is reached through /var -> /private/var, and the store
  // refuses a root whose parent chain is not its own realpath.
  TMP_ROOT = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), 'store-ch-')));
});

after(() => {
  if (TMP_ROOT) fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

/** A fresh, never-before-used directory path inside the private temp root. */
const freshPath = label => join(TMP_ROOT, `${label}-${++counter}`);

/** A fresh created store. */
const freshStore = label => openStore(freshPath(label));

const change = (over = {}) => ({
  changeId: 'c-' + ++counter,
  source: 'current',
  kind: 'task',
  id: '12',
  base: 0,
  body: { status: 'todo', title: 'first' },
  ...over,
});

const slotDir = (root, number) => join(root, 'change-' + number);
const entryPath = directory => join(directory, 'entry');

/** The stored slot document exactly as it sits on disk (digest prefix stripped). */
function readStoredEntry(root, number) {
  const bytes = fs.readFileSync(entryPath(slotDir(root, number)), 'utf8');
  return { prefix: bytes.slice(0, 64), json: bytes.slice(64), value: JSON.parse(bytes.slice(64)) };
}

/** Rewrite a published entry file, re-prefixing a valid digest unless told otherwise. */
function rewriteEntry(directory, json, { reDigest = true } = {}) {
  const bytes = (reDigest ? sha256(json) : 'f'.repeat(64)) + json;
  fs.writeFileSync(entryPath(directory), bytes);
  fs.chmodSync(entryPath(directory), 0o600);
}

const messageOf = error => String(error?.message ?? error);

/**
 * How many keys and values of a JSON text hold a local path, in any spelling. They
 * are decoded first: JSON doubles every backslash, so a search in the raw text
 * never finds a Windows path. The answer is a number, so a failure prints no path.
 */
function localPathCount(text, places) {
  const plain = value => value.replace(/[\\/]+/g, '/').toLowerCase();
  const known = places.map(place => plain(resolve(place)));
  const spellings = [
    /\\/,                             // native, extended, share: the artifact has no backslash at all
    /(^|[^a-z0-9])[a-z]:\//i,        // a drive with forward slashes
    /\bfile:\//i,
    /\/(users|home)(\/|$)/i,
  ];
  const holdsPath = value => spellings.some(spelling => spelling.test(value))
    || known.some(place => plain(value).includes(place));
  let count = 0;
  JSON.parse(text, (key, value) => {
    if (holdsPath(key)) count += 1;
    if (typeof value === 'string' && holdsPath(value)) count += 1;
    return value;
  });
  return count;
}

/** Invented local paths. Each rule above has at least one that only it finds. No real place or account. */
const INVENTED_PATHS = [
  'C:\\Users\\synthetic\\Temp',
  'c:\\users\\synthe~1\\temp',
  '\\\\?\\C:\\Users\\synthetic',
  '\\\\?\\UNC\\server\\share\\synthetic',
  '\\\\server\\share\\synthetic',
  'C:/Users/synthetic/Temp',
  'D:/synthetic/temp',
  'file:///srv/synthetic%20name',
  posix.join('/', 'Users', 'synthetic'),
  posix.join('/', 'home', 'synthetic'),
];

// ===========================================================================
// 1. Interface surface (C02 / S4 "receipt" row, G01 output shape)
// ===========================================================================

describe('CH-IF interface surface', () => {
  test('CH-IF-01 module exports exactly openStore, reserveReplicaStore, attachOrdinaryStore', () => {
    assert.deepEqual(Object.keys(storeModule).sort(), [
      'attachOrdinaryStore', 'openStore', 'reserveReplicaStore',
    ]);
    assert.equal(typeof openStore, 'function');
  });

  test('CH-IF-02 handle is frozen and exposes a fixed method set', () => {
    const store = freshStore('if');
    assert.ok(Object.isFrozen(store));
    assert.deepEqual(Object.keys(store).sort(), [
      'apply', 'applyEditor', 'applyManagedEditor', 'applyReplica', 'applyVerifiedReplica',
      'compact', 'dir', 'editorIntents', 'managedIntents', 'recover', 'snapshot',
    ]);
    assert.equal(typeof store.dir, 'string');
  });

  test('CH-IF-03 snapshot of an untouched store has the G01 schemaVersion 1 shape', () => {
    const snapshot = freshStore('if').snapshot();
    assert.deepEqual(Object.keys(snapshot).sort(), [
      'bytes', 'checkpoint', 'conflicts', 'history', 'records', 'schemaVersion', 'slots', 'sources',
    ]);
    assert.deepEqual(snapshot, {
      schemaVersion: 1,
      slots: 0,
      checkpoint: null,
      bytes: 0,
      sources: ['current', 'legacy'],
      records: [],
      conflicts: [],
      history: [],
    });
  });
});

// ===========================================================================
// 2. G01 opening: original snapshot, existing-only refusal
// ===========================================================================

describe('CH-OPEN openStore modes (G01, G01-B)', () => {
  test('CH-OPEN-01 default create makes an owner-only 0700 root', () => {
    const path = freshPath('open-create');
    const store = openStore(path);
    assert.equal(store.dir, path);
    const stat = fs.lstatSync(path);
    assert.ok(stat.isDirectory());
    assert.equal(stat.mode & 0o7777, 0o700);
    evidence.modelled('CH-OPEN-01 root mode');
    assert.equal(stat.uid, getuid());
    evidence.modelled('CH-OPEN-01 root owner');
  });

  test('CH-OPEN-02 existing refuses a missing root and creates nothing', () => {
    const path = freshPath('open-missing');
    assert.throws(() => openStore(path, { openMode: 'existing' }),
      /Task store root is not an owner-only 0700 directory/);
    assert.equal(fs.existsSync(path), false);
  });

  test('CH-OPEN-03 existing reads a store created earlier, unchanged', () => {
    const path = freshPath('open-existing');
    const receipt = openStore(path).apply(change());
    const before = fs.readFileSync(entryPath(slotDir(path, 1)), 'utf8');
    const snapshot = openStore(path, { openMode: 'existing' }).snapshot();
    assert.equal(snapshot.slots, 1);
    assert.equal(snapshot.records[0].changeId, receipt.changeId);
    assert.equal(fs.readFileSync(entryPath(slotDir(path, 1)), 'utf8'), before);
  });

  test('CH-OPEN-04 exclusive refuses an existing root', () => {
    const path = freshPath('open-exclusive');
    openStore(path, { openMode: 'exclusive' });
    assert.throws(() => openStore(path, { openMode: 'exclusive' }), error => error.code === 'EEXIST');
  });

  test('CH-OPEN-05 unknown open mode and empty path are refused', () => {
    assert.throws(() => openStore(freshPath('open-bad'), { openMode: 'read' }),
      /Invalid task store open mode/);
    assert.throws(() => openStore(''), /openStore requires a directory path/);
  });

  test('CH-OPEN-06 a symlinked root is refused for what it is', () => {
    const real = freshPath('open-symlink-real');
    fs.mkdirSync(real, { mode: 0o700 });
    const link = freshPath('open-symlink');
    fs.symlinkSync(real, link);
    assert.throws(() => openStore(link, { openMode: 'existing' }),
      /Task store path is not a private regular entry/);
  });

  test('CH-OPEN-07 a loosened root mode is refused on reopen', () => {
    const path = freshPath('open-mode');
    openStore(path).apply(change());
    fs.chmodSync(path, 0o755);
    assert.throws(() => openStore(path, { openMode: 'existing' }),
      /Task store path has unsafe permissions/);
    evidence.modelled('CH-OPEN-07 loosened root refused');
    fs.chmodSync(path, 0o700);
  });

  test('CH-OPEN-08 the handle caches no state: a second handle sees later writes', () => {
    const path = freshPath('open-shared');
    const a = openStore(path);
    const b = openStore(path, { openMode: 'existing' });
    assert.equal(b.snapshot().slots, 0);
    a.apply(change());
    assert.equal(b.snapshot().slots, 1);
  });
});

// ===========================================================================
// 3. C02 receipt, change application, duplicates
// ===========================================================================

describe('CH-APPLY change, receipt and duplicate (C02)', () => {
  test('CH-APPLY-01 a creation receipt carries exactly the C02 field set', () => {
    const store = freshStore('apply');
    const input = change({ changeId: 'c-apply-1' });
    const receipt = store.apply(input);
    assert.deepEqual(Object.keys(receipt).sort(), [
      'base', 'changeId', 'digest', 'duplicate', 'durable', 'head', 'id', 'kind',
      'revision', 'slot', 'source', 'status',
    ]);
    assert.deepEqual({ ...receipt }, {
      changeId: 'c-apply-1',
      source: 'current',
      kind: 'task',
      id: '12',
      base: 0,
      status: 'applied',
      revision: 1,
      head: 0,
      slot: 1,
      digest: bodyDigest(input.body),
      durable: true,
      duplicate: false,
    });
    evidence.modelled('CH-APPLY-01 receipt says durable');
    assert.ok(Object.isFrozen(receipt));
  });

  test('CH-APPLY-02 the receipt is durable before it is returned', () => {
    const path = freshPath('apply-durable');
    const receipt = openStore(path).apply(change());
    const stored = readStoredEntry(path, 1);
    assert.equal(stored.prefix, sha256(stored.json));
    assert.equal(stored.value.digest, receipt.digest);
    evidence.modelled('CH-APPLY-02 receipt after the stored bytes');
    assert.equal(fs.lstatSync(entryPath(slotDir(path, 1))).mode & 0o7777, 0o600);
    assert.equal(fs.lstatSync(slotDir(path, 1)).mode & 0o7777, 0o700);
    evidence.modelled('CH-APPLY-02 entry and slot modes');
  });

  test('CH-APPLY-03 snapshot records and history rows have fixed shapes', () => {
    const store = freshStore('apply-snapshot');
    const input = change({ changeId: 'c-apply-3' });
    store.apply(input);
    const snapshot = store.snapshot();
    assert.equal(snapshot.slots, 1);
    assert.equal(snapshot.checkpoint, null);
    assert.ok(snapshot.bytes > 0);
    assert.deepEqual(snapshot.records, [{
      source: 'current', kind: 'task', id: '12', revision: 1,
      changeId: 'c-apply-3', slot: 1, digest: bodyDigest(input.body),
      body: { status: 'todo', title: 'first' },
    }]);
    assert.deepEqual(snapshot.history, [{
      slot: 1, changeId: 'c-apply-3', status: 'applied', source: 'current', kind: 'task',
      id: '12', base: 0, head: 0, revision: 1, digest: bodyDigest(input.body),
    }]);
  });

  test('CH-APPLY-04 an identical replay returns the stored receipt and writes nothing', () => {
    const path = freshPath('apply-duplicate');
    const store = openStore(path);
    const input = change({ changeId: 'c-dup' });
    const first = store.apply(input);
    const bytes = fs.readFileSync(entryPath(slotDir(path, 1)), 'utf8');
    const again = store.apply({ ...input });
    assert.equal(again.duplicate, true);
    assert.equal(first.duplicate, false);
    assert.deepEqual({ ...again }, { ...first, duplicate: true });
    assert.equal(store.snapshot().slots, 1);
    assert.equal(fs.readFileSync(entryPath(slotDir(path, 1)), 'utf8'), bytes);
  });

  test('CH-APPLY-05 the same changeId with different content is refused', () => {
    const store = freshStore('apply-collide');
    const input = change({ changeId: 'c-collide' });
    store.apply(input);
    assert.throws(() => store.apply({ ...input, body: { status: 'doing', title: 'first' } }),
      /Replay of changeId c-collide does not match the committed change/);
    assert.equal(store.snapshot().slots, 1);
  });

  test('CH-APPLY-06 a successive version advances revision and keeps the original slot', () => {
    const store = freshStore('apply-second');
    store.apply(change({ changeId: 'c-v1' }));
    const second = store.apply(change({ changeId: 'c-v2', base: 1, body: { status: 'doing', title: 'first' } }));
    assert.equal(second.status, 'applied');
    assert.equal(second.base, 1);
    assert.equal(second.head, 1);
    assert.equal(second.revision, 2);
    assert.equal(second.slot, 2);
    const snapshot = store.snapshot();
    assert.equal(snapshot.records.length, 1);
    assert.deepEqual(snapshot.records[0].body, { status: 'doing', title: 'first' });
    assert.equal(snapshot.records[0].revision, 2);
    assert.equal(snapshot.history.length, 2);
  });

  test('CH-APPLY-07 key identity: (source, kind, id) namespaces never merge', () => {
    const store = freshStore('apply-keys');
    store.apply(change({ changeId: 'k1', source: 'current', kind: 'task', id: '#12' }));
    store.apply(change({ changeId: 'k2', source: 'legacy', kind: 'task', id: 12 }));
    store.apply(change({ changeId: 'k3', source: 'current', kind: 'note', id: '12' }));
    store.apply(change({ changeId: 'k4', source: 'current', kind: 'task', id: 642.2 }));
    store.apply(change({ changeId: 'k5', source: 'current', kind: 'task', id: 'syc-05-poc' }));
    const records = store.snapshot().records;
    assert.equal(records.length, 5);
    // Canonical order: source (current, legacy), kind (task, note), then numeric ids
    // segment by segment before slug ids.
    assert.deepEqual(records.map(r => [r.source, r.kind, r.id]), [
      ['current', 'task', '12'],
      ['current', 'task', '642.2'],
      ['current', 'task', 'syc-05-poc'],
      ['current', 'note', '12'],
      ['legacy', 'task', '12'],
    ]);
  });

  test('CH-APPLY-08 "#642.2" and 642.2 are one record', () => {
    const store = freshStore('apply-alias');
    store.apply(change({ changeId: 'a1', id: 642.2 }));
    const second = store.apply(change({ changeId: 'a2', id: '#642.2', base: 1, body: { status: 'done' } }));
    assert.equal(second.status, 'applied');
    assert.equal(second.id, '642.2');
    assert.equal(store.snapshot().records.length, 1);
  });

  test('CH-APPLY-09 the body is stored canonically: key order does not change the digest', () => {
    const store = freshStore('apply-canonical');
    const receipt = store.apply(change({ changeId: 'canon', body: { title: 'first', status: 'todo' } }));
    assert.equal(receipt.digest, bodyDigest({ status: 'todo', title: 'first' }));
    assert.deepEqual(Object.keys(store.snapshot().records[0].body), ['status', 'title']);
  });
});

// ===========================================================================
// 4. Conflicts (G01 "충돌 보존")
// ===========================================================================

describe('CH-CONFLICT stale base is preserved, never lost', () => {
  test('CH-CONFLICT-01 a stale base produces a conflict receipt with the real head', () => {
    const store = freshStore('conflict');
    store.apply(change({ changeId: 'x1' }));
    const conflict = store.apply(change({ changeId: 'x2', base: 0, body: { status: 'done', title: 'rejected' } }));
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.revision, null);
    assert.equal(conflict.base, 0);
    assert.equal(conflict.head, 1);
    assert.equal(conflict.slot, 2);
    assert.equal(conflict.durable, true);
    evidence.modelled('CH-CONFLICT-01 receipt says durable');
  });

  test('CH-CONFLICT-02 the committed record survives and the rejected body is retained', () => {
    const store = freshStore('conflict-keep');
    store.apply(change({ changeId: 'y1' }));
    store.apply(change({ changeId: 'y2', base: 0, body: { status: 'done', title: 'rejected' } }));
    const snapshot = store.snapshot();
    assert.equal(snapshot.records.length, 1);
    assert.deepEqual(snapshot.records[0].body, { status: 'todo', title: 'first' });
    assert.equal(snapshot.records[0].revision, 1);
    assert.equal(snapshot.conflicts.length, 1);
    assert.deepEqual(Object.keys(snapshot.conflicts[0]).sort(), [
      'base', 'body', 'changeId', 'digest', 'head', 'id', 'kind', 'slot', 'source',
    ]);
    assert.deepEqual(snapshot.conflicts[0], {
      slot: 2, changeId: 'y2', source: 'current', kind: 'task', id: '12', base: 0, head: 1,
      digest: bodyDigest({ status: 'done', title: 'rejected' }),
      body: { status: 'done', title: 'rejected' },
    });
    assert.equal(snapshot.history.length, 2);
    assert.equal(snapshot.history[1].status, 'conflict');
    assert.equal(snapshot.history[1].revision, null);
  });

  test('CH-CONFLICT-03 a conflict replay is idempotent on its changeId', () => {
    const store = freshStore('conflict-dup');
    store.apply(change({ changeId: 'z1' }));
    const input = change({ changeId: 'z2', base: 0, body: { status: 'done' } });
    const first = store.apply(input);
    const again = store.apply({ ...input });
    assert.deepEqual({ ...again }, { ...first, duplicate: true });
    assert.equal(store.snapshot().slots, 2);
  });
});

// ===========================================================================
// 5. Invalid change input (fail closed, nothing written)
// ===========================================================================

describe('CH-INPUT invalid change input is refused, not repaired', () => {
  const rejected = [
    ['unknown field', { extra: 1 }, /Change has an unknown field/],
    ['missing changeId', { changeId: undefined }, /Invalid changeId/],
    ['empty changeId', { changeId: '' }, /Invalid changeId/],
    ['changeId with a space', { changeId: 'a b' }, /Invalid changeId/],
    ['unknown source', { source: 'archive' }, /source must be current or legacy/],
    ['unknown kind', { kind: 'memo' }, /kind must be task or note/],
    ['base -1', { base: -1 }, /base must be a natural number/],
    ['base 1.5', { base: 1.5 }, /base must be a natural number/],
    ['body is an array', { body: [] }, /body must be a plain JSON object/],
    // A string body passes `canonical` unchanged and is caught one check later,
    // so the reported reason is the object rule, not the JSON-data rule.
    ['body is a string', { body: 'x' }, /body must be a plain JSON object/],
    ['body is null', { body: null }, /body must be a plain JSON object/],
    ['body is a number', { body: 7 }, /body must be a plain JSON object/],
    ['body is missing', { body: undefined }, /Change body must be plain JSON data/],
    ['body with undefined', { body: { a: undefined } }, /Change body must not contain undefined/],
    ['body with Infinity', { body: { a: Infinity } }, /Change body numbers must be finite/],
    ['body with a Date', { body: { a: new Date(0) } }, /Change body must be plain JSON data/],
  ];
  for (const [label, over, expected] of rejected) {
    test(`CH-INPUT-${label}`, () => {
      const path = freshPath('input');
      const store = openStore(path);
      assert.throws(() => store.apply(change(over)), expected);
      assert.equal(store.snapshot().slots, 0);
      assert.equal(fs.readdirSync(path).length, 0);
    });
  }

  test('CH-INPUT-nonobject a non-object change is refused', () => {
    const store = freshStore('input-nonobject');
    assert.throws(() => store.apply('x'), /Change must be a plain object/);
    assert.throws(() => store.apply(null), /Change must be a plain object/);
  });
});

// ===========================================================================
// 6. Identifier rules (G01 "식별자", G09-B boundary)
// ===========================================================================

describe('CH-ID identifiers are accepted or refused, never rewritten', () => {
  const accepted = [
    ['12', '12'], ['#12', '12'], ['0', '0'], ['642.2', '642.2'], ['#642.2', '642.2'],
    ['12.4.5', '12.4.5'], ['1.2.3.4', '1.2.3.4'], ['115b', '115b'], ['syc-05-poc', 'syc-05-poc'],
    ['646-x1', '646-x1'], ['a'.repeat(64), 'a'.repeat(64)],
    // Observed: an exponent-looking string is simply a slug - it is lowercase
    // alphanumeric and contains a letter, so it is accepted verbatim. Only the
    // JSON *number* 1e21 is refused (it renders as "1e+21"). See CH-ID-exponent.
    ['12e3', '12e3'], ['1e21', '1e21'],
  ];
  for (const [input, canonicalForm] of accepted) {
    test(`CH-ID-ok ${JSON.stringify(input)}`, () => {
      const store = freshStore('id-ok');
      assert.equal(store.apply(change({ id: input })).id, canonicalForm);
    });
  }

  test('CH-ID-number numeric ids render as their shortest decimal string', () => {
    const store = freshStore('id-number');
    assert.equal(store.apply(change({ changeId: 'n1', id: 12 })).id, '12');
    assert.equal(store.apply(change({ changeId: 'n2', id: 642.2 })).id, '642.2');
    assert.equal(store.apply(change({ changeId: 'n3', id: 0 })).id, '0');
  });

  const refusedIds = [
    '', ' 12', '12 ', '012', '1.', '.1', '12..3', '#abc', '#', 'ABC', 'Syc-05',
    'a--b', '-a', 'a-', '123-', '../x', 'a/b', 'a\\b', 'a\u0000b', 'a b',
    'a'.repeat(65), '-', '1_2', 'a.b', '12.3.4.5.6', '#642.2.3.4.5',
  ];
  for (const id of refusedIds) {
    test(`CH-ID-no ${JSON.stringify(id)}`, () => {
      const store = freshStore('id-no');
      assert.throws(() => store.apply(change({ id })), /id must be a queue number/);
      assert.equal(store.snapshot().slots, 0);
    });
  }

  test('CH-ID-exponent the string "1e21" is a slug, the number 1e21 is refused', () => {
    const store = freshStore('id-exponent');
    assert.equal(store.apply(change({ changeId: 'e1', id: '1e21' })).id, '1e21');
    assert.throws(() => store.apply(change({ changeId: 'e2', id: 1e21 })), /id must be a queue number/);
    // So a slug id and a queue number are distinct namespaces inside one id field:
    // the string is never parsed as a number and the number is never re-rendered
    // into a slug.
    assert.equal(store.snapshot().records.length, 1);
  });

  const refusedNumbers = [-1, 1.5e21, NaN, Infinity, 1e21, 0.1234567890123456789];
  for (const id of refusedNumbers) {
    test(`CH-ID-no-number ${String(id)}`, () => {
      const store = freshStore('id-no-number');
      assert.throws(() => store.apply(change({ id })), /id must be a queue number/);
    });
  }

  test('CH-ID-case an id is refused rather than case folded into another record', () => {
    const store = freshStore('id-case');
    store.apply(change({ changeId: 'cf1', id: 'syc-05-poc' }));
    assert.throws(() => store.apply(change({ changeId: 'cf2', id: 'SYC-05-POC' })),
      /id must be a queue number/);
    assert.equal(store.snapshot().records.length, 1);
  });
});

// ===========================================================================
// 7. Byte caps (G09-B: source constants, no new thresholds)
// ===========================================================================

describe('CH-CAP byte caps follow the source constants', () => {
  // The body cap is MAX_CHANGE_BYTES (1 MiB) - 4096, measured on the canonical
  // body JSON. {"t":"<n chars>"} is n + 8 bytes.
  const CAP = 1024 * 1024 - 4096;

  test('CH-CAP-01 a body exactly at the cap is accepted', () => {
    const store = freshStore('cap-ok');
    const body = { t: 'a'.repeat(CAP - 8) };
    assert.equal(Buffer.byteLength(JSON.stringify(body)), CAP);
    assert.equal(store.apply(change({ body })).status, 'applied');
  });

  test('CH-CAP-02 one byte over the cap is refused and nothing is written', () => {
    const path = freshPath('cap-over');
    const store = openStore(path);
    const body = { t: 'a'.repeat(CAP - 7) };
    assert.equal(Buffer.byteLength(JSON.stringify(body)), CAP + 1);
    assert.throws(() => store.apply(change({ body })),
      /Change body exceeds the per-change byte limit/);
    assert.equal(fs.readdirSync(path).length, 0);
  });
});

// ===========================================================================
// 8. Delta encoding is internal and invisible (G01 "전체 본문과 delta")
// ===========================================================================

describe('CH-DELTA stored delta encoding', () => {
  /** A record whose second version is small enough that a delta really is smaller. */
  function deltaStore(label) {
    const path = freshPath(label);
    const store = openStore(path);
    const first = { note: 'n'.repeat(400), status: 'todo', title: 'long record' };
    const second = { note: 'n'.repeat(400), status: 'doing', title: 'long record' };
    store.apply(change({ changeId: 'd1', body: first }));
    store.apply(change({ changeId: 'd2', base: 1, body: second }));
    return { path, store, first, second };
  }

  test('CH-DELTA-01 slot 1 carries a full body, slot 2 carries a delta', () => {
    const { path } = deltaStore('delta');
    const one = readStoredEntry(path, 1).value;
    const two = readStoredEntry(path, 2).value;
    assert.ok(Object.hasOwn(one, 'body'));
    assert.equal(Object.hasOwn(one, 'delta'), false);
    assert.equal(Object.hasOwn(two, 'body'), false);
    assert.deepEqual(two.delta, { from: 1, op: { obj: { status: { set: 'doing' } } } });
    assert.deepEqual(Object.keys(two).sort(), [
      'base', 'changeId', 'delta', 'digest', 'head', 'id', 'kind', 'number', 'revision',
      'source', 'status',
    ]);
  });

  test('CH-DELTA-02 the delta is invisible in the snapshot and in the digest', () => {
    const { store, second } = deltaStore('delta-read');
    const snapshot = store.snapshot();
    assert.deepEqual(snapshot.records[0].body, second);
    assert.equal(snapshot.records[0].digest, bodyDigest(second));
    assert.equal(snapshot.history[1].digest, bodyDigest(second));
  });

  test('CH-DELTA-03 an identical re-application is stored as the empty object patch', () => {
    const path = freshPath('delta-same');
    const store = openStore(path);
    const body = { note: 'n'.repeat(400), status: 'todo' };
    store.apply(change({ changeId: 's1', body }));
    store.apply(change({ changeId: 's2', base: 1, body: { ...body } }));
    assert.deepEqual(readStoredEntry(path, 2).value.delta, { from: 1, op: { obj: {} } });
    assert.deepEqual(store.snapshot().records[0].body, body);
  });

  test('CH-DELTA-04 a growing array is stored as an append', () => {
    const path = freshPath('delta-append');
    const store = openStore(path);
    const tags = Array.from({ length: 40 }, (_, index) => 'tag-' + index);
    store.apply(change({ changeId: 'p1', kind: 'note', body: { tags } }));
    store.apply(change({ changeId: 'p2', kind: 'note', base: 1, body: { tags: [...tags, 'tag-40'] } }));
    assert.deepEqual(readStoredEntry(path, 2).value.delta, { from: 1, op: { obj: { tags: { append: ['tag-40'] } } } });
  });
});

// ===========================================================================
// 9. Compaction: the same logical state behind a checkpoint (G01, G01-N)
// ===========================================================================

describe('CH-COMPACT checkpoint retires slots, never facts', () => {
  /** Dense store: 2 records, a second version (delta), one conflict. */
  function populated(label) {
    const path = freshPath(label);
    const store = openStore(path);
    store.apply(change({ changeId: 'c-1', id: '12', body: { note: 'n'.repeat(200), status: 'todo', title: 'alpha' } }));
    store.apply(change({ changeId: 'c-2', id: '12', base: 1, body: { note: 'n'.repeat(200), status: 'doing', title: 'alpha' } }));
    store.apply(change({ changeId: 'c-3', source: 'legacy', kind: 'note', id: 'syc-05-poc', body: { tags: ['a'], title: 'beta' } }));
    store.apply(change({ changeId: 'c-4', id: '12', base: 1, body: { status: 'done', title: 'stale attempt' } }));
    return { path, store };
  }

  test('CH-COMPACT-01 compact reports what it retired and publishes one checkpoint', () => {
    const { path, store } = populated('compact');
    const result = store.compact();
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(Object.keys(result).sort(), [
      'bytes', 'checkpoint', 'compacted', 'conflicts', 'durable', 'reclaimed', 'records',
      'retained', 'slots', 'verified',
    ]);
    assert.equal(result.compacted, true);
    assert.equal(result.verified, true);
    assert.equal(result.durable, true);
    evidence.modelled('CH-COMPACT-01 result says durable');
    assert.equal(result.checkpoint, 3);
    assert.equal(result.slots, 4);
    assert.equal(result.retained, 1);
    assert.equal(result.records, 2);
    assert.equal(result.conflicts, 1);
    assert.deepEqual({ ...result.reclaimed }, { slots: 3, checkpoints: 0, stages: 0 });
    const names = fs.readdirSync(path).sort();
    assert.deepEqual(names, ['change-4', 'checkpoint-3']);
  });

  test('CH-COMPACT-02 the compacted store reads the same logical state', () => {
    const { store: dense } = populated('compact-dense');
    const before = dense.snapshot();
    const { store } = populated('compact-same');
    const after = (store.compact(), store.snapshot());
    assert.equal(after.checkpoint, 3);
    assert.equal(before.checkpoint, null);
    assert.deepEqual(after.records, before.records);
    assert.deepEqual(after.conflicts, before.conflicts);
    assert.deepEqual(after.history, before.history);
    assert.equal(after.slots, before.slots);
    // Physical statistics may differ; logical state may not.
    assert.notEqual(after.bytes, before.bytes);
  });

  test('CH-COMPACT-03 a retired changeId still resolves to its original receipt', () => {
    const { store } = populated('compact-receipt');
    const input = change({ changeId: 'c-1', id: '12', body: { note: 'n'.repeat(200), status: 'todo', title: 'alpha' } });
    const original = store.apply(input);
    assert.equal(original.duplicate, true);
    store.compact();
    const replayed = store.apply({ ...input });
    assert.deepEqual({ ...replayed }, { ...original });
    assert.equal(replayed.slot, 1);
  });

  test('CH-COMPACT-04 a second compact with nothing new to retire writes nothing', () => {
    const { path, store } = populated('compact-twice');
    store.compact();
    const names = fs.readdirSync(path).sort();
    const again = store.compact();
    assert.equal(again.compacted, false);
    assert.equal(again.checkpoint, 3);
    assert.deepEqual(fs.readdirSync(path).sort(), names);
  });

  test('CH-COMPACT-05 compact leaves at least one change slot above the checkpoint', () => {
    const path = freshPath('compact-tail');
    const store = openStore(path);
    store.apply(change({ changeId: 't1' }));
    store.apply(change({ changeId: 't2', base: 1, body: { status: 'doing' } }));
    store.compact();
    const names = fs.readdirSync(path).sort();
    assert.ok(names.includes('change-2'), 'newest slot stays individual: ' + names.join(','));
    assert.ok(names.includes('checkpoint-1'));
  });

  test('CH-COMPACT-06 applying on top of a checkpoint continues the slot numbering', () => {
    const { store } = populated('compact-append');
    store.compact();
    const receipt = store.apply(change({ changeId: 'c-5', id: '12', base: 2, body: { status: 'done' } }));
    assert.equal(receipt.slot, 5);
    assert.equal(receipt.revision, 3);
    const snapshot = store.snapshot();
    assert.equal(snapshot.slots, 5);
    assert.equal(snapshot.checkpoint, 3);
    assert.equal(snapshot.history.length, 5);
    assert.deepEqual(snapshot.history.map(row => row.slot), [1, 2, 3, 4, 5]);
  });

  test('CH-COMPACT-07 recover is a read-plus-reclaim and changes no logical state', () => {
    const { store } = populated('compact-recover');
    store.compact();
    const before = store.snapshot();
    const result = store.recover();
    assert.deepEqual(Object.keys(result).sort(), [
      'bytes', 'checkpoint', 'conflicts', 'durable', 'reclaimed', 'records', 'retained', 'slots',
    ]);
    assert.equal(result.checkpoint, 3);
    assert.deepEqual({ ...result.reclaimed }, { slots: 0, checkpoints: 0, stages: 0 });
    assert.deepEqual(store.snapshot(), before);
  });

  test('CH-COMPACT-08 leftover covered slots are ignored by a reader and reclaimed by recover', () => {
    // Simulates a crash during reclamation: the checkpoint is published, some of
    // the slots it covers are still on disk.
    const { path, store } = populated('compact-crash');
    const copy = freshPath('compact-crash-copy');
    store.compact();
    fs.cpSync(path, copy, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    const after = store.snapshot();
    // Put a covered slot back, exactly as an interrupted reclamation would leave it.
    const reopened = openStore(path, { openMode: 'existing' });
    fs.cpSync(join(copy, 'change-4'), join(path, 'change-2'), { recursive: true });
    fs.chmodSync(join(path, 'change-2'), 0o700);
    fs.chmodSync(entryPath(join(path, 'change-2')), 0o600);
    assert.deepEqual(reopened.snapshot(), after);
    assert.deepEqual({ ...reopened.recover().reclaimed }, { slots: 1, checkpoints: 0, stages: 0 });
    assert.deepEqual(reopened.snapshot(), after);
  });
});

// ===========================================================================
// 10. G09 / G01-X: corrupt, forged or incomplete stores are refused whole
// ===========================================================================

describe('CH-CORRUPT fail closed on damaged data', () => {
  function threeSlots(label) {
    const path = freshPath(label);
    const store = openStore(path);
    store.apply(change({ changeId: 'g1', id: '12' }));
    store.apply(change({ changeId: 'g2', id: '13' }));
    store.apply(change({ changeId: 'g3', id: '14' }));
    return { path, store };
  }

  test('CH-CORRUPT-01 a hole in the slot run is a whole-store error (G01-X)', () => {
    const { path, store } = threeSlots('hole');
    fs.rmSync(slotDir(path, 2), { recursive: true });
    assert.throws(() => store.snapshot(), /Task store has a missing or non-dense change slot/);
  });

  test('CH-CORRUPT-02 a tampered body fails the slot digest check', () => {
    const { path, store } = threeSlots('tamper');
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), stored.json.replace('"first"', '"FIRST"'), { reDigest: false });
    assert.throws(() => store.snapshot(), /Task store slot failed its digest check/);
  });

  test('CH-CORRUPT-03 a re-digested body that contradicts its recorded digest is refused', () => {
    const { path, store } = threeSlots('redigest');
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), stored.json.replace('"first"', '"FIRST"'));
    assert.throws(() => store.snapshot(), /Task store slot body does not match its digest/);
  });

  test('CH-CORRUPT-04 a truncated entry is refused', () => {
    const { path, store } = threeSlots('truncate');
    rewriteEntry(slotDir(path, 2), '', { reDigest: false });
    assert.throws(() => store.snapshot(), /Task store slot is truncated/);
  });

  test('CH-CORRUPT-05 a renumbered slot is out of sequence', () => {
    const { path, store } = threeSlots('renumber');
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), JSON.stringify({ ...stored.value, number: 5 }));
    assert.throws(() => store.snapshot(), /Task store slot is out of sequence/);
  });

  test('CH-CORRUPT-06 a duplicate changeId across slots is refused', () => {
    const { path, store } = threeSlots('dupid');
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), JSON.stringify({ ...stored.value, changeId: 'g1' }));
    assert.throws(() => store.snapshot(), /Task store contains a duplicate changeId/);
  });

  test('CH-CORRUPT-07 a stale replayed head is refused', () => {
    const path = freshPath('stale-head');
    const store = openStore(path);
    store.apply(change({ changeId: 'h1' }));
    store.apply(change({ changeId: 'h2', base: 1, body: { status: 'doing' } }));
    const stored = readStoredEntry(path, 2);
    const { delta, ...rest } = stored.value;
    rewriteEntry(slotDir(path, 2), JSON.stringify({
      ...rest, base: 0, head: 0, revision: 1, body: { status: 'doing' },
      digest: bodyDigest({ status: 'doing' }),
    }));
    assert.throws(() => store.snapshot(), /Task store slot disagrees with the replayed head/);
  });

  test('CH-CORRUPT-08 an entry file with loosened permissions is refused', () => {
    const { path, store } = threeSlots('entry-mode');
    fs.chmodSync(entryPath(slotDir(path, 2)), 0o644);
    assert.throws(() => store.snapshot(), /Task store path has unsafe permissions/);
    evidence.modelled('CH-CORRUPT-08 loosened entry refused');
    fs.chmodSync(entryPath(slotDir(path, 2)), 0o600);
  });

  test('CH-CORRUPT-09 a symlinked entry file is refused for what it is', () => {
    const { path, store } = threeSlots('entry-link');
    const target = join(path, 'change-2', 'real');
    fs.renameSync(entryPath(slotDir(path, 2)), target);
    fs.symlinkSync(target, entryPath(slotDir(path, 2)));
    assert.throws(() => store.snapshot(), /Task store path is not a private regular entry/);
  });

  test('CH-CORRUPT-10 a hard-linked entry file is refused', () => {
    const { path, store } = threeSlots('entry-hardlink');
    fs.linkSync(entryPath(slotDir(path, 2)), join(path, 'change-2', 'second-name'));
    assert.throws(() => store.snapshot(), /Task store path is not a private regular entry/);
  });

  test('CH-CORRUPT-11 a slot directory without an entry file is refused', () => {
    const { path, store } = threeSlots('no-entry');
    fs.rmSync(entryPath(slotDir(path, 2)));
    assert.throws(() => store.snapshot(), /Task store slot is missing its entry file/);
  });

  test('CH-CORRUPT-12 a delta that points away from the slot it supersedes is refused', () => {
    const path = freshPath('delta-aim');
    const store = openStore(path);
    const body = { note: 'n'.repeat(400), status: 'todo' };
    store.apply(change({ changeId: 'da1', body }));
    store.apply(change({ changeId: 'da2', base: 1, body: { ...body, status: 'doing' } }));
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), JSON.stringify({
      ...stored.value, delta: { ...stored.value.delta, from: 0 },
    }));
    assert.throws(() => store.snapshot(),
      /Task store delta does not resolve to the slot it was encoded against/);
  });

  test('CH-CORRUPT-13 a delta op naming __proto__ is refused', () => {
    const path = freshPath('delta-proto');
    const store = openStore(path);
    const body = { note: 'n'.repeat(400), status: 'todo' };
    store.apply(change({ changeId: 'dp1', body }));
    store.apply(change({ changeId: 'dp2', base: 1, body: { ...body, status: 'doing' } }));
    const stored = readStoredEntry(path, 2);
    const op = { obj: {} };
    // defineProperty, not a literal: a literal would set the prototype instead.
    Object.defineProperty(op.obj, '__proto__', {
      value: { set: { polluted: true } }, enumerable: true, writable: true, configurable: true,
    });
    const forged = JSON.stringify({ ...stored.value, delta: { from: 1, op } });
    assert.ok(forged.includes('__proto__'));
    rewriteEntry(slotDir(path, 2), forged);
    assert.throws(() => store.snapshot(), /Task store delta op is malformed/);
    assert.equal({}.polluted, undefined);
  });

  test('CH-CORRUPT-14 a slot carrying both a body and a delta is refused', () => {
    const path = freshPath('delta-both');
    const store = openStore(path);
    const body = { note: 'n'.repeat(400), status: 'todo' };
    store.apply(change({ changeId: 'db1', body }));
    store.apply(change({ changeId: 'db2', base: 1, body: { ...body, status: 'doing' } }));
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), JSON.stringify({ ...stored.value, body: { ...body, status: 'doing' } }));
    assert.throws(() => store.snapshot(), /Task store slot carries both a body and a delta/);
  });

  test('CH-CORRUPT-15 a checkpoint ledger missing a row it claims is refused (G09-X)', () => {
    const path = freshPath('ledger-short');
    const store = openStore(path);
    store.apply(change({ changeId: 'l1', id: '12' }));
    store.apply(change({ changeId: 'l2', id: '13' }));
    store.apply(change({ changeId: 'l3', id: '14' }));
    store.compact();
    const directory = join(path, 'checkpoint-2');
    const value = JSON.parse(fs.readFileSync(entryPath(directory), 'utf8').slice(64));
    value.checkpoint.changes.pop();
    rewriteEntry(directory, JSON.stringify(value));
    assert.throws(() => store.snapshot(),
      /Task store checkpoint ledger does not cover every slot it claims/);
  });

  test('CH-CORRUPT-16 a checkpoint record body rewritten against its ledger is refused', () => {
    const path = freshPath('ledger-body');
    const store = openStore(path);
    store.apply(change({ changeId: 'm1', id: '12' }));
    store.apply(change({ changeId: 'm2', id: '13' }));
    store.apply(change({ changeId: 'm3', id: '14' }));
    store.compact();
    const directory = join(path, 'checkpoint-2');
    const value = JSON.parse(fs.readFileSync(entryPath(directory), 'utf8').slice(64));
    value.checkpoint.records[0].body = { status: 'done', title: 'rewritten' };
    rewriteEntry(directory, JSON.stringify(value));
    assert.throws(() => store.snapshot(),
      /Task store checkpoint record body does not match its digest/);
  });

  test('CH-CORRUPT-17 a checkpoint that drops a conflict copy is refused', () => {
    const path = freshPath('ledger-conflict');
    const store = openStore(path);
    store.apply(change({ changeId: 'q1', id: '12' }));
    store.apply(change({ changeId: 'q2', id: '12', base: 0, body: { status: 'done' } }));
    store.apply(change({ changeId: 'q3', id: '13' }));
    store.compact();
    const directory = join(path, 'checkpoint-2');
    const value = JSON.parse(fs.readFileSync(entryPath(directory), 'utf8').slice(64));
    value.checkpoint.conflicts = [];
    rewriteEntry(directory, JSON.stringify(value));
    assert.throws(() => store.snapshot(),
      /Task store checkpoint does not retain every conflict copy/);
  });

  test('CH-CORRUPT-18 an unknown checkpoint schema version is refused', () => {
    const path = freshPath('ledger-schema');
    const store = openStore(path);
    store.apply(change({ changeId: 'v1', id: '12' }));
    store.apply(change({ changeId: 'v2', id: '13' }));
    store.compact();
    const directory = join(path, 'checkpoint-1');
    const value = JSON.parse(fs.readFileSync(entryPath(directory), 'utf8').slice(64));
    value.checkpoint.schema = 2;
    rewriteEntry(directory, JSON.stringify(value));
    assert.throws(() => store.snapshot(),
      /Task store checkpoint has an unsupported schema version/);
  });

  test('CH-CORRUPT-19 a non-dense run above the checkpoint is refused', () => {
    const path = freshPath('ledger-gap');
    const store = openStore(path);
    store.apply(change({ changeId: 'w1', id: '12' }));
    store.apply(change({ changeId: 'w2', id: '13' }));
    store.apply(change({ changeId: 'w3', id: '14' }));
    store.compact();              // checkpoint-2, change-3 retained
    store.apply(change({ changeId: 'w4', id: '15' }));
    fs.rmSync(slotDir(path, 3), { recursive: true });
    assert.throws(() => store.snapshot(), /Task store has a missing or non-dense change slot/);
  });

  test('CH-CORRUPT-20 refusal leaves the damaged data in place for recovery', () => {
    const { path, store } = threeSlots('preserve');
    const stored = readStoredEntry(path, 2);
    rewriteEntry(slotDir(path, 2), stored.json.replace('"first"', '"FIRST"'), { reDigest: false });
    const before = fs.readFileSync(entryPath(slotDir(path, 2)), 'utf8');
    assert.throws(() => store.snapshot());
    assert.throws(() => store.snapshot());
    assert.equal(fs.readFileSync(entryPath(slotDir(path, 2)), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path).sort(), ['change-1', 'change-2', 'change-3']);
  });
});

// ===========================================================================
// 11. Artifact for later Rust reader cases
// ===========================================================================

describe('CH-ARTIFACT synthetic snapshot for later reader cases', () => {
  const CHANGES = [
    { changeId: 'art-1', source: 'current', kind: 'task', id: '12', base: 0,
      body: { note: 'n'.repeat(120), priority: 'high', project: 'rust', status: 'todo', title: 'alpha' } },
    { changeId: 'art-2', source: 'current', kind: 'task', id: '12', base: 1,
      body: { note: 'n'.repeat(120), priority: 'high', project: 'rust', status: 'doing', title: 'alpha' } },
    { changeId: 'art-3', source: 'legacy', kind: 'note', id: 'syc-05-poc', base: 0,
      body: { body: 'synthetic note', project: 'rust', tags: ['a', 'b'], title: 'beta' } },
    { changeId: 'art-4', source: 'current', kind: 'task', id: '642.2', base: 0,
      body: { priority: 'mid', status: 'review', title: 'gamma' } },
    { changeId: 'art-5', source: 'current', kind: 'task', id: '12', base: 1,
      body: { status: 'done', title: 'stale attempt' } },
  ];

  test('CH-ARTIFACT-01 write snapshot.json to a temp directory', () => {
    const path = freshPath('artifact');
    const store = openStore(path);
    for (const input of CHANGES) store.apply(input);
    const dense = store.snapshot();
    const storedSlots = [1, 2, 3, 4, 5].map(number => readStoredEntry(path, number).value);
    assert.ok(Object.hasOwn(storedSlots[1], 'delta'), 'slot 2 is delta encoded');
    store.compact();
    const compacted = store.snapshot();

    // The two readings must agree on everything logical.
    assert.deepEqual(compacted.records, dense.records);
    assert.deepEqual(compacted.conflicts, dense.conflicts);
    assert.deepEqual(compacted.history, dense.history);
    assert.equal(compacted.checkpoint, 4);
    assert.equal(dense.checkpoint, null);

    const artifact = {
      note: 'Synthetic characterization output of modules/tasks/store.mjs. No real store data.',
      producedBy: 'store-characterization.test.mjs / CH-ARTIFACT-01',
      layout: {
        slotDirectory: 'change-<n>',
        checkpointDirectory: 'checkpoint-<through>',
        entryFile: 'entry',
        entryEncoding: 'sha256(json) hex (64 chars) followed by the json itself',
        directoryMode: '0700',
        entryMode: '0600',
        stagingPrefix: '.stage-',
      },
      changes: CHANGES,
      storedSlots,
      dense,
      compacted,
    };

    // Artifact goes to a temp directory, never into the working tree. Set
    // AIGENTRY_SNAPSHOT_OUT to collect it from a run.
    const outDir = process.env.AIGENTRY_SNAPSHOT_OUT || TMP_ROOT;
    fs.mkdirSync(outDir, { recursive: true });
    const target = join(outDir, 'snapshot.json');
    const text = JSON.stringify(artifact, null, 2) + '\n';
    assert.equal(text.includes(os.tmpdir()), false, 'artifact must not carry filesystem paths');
    assert.equal(text.includes('/Users'), false, 'artifact must not carry private paths');

    const places = [os.tmpdir(), TMP_ROOT, WORK];
    // First plant paths: a search that finds none of them proves nothing below.
    const planted = [
      ...INVENTED_PATHS,
      ...places.flatMap(place => [resolve(place), toNamespacedPath(resolve(place)), pathToFileURL(place).href]),
    ];
    for (const [index, local] of planted.entries()) {
      const holders = { value: { local }, key: { [local]: 1 }, nested: { json: JSON.stringify({ local }) } };
      for (const [form, extra] of Object.entries(holders)) {
        assert.equal(localPathCount(JSON.stringify({ ...artifact, extra }), places), 1,
          `planted path ${index} must be found as ${form}`);
      }
    }
    assert.equal(localPathCount(text, places), 0, 'artifact must not carry a local path in any spelling');
    fs.writeFileSync(target, text);
  });
});

// ===========================================================================
// 12. Windows only: what the host itself answers, and what the model must refuse
// ===========================================================================

if (evidence.onWindows) {
  evidence.platformCases({
    root: () => TMP_ROOT,
    made: () => openStore(join(TMP_ROOT, 'native-store')).dir,
  });

  evidence.receiptCase(() => {
    const store = freshStore('native-receipt');
    return () => store.apply(change());
  });

  evidence.nativeCase('the captured store as it is gives no receipt', async (native) => {
    const asItIs = await import(pathToFileURL(STORE_MODULE).href);
    const path = freshPath('as-it-is');
    native('as it is: create is refused at the directory mode', () =>
      assert.throws(() => asItIs.openStore(path), { code: 'EPERM', syscall: 'fchmod' }));
    native('as it is: nothing is stored', () => assert.deepEqual(fs.readdirSync(path), []));
    native('as it is: open is refused without a numeric owner', () =>
      assert.throws(() => asItIs.openStore(path, { openMode: 'existing' }), /getuid is not a function/));
  });

  evidence.modelCase('a foreign owner, a loose mode and altered bytes are refused', (modelled) => {
    const existing = path => () => openStore(path, { openMode: 'existing' });
    const foreign = freshPath('control-foreign');
    asOtherUser(() => fs.mkdirSync(foreign, { mode: 0o700 }));
    modelled('control: foreign owner refused', () =>
      assert.throws(existing(foreign), /Task store path has a foreign owner/));
    modelled('control: its own owner accepted', () => assert.equal(asOtherUser(existing(foreign)).dir, foreign));

    const unrecorded = freshPath('control-unrecorded');
    hostMkdirSync(unrecorded, { mode: 0o700 });
    modelled('control: unrecorded owner refused', () =>
      assert.throws(existing(unrecorded), /Task store path has a foreign owner/));

    const loose = freshPath('control-loose');
    fs.mkdirSync(loose, { mode: 0o750 });
    modelled('control: loose mode refused', () =>
      assert.throws(existing(loose), /Task store path has unsafe permissions/));

    const altered = join(TMP_ROOT, 'control-altered-store.mjs');
    fs.writeFileSync(altered, fs.readFileSync(STORE_MODULE, 'utf8') + '\n');
    modelled('control: altered bytes not bound', () =>
      assert.equal(capturedUrl(altered), pathToFileURL(altered).href));

    // Were this one counted, the ledger would also find a check that nobody declared.
    assert.throws(() => modelled('control: never counted', async () => {}), /must finish at once/);
  });

  evidence.close();
}
