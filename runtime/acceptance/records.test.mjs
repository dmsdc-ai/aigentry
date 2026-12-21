// Acceptance — C02 record store and conflict preservation (task 1384, P2).
//
// Two kinds of case, deliberately kept apart:
//
//   * `CH-*` characterize what the UNCHANGED `modules/tasks/store.mjs` already
//     does. They are observations of the operating writer, never Red, and they
//     are the baseline every verdict below is compared against.
//   * `C02-*` exercise `adapter/records.mjs` end to end: a real owner-only
//     store built here by the unchanged `openStore`, the real locally built
//     engine named by `AIGENTRY_RUNTIME_BIN`, and no stub anywhere — no
//     injected runner, no fake settlement, no synthetic snapshot literal.
//
// A case that cannot observe its subject fails; it is never skipped into a pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { putRecord, RecordWriteError } =
  await import(path.join(HERE, '..', 'adapter', 'records.mjs'));
const { openStore } = await import(path.join(HERE, '..', '..', 'modules', 'tasks', 'store.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN),
});

/** A real temp root whose own path contains no symlink — `openStore` refuses one. */
const scratch = () =>
  fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'c02-'));

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const bodyDigest = (body) => sha256(JSON.stringify(body));

const change = (over = {}) => ({
  changeId: 'c1', source: 'current', kind: 'task', id: '7', base: 0, body: { title: 'one' }, ...over,
});

/** Every file under `dir`, as path → bytes, so "wrote nothing more" is provable. */
function census(dir) {
  const seen = new Map();
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else seen.set(path.relative(dir, full), fs.readFileSync(full));
    }
  };
  walk(dir);
  return seen;
}

const sameCensus = (before, after, label) => {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), label);
  for (const [name, bytes] of before) assert.ok(after.get(name).equals(bytes), `${label}: ${name}`);
};

const put = (directory, over = {}, options = {}) =>
  putRecord({ directory, artifact: ARTIFACT, intent: 'fresh', change: change(over), ...options });

// --------------------------------------------------------------- CH (C02-CH)
// The receipt the unchanged writer returns, field by field, for the four
// situations C02-CH names. Nothing here involves the engine or the adapter.

test('CH-01 a new change at base 0: the full receipt, field by field', () => {
  const store = openStore(scratch());
  const input = change();
  const receipt = store.apply(input);
  assert.deepEqual({ ...receipt }, {
    changeId: 'c1', source: 'current', kind: 'task', id: '7', base: 0,
    status: 'applied', revision: 1, head: 0, slot: 1,
    digest: bodyDigest(input.body), durable: true, duplicate: false,
  });
  assert.ok(Object.isFrozen(receipt));
});

test('CH-02 an exact replay: the same receipt, duplicate true, nothing written', () => {
  const dir = scratch();
  const store = openStore(dir);
  const input = change();
  const first = store.apply(input);
  const before = census(dir);
  const again = store.apply({ ...input });
  assert.deepEqual({ ...again }, { ...first, duplicate: true });
  assert.equal(store.snapshot().slots, 1);
  sameCensus(before, census(dir), 'a replay wrote something');
});

test('CH-03 a stale base: a conflict receipt reporting the real head', () => {
  const store = openStore(scratch());
  store.apply(change({ changeId: 'a', base: 0, body: { v: 1 } }));
  store.apply(change({ changeId: 'b', base: 1, body: { v: 2 } }));
  const stale = store.apply(change({ changeId: 'c', base: 1, body: { v: 9 } }));
  assert.deepEqual({ ...stale }, {
    changeId: 'c', source: 'current', kind: 'task', id: '7', base: 1,
    status: 'conflict', revision: null, head: 2, slot: 3,
    digest: bodyDigest({ v: 9 }), durable: true, duplicate: false,
  });
  // The committed record stands and the refused body is kept beside it.
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.records.map((r) => [r.id, r.revision]), [['7', 2]]);
  assert.deepEqual(snapshot.conflicts.map((c) => [c.changeId, c.base, c.head, c.body]),
    [['c', 1, 2, { v: 9 }]]);
});

test('CH-04 after compaction: a retired changeId still resolves to its receipt', () => {
  const store = openStore(scratch());
  const first = store.apply(change({ changeId: 'a', base: 0, body: { v: 1 } }));
  store.apply(change({ changeId: 'b', base: 1, body: { v: 2 } }));
  store.compact();
  assert.ok(store.snapshot().checkpoint > 0, 'nothing was compacted');
  // Same receipt as before compaction, from the checkpoint's own ledger, and
  // the digest still means exactly what it meant.
  const again = store.apply(change({ changeId: 'a', base: 0, body: { v: 1 } }));
  assert.deepEqual({ ...again }, { ...first, duplicate: true });
  assert.equal(again.digest, bodyDigest({ v: 1 }));
});

// ------------------------------------------------------------------- C02-N

test('C02-N a new change and its exact replay: one slot, one revision, one digest',
  async () => {
    const dir = scratch();
    openStore(dir); // the store exists; the adapter never creates one
    const first = await put(dir);
    assert.equal(first.verdict, 'applied');
    assert.equal(first.published, true);
    assert.deepEqual({ ...first.receipt }, {
      changeId: 'c1', source: 'current', kind: 'task', id: '7', base: 0,
      status: 'applied', revision: 1, head: 0, slot: 1,
      digest: bodyDigest({ title: 'one' }), durable: true, duplicate: false,
    });

    const before = census(dir);
    const again = await put(dir);
    assert.equal(again.verdict, 'duplicate');
    assert.equal(again.published, false, 'the replay published');
    assert.deepEqual({ ...again.receipt }, { ...first.receipt, duplicate: true });
    sameCensus(before, census(dir), 'the replay wrote something');
    assert.equal(openStore(dir, { openMode: 'existing' }).snapshot().slots, 1);
  });

test('C02-N the key order of the body does not change the decision or the digest',
  async () => {
    const dir = scratch();
    openStore(dir);
    const first = await put(dir, { body: { a: 1, b: 2 } });
    const again = await put(dir, { body: { b: 2, a: 1 } });
    assert.equal(again.verdict, 'duplicate');
    assert.equal(again.receipt.digest, first.receipt.digest);
  });

// ------------------------------------------------------------------- C02-B

test('C02-B a current task and a legacy note with one id never raise each other',
  async () => {
    const dir = scratch();
    openStore(dir);
    const task = await put(dir, { changeId: 'b1', source: 'current', kind: 'task', id: '7' });
    const note = await put(dir, { changeId: 'b2', source: 'legacy', kind: 'note', id: '7' });
    assert.equal(task.receipt.revision, 1);
    assert.equal(note.receipt.revision, 1);
    assert.notEqual(task.receipt.slot, note.receipt.slot);

    // Advance the task twice. The note's head must not follow it.
    await put(dir, { changeId: 'b3', base: 1, body: { v: 2 } });
    const third = await put(dir, { changeId: 'b4', base: 2, body: { v: 3 } });
    assert.equal(third.receipt.revision, 3);

    // The note at base 1 is still current: it applies, it does not conflict.
    const noteNext = await put(dir,
      { changeId: 'b5', source: 'legacy', kind: 'note', id: '7', base: 1, body: { v: 2 } });
    assert.equal(noteNext.verdict, 'applied');
    assert.equal(noteNext.receipt.head, 1, "the note's base followed the task");
    assert.equal(noteNext.receipt.revision, 2);
  });

// ------------------------------------------------------------------- C02-X

test('C02-X a stale base under another changeId is preserved as its own conflict copy',
  async () => {
    const dir = scratch();
    openStore(dir);
    await put(dir, { changeId: 'x1', base: 0, body: { v: 1 } });
    await put(dir, { changeId: 'x2', base: 1, body: { v: 2 } });
    const stale = await put(dir, { changeId: 'x3', base: 1, body: { v: 9 } });

    assert.equal(stale.verdict, 'conflict-preserved');
    assert.equal(stale.published, true);
    assert.deepEqual({ ...stale.receipt }, {
      changeId: 'x3', source: 'current', kind: 'task', id: '7', base: 1,
      status: 'conflict', revision: null, head: 2, slot: 3,
      digest: bodyDigest({ v: 9 }), durable: true, duplicate: false,
    });
    const snapshot = openStore(dir, { openMode: 'existing' }).snapshot();
    assert.deepEqual(snapshot.records.map((r) => [r.id, r.revision]), [['7', 2]]);
    assert.deepEqual(snapshot.conflicts.map((c) => [c.changeId, c.body]), [['x3', { v: 9 }]]);
  });

test('C02-X a tampered resend of one changeId is refused and adds no conflict slot',
  async () => {
    const dir = scratch();
    openStore(dir);
    await put(dir, { changeId: 'x1', base: 0, body: { v: 1 } });
    await put(dir, { changeId: 'x3', base: 0, body: { v: 9 } }); // a conflict copy
    const before = census(dir);
    const slotsBefore = openStore(dir, { openMode: 'existing' }).snapshot();

    await assert.rejects(
      () => put(dir, { changeId: 'x3', base: 0, body: { v: 8 } }),
      (error) => error instanceof RecordWriteError &&
        error.code === 'change_refused' &&
        /content-collision/.test(error.message));

    sameCensus(before, census(dir), 'a refused resend wrote something');
    const after = openStore(dir, { openMode: 'existing' }).snapshot();
    assert.equal(after.slots, slotsBefore.slots);
    assert.equal(after.conflicts.length, slotsBefore.conflicts.length, 'a conflict slot was added');
    assert.deepEqual(after.conflicts.map((c) => c.body), [{ v: 9 }], 'the preserved body changed');
  });

test('C02-X a refusal names a category and never the body, the id or a path', async () => {
  const dir = scratch();
  openStore(dir);
  await put(dir, { changeId: 'x1', base: 0, body: { secret: 'do-not-echo' } });
  await assert.rejects(
    () => put(dir, { changeId: 'x1', base: 0, body: { secret: 'other-value' } }),
    (error) => {
      assert.equal(error.code, 'change_refused');
      assert.equal(error.message, 'change_refused: content-collision');
      assert.ok(!error.message.includes('do-not-echo'));
      assert.ok(!error.message.includes('other-value'));
      assert.ok(!error.message.includes(dir));
      return true;
    });
});

// ---------------------------------------------------- C02-R / REC04 / REC06

test('C02-R a stop right after publish: reopening finds the change and never writes it twice',
  async () => {
    const dir = scratch();
    openStore(dir);
    // Published. Imagine the answer never reached the caller.
    const published = await put(dir, { changeId: 'r1' });
    assert.equal(published.published, true);
    const before = census(dir);

    // A different handle entirely — the restart — asks about the id it sent.
    const resumed = await putRecord({
      directory: dir, artifact: ARTIFACT, intent: 'resume-after-lost-response',
      change: change({ changeId: 'r1' }),
    });
    assert.equal(resumed.verdict, 'duplicate');
    assert.equal(resumed.published, false);
    assert.deepEqual({ ...resumed.receipt }, { ...published.receipt, duplicate: true });
    sameCensus(before, census(dir), 'the resume wrote something');
    assert.equal(openStore(dir, { openMode: 'existing' }).snapshot().slots, 1);
  });

test('C02-R a resume for an id that was never published is refused, not applied', async () => {
  const dir = scratch();
  openStore(dir);
  await assert.rejects(
    () => putRecord({
      directory: dir, artifact: ARTIFACT, intent: 'resume-after-lost-response',
      change: change({ changeId: 'never' }),
    }),
    (error) => error instanceof RecordWriteError &&
      error.code === 'change_refused' && /nothing-published/.test(error.message));
  assert.equal(openStore(dir, { openMode: 'existing' }).snapshot().slots, 0,
    'a resume became a first write');
});

test('C02-R the intent is required and is never inferred', async () => {
  const dir = scratch();
  openStore(dir);
  for (const intent of [undefined, null, 'resume', 'FRESH', '']) {
    await assert.rejects(
      () => putRecord({ directory: dir, artifact: ARTIFACT, intent, change: change() }),
      (error) => error.code === 'invalid_arguments' && /unknown intent/.test(error.message),
      `intent ${JSON.stringify(intent)}`);
  }
  assert.equal(openStore(dir, { openMode: 'existing' }).snapshot().slots, 0);
});

test('C02-R the adapter never creates the store it was asked to write to', async () => {
  const dir = path.join(scratch(), 'absent');
  await assert.rejects(() => put(dir), (error) => {
    assert.ok(!(error instanceof RecordWriteError) || error.code !== 'change_refused');
    return true;
  });
  assert.equal(fs.existsSync(dir), false, 'the adapter created a store');
});

test('C02-R a cancelled request opens nothing, starts no child and writes nothing',
  async () => {
    const dir = scratch();
    openStore(dir);
    const before = census(dir);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => put(dir, {}, { signal: controller.signal }),
      (error) => error.name === 'AbortError');
    sameCensus(before, census(dir), 'a cancelled request wrote something');
    assert.equal(openStore(dir, { openMode: 'existing' }).snapshot().slots, 0);
  });

// ------------------------------- Wave9 Fix 1: durability is observed ------

/** The on-disk layout the store publishes, as the characterization reads it. */
const slotDir = (root, n) => path.join(root, 'change-' + n);
const entryPath = (dir) => path.join(dir, 'entry');

/** Make slot `n`'s body disagree with its recorded digest, as CH-CORRUPT-02 does. */
function tamperBody(root, n, from, to) {
  const file = entryPath(slotDir(root, n));
  const bytes = fs.readFileSync(file, 'utf8');
  const json = bytes.slice(64).replace(from, to);
  assert.notEqual(json, bytes.slice(64), 'the tamper matched nothing');
  fs.writeFileSync(file, 'f'.repeat(64) + json);
}

test('Fix1 a store that cannot verify its own snapshot yields an unconfirmed resume',
  async () => {
    const dir = scratch();
    const store = openStore(dir);
    store.apply(change({ changeId: 'f1', body: { title: 'one' } }));
    // The store now refuses to report this snapshot at all.
    tamperBody(dir, 1, '"one"', '"ONE"');
    assert.throws(() => openStore(dir, { openMode: 'existing' }).snapshot(),
      /digest check/, 'the store still verifies its own snapshot');

    const before = census(dir);
    const answer = await putRecord({
      directory: dir, artifact: ARTIFACT, intent: 'resume-after-lost-response',
      change: change({ changeId: 'f1', body: { title: 'one' } }),
    });
    assert.equal(answer.verdict, 'unconfirmed-after-publish',
      'an unverifiable store must not be read as proof of anything');
    assert.equal(answer.published, false);
    assert.equal(answer.receipt, null);
    assert.equal(answer.durability, 'not-observed', 'the verdict says what was observed');
    sameCensus(before, census(dir), 'an unconfirmed answer wrote something');
  });

test('Fix1 the same unverifiable store refuses a fresh write, naming what it saw',
  async () => {
    const dir = scratch();
    const store = openStore(dir);
    store.apply(change({ changeId: 'f2', body: { title: 'one' } }));
    tamperBody(dir, 1, '"one"', '"ONE"');
    const before = census(dir);
    await assert.rejects(() => put(dir, { changeId: 'f3' }), (error) => {
      assert.equal(error.code, 'change_refused');
      assert.match(error.message, /facts-not-durable/);
      assert.equal(error.durability, 'not-observed');
      return true;
    });
    sameCensus(before, census(dir), 'a refused write wrote something');
  });

test('Fix1 a healthy store reports verified, and that is what makes a write possible',
  async () => {
    const dir = scratch();
    openStore(dir);
    const answer = await put(dir, { changeId: 'f4' });
    assert.equal(answer.verdict, 'applied');
    assert.equal(answer.durability, 'verified', 'durability is reported, not assumed');
  });

// ------------------- Wave9 Fix 2: a divergence must say what landed -------

/**
 * A real interleave, with no test seam: `putRecord` runs synchronously as far
 * as the engine call and only then awaits, so a write committed by a second
 * handle at that moment lands *after* the facts were read and *before* the
 * adapter publishes. The kernel therefore predicted slot N and the store used
 * N+1 — the exact stale-facts divergence Fix 2 is about, and the change is
 * published all the same.
 */
async function divergeOnPublish(dir, mine) {
  const pending = putRecord({
    directory: dir, artifact: ARTIFACT, intent: 'fresh', change: mine,
  });
  openStore(dir, { openMode: 'existing' })
    .apply(change({ changeId: 'interloper', id: '9', base: 0, body: { v: 1 } }));
  return pending;
}

test('Fix2 a post-write divergence reports the receipt and that it was published',
  async () => {
    const dir = scratch();
    openStore(dir);
    const mine = change({ changeId: 'd1', body: { title: 'mine' } });
    let caught;
    await assert.rejects(() => divergeOnPublish(dir, mine), (error) => {
      caught = error;
      return error instanceof RecordWriteError && error.code === 'receipt_mismatch';
    });

    // Fix 2: the caller must be able to tell that a write landed.
    assert.equal(caught.published, true, 'the error hides that something was published');
    assert.ok(caught.receipt, 'the error carries no receipt');
    assert.equal(caught.receipt.changeId, 'd1');
    assert.equal(caught.receipt.status, 'applied');
    assert.equal(caught.receipt.durable, true);

    // And it still leaks nothing.
    for (const leak of [dir, 'mine', BIN]) {
      assert.ok(!caught.message.includes(leak), `the error leaked ${leak}`);
    }
  });

test('Fix2 a retry after such a divergence is a duplicate with the same receipt',
  async () => {
    const dir = scratch();
    openStore(dir);
    const mine = change({ changeId: 'd2', body: { title: 'mine' } });
    let landed;
    await assert.rejects(() => divergeOnPublish(dir, mine), (error) => {
      landed = error.receipt;
      return error.code === 'receipt_mismatch';
    });

    const before = census(dir);
    const again = await putRecord({
      directory: dir, artifact: ARTIFACT, intent: 'resume-after-lost-response', change: mine,
    });
    assert.equal(again.verdict, 'duplicate');
    assert.equal(again.published, false);
    assert.deepEqual({ ...again.receipt }, { ...landed, duplicate: true },
      'the retry answered with a different receipt than the one that landed');
    sameCensus(before, census(dir), 'the retry wrote something');
  });

// ------------------- Wave9 Fix 3: one rule, checked against the store -----

/**
 * `modules/tasks/store.mjs` exports exactly `reserveReplicaStore`, `openStore`
 * and `attachOrdinaryStore` — its `canonical()` is module-private and cannot
 * be imported. So the adapter keeps **one** implementation and this case is
 * the guard on it: each body goes through the adapter's rule (which produces
 * the digest the kernel decides about) and through the store's own rule (which
 * produces the digest it records), and `putRecord` compares the two on every
 * call. A divergence surfaces as `digest_mismatch` or `receipt_mismatch` on
 * the digest field, so this fails on the first body where the rules differ.
 */
test('Fix3 every body digests identically under the adapter rule and the store rule',
  async () => {
    const bodies = [
      { title: 'plain' },
      { b: 1, a: 2 },
      { a: { z: 1, y: { q: 2, p: 3 } }, b: [1, 2, 3] },
      { nested: [{ b: 1, a: 2 }, { d: [], c: {} }] },
      { unicode: '\uAC00\uAC01', decomposed: '\u1100\u1161' },
      { big: 9007199254740991, negative: -1, zero: 0, float: 1.5 },
      { empty: {}, list: [], nil: null, yes: true, no: false },
      { 'key with spaces': 1, 'ümlaut': 2, '0': 3, '': 4 },
      { deep: { a: { b: { c: { d: { e: { f: 'bottom' } } } } } } },
      { numeric: '1e21', looksNumber: '007' },
    ];
    for (const [index, body] of bodies.entries()) {
      const dir = scratch();
      openStore(dir);
      const answer = await put(dir, { changeId: `fix3-${index}`, body });
      assert.equal(answer.verdict, 'applied', `body ${index}: ${JSON.stringify(body)}`);
      // The store's own digest for this body, read back independently.
      const recorded = openStore(dir, { openMode: 'existing' }).snapshot().records[0].digest;
      assert.equal(answer.receipt.digest, recorded,
        `body ${index} digests differently under the two rules`);
    }
  });

// ---------- Wave13 / Sweep1 records.mjs:94 — a "__proto__" key -------------

/** A body built from JSON text, which is the only way these keys exist. */
const parsed = (text) => JSON.parse(text);

/**
 * Characterization first: what does the **task store itself** do with a body
 * carrying a `"__proto__"` key? Nothing here involves the adapter.
 *
 * It accepts it, keeps it as an ordinary own data property (`define()` is
 * `Object.defineProperty`, which does not hit the prototype setter), digests it
 * as data, and reads it back unchanged. So the store has no defect here, and
 * "the digested value" genuinely includes the key.
 */
test('C2c-CH the task store keeps a "__proto__" key as data and digests it', () => {
  const dir = scratch();
  const store = openStore(dir);
  const body = parsed('{"a":1,"__proto__":{"evil":true}}');
  const receipt = store.apply({
    changeId: 'proto-ch', source: 'current', kind: 'task', id: '7', base: 0, body,
  });
  const record = openStore(dir, { openMode: 'existing' }).snapshot().records[0];
  assert.deepEqual(Object.keys(record.body).sort(), ['__proto__', 'a'],
    'the key survives as an own property');
  assert.equal(record.body.__proto__.evil, true, 'with its value');
  assert.equal(record.digest, receipt.digest, 'and that is what was digested');
});

/**
 * The Red. The adapter's own `canonical()` built its result with `out[key] =`
 * on a `{}` literal, so a `"__proto__"` key hit the prototype setter: it
 * vanished from the digested value and silently replaced the accumulator's
 * prototype instead. The adapter then predicted one digest and the store
 * recorded another, with no refusal anywhere.
 *
 * The requirement is not that the adapter accept such a body — it is that it
 * reach the **same** digest as the store, or refuse by name. Never differ
 * silently.
 */
test('C2c a "__proto__" body digests identically or is refused by name', async () => {
  const dir = scratch();
  openStore(dir);
  const body = parsed('{"a":1,"__proto__":{"evil":true}}');
  const before = census(dir);
  let answer;
  let refusal = null;
  try {
    answer = await put(dir, { changeId: 'proto-1', body });
  } catch (error) {
    refusal = error;
  }

  if (refusal !== null) {
    // A refusal is allowed, but only one that wrote nothing. Refusing *after*
    // publishing is the silent divergence wearing a refusal's clothes: the
    // change is in the store and the caller is told its digest did not match.
    assert.equal(refusal.name, 'RecordWriteError', 'a named refusal');
    assert.equal(refusal.published, false,
      `refused as ${refusal.code} after publishing: the two rules still differ`);
    sameCensus(before, census(dir), 'a refusal that wrote nothing');
    return;
  }

  assert.equal(answer.verdict, 'applied');
  const recorded = openStore(dir, { openMode: 'existing' }).snapshot().records[0].digest;
  assert.equal(answer.receipt.digest, recorded,
    'the adapter digested a different value than the store recorded');
});

/**
 * The strengthened differential. Every body here is built from **JSON text**,
 * because the shapes that matter cannot be written as literals: an object
 * literal's `__proto__` sets the prototype instead of making a key, and a
 * duplicate key is not expressible at all. These are the bodies that actually
 * arrive over a wire.
 *
 * Each one goes through the adapter's rule and the store's own rule, and the
 * two digests must agree — or the write must be refused having published
 * nothing. Nothing in between.
 */
test('C2c the strengthened samples digest identically under both rules', async () => {
  const samples = [
    ['proto key', '{"a":1,"__proto__":{"evil":true}}'],
    ['proto key alone', '{"__proto__":{"a":1}}'],
    ['nested proto key', '{"outer":{"__proto__":{"deep":true},"k":1}}'],
    ['lone surrogate', '{"s":"\\ud800"}'],
    ['paired surrogate', '{"s":"\\ud83d\\ude00"}'],
    ['nested empty object and array', '{"o":{},"a":[],"n":{"o":{},"a":[[],{}]}}'],
    ['minus zero', '{"z":-0}'],
    ['1e21', '{"big":1e21}'],
    ['duplicate keys', '{"a":1,"a":2}'],
    ['constructor key', '{"constructor":{"prototype":{"x":1}}}'],
  ];
  for (const [index, [label, text]] of samples.entries()) {
    const dir = scratch();
    openStore(dir);
    const before = census(dir);
    const body = parsed(text);
    let answer;
    try {
      answer = await put(dir, { changeId: `c2c-${index}`, body });
    } catch (error) {
      assert.equal(error.name, 'RecordWriteError', `${label}: a named refusal`);
      assert.equal(error.published, false, `${label}: refused as ${error.code} after publishing`);
      sameCensus(before, census(dir), `${label}: a refusal that wrote nothing`);
      continue;
    }
    assert.equal(answer.verdict, 'applied', label);
    const recorded = openStore(dir, { openMode: 'existing' }).snapshot().records[0].digest;
    assert.equal(answer.receipt.digest, recorded, `${label}: the two rules differ`);
  }
});

/**
 * Coverage note, stated here rather than left to look otherwise.
 *
 * `durability: 'not-verified'` is **not reachable end to end** and no case in
 * this file produces it. It needs the store and the engine to disagree about
 * the same snapshot, and `snapshot()` throws before it can hand out a snapshot
 * the engine would reject — so every tampering fixture here lands on
 * `not-observed` instead. The branch is covered at **unit level only**, in
 * `tests/records.rs` (`fix1_an_unverified_ledger_is_never_read_as_evidence_of_an_absence`,
 * which drives both doubtful values through the kernel's door). This test asserts
 * that distinction rather than implying the acceptance layer exercises it.
 */
test('C2c not-verified is a unit-level branch, and this layer says so', async () => {
  const dir = scratch();
  openStore(dir);
  const answer = await put(dir, { changeId: 'durability-1' });
  assert.equal(answer.verdict, 'applied');
  assert.equal(answer.durability, 'verified',
    'a healthy store reports verified; not-verified is not produced here');
  assert.notEqual(answer.durability, 'not-verified');
});
