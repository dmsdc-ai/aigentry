// acceptance/downgrade-plan.test.mjs — G07 first half, against the real
// `modules/tasks/store.mjs` and `modules/recovery/backup.mjs` on synthetic,
// owner-only stores under this build's temp root.
//
// `G07-CH` is a characterization: there is no existing downgrade feature
// (`G.md:159` says exactly that), so the substitute baseline the spec names is
// used instead — an existing backup's original and its restored state — and
// what is pinned is what those modules already preserve. Those cases are
// expected to pass from the first run; they record behaviour rather than
// demand it.
//
// Nothing here converts anything, switches an active store, or writes to a
// store it did not itself create.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { openStore } = await import(path.join(HERE, '..', '..', 'modules', 'tasks', 'store.mjs'));
const { backup, restore } =
  await import(path.join(HERE, '..', '..', 'modules', 'recovery', 'backup.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));
const {
  readFormat, preserveCurrentState, verifyPreservedCopy, planDowngrade,
  present, absent, unobserved, DowngradeError,
} = await import(path.join(HERE, '..', 'adapter', 'downgrade-plan.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN),
});

/** A real temp root whose own path contains no symlink. */
function workspace(name) {
  return fs.mkdtempSync(
    path.join(fs.realpathSync.native(process.env.TMPDIR ?? os.tmpdir()), `g07-${name}-`),
  );
}

/** A change the store accepts, with a distinct body per revision. */
function change(n, extra = {}) {
  return {
    changeId: `change-${n}`,
    source: 'current',
    kind: 'task',
    id: String(n),
    base: 0,
    body: { title: `task ${n}`, ...extra },
  };
}

/**
 * A store with `before` applied changes, then a compaction, then `after` more.
 * `compact()` takes no argument — it always covers slots 1..next-2 — so the
 * checkpoint boundary is produced by *when* it is called, not by asking for a
 * slot. That is the real shape a downgrade has to reason about.
 */
function seeded(root, { before = 0, compact = false, after = 0, conflict = false } = {}) {
  const handle = openStore(root);
  let n = 0;
  for (let i = 0; i < before; i += 1) handle.apply(change((n += 1)));
  if (compact) handle.compact();
  for (let i = 0; i < after; i += 1) handle.apply(change((n += 1)));
  if (conflict) {
    // A second change over the same record from a base that is no longer the
    // head: the store keeps it as a conflict in its own slot.
    handle.apply({ ...change(1), changeId: 'change-conflict', body: { title: 'rival' } });
  }
  return handle;
}

/**
 * Every slot entry's bytes, so "the original bytes" can be compared exactly.
 * Read synchronously and hashed here rather than through `digestFile`, which
 * is async — comparing its promises would compare nothing at all.
 */
function slotBytes(root) {
  const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return Object.fromEntries(
    fs.readdirSync(root).sort().map((name) => {
      const full = path.join(root, name);
      if (!fs.statSync(full).isDirectory()) return [name, hash(full)];
      return [name, Object.fromEntries(
        fs.readdirSync(full).sort().map((child) => [child, hash(path.join(full, child))]),
      )];
    }),
  );
}

// ── G07-CH: characterization, against the substitute baseline ─────────────

test('G07-CH-01 a preserved copy holds the latest records, conflicts and history', () => {
  const root = workspace('ch1');
  const store = path.join(root, 'store');
  const handle = seeded(store, { before: 6, compact: true, after: 3, conflict: true });
  const original = handle.snapshot();

  const copy = backup(store, path.join(root, 'copy'));
  assert.equal(copy.verified, true, 'the module verifies its own copy');

  // Restored into a third place; neither the store nor the copy is touched.
  const back = restore(copy.dest, path.join(root, 'back'));
  const restored = openStore(back.dest, { openMode: 'existing' }).snapshot();

  assert.deepEqual(restored.records, original.records, 'the latest records survive');
  assert.deepEqual(restored.conflicts, original.conflicts, 'and so do the conflicts');
  assert.deepEqual(restored.history, original.history, 'and the whole history');
  assert.equal(restored.checkpoint, original.checkpoint, 'including where the checkpoint ends');
  assert.ok(original.conflicts.length > 0 && original.checkpoint > 0, 'the fixture has both');
});

test('G07-CH-02 the original bytes are preserved, byte for byte', () => {
  const root = workspace('ch2');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3, conflict: true });
  const before = slotBytes(store);

  const copy = backup(store, path.join(root, 'copy'));
  const back = restore(copy.dest, path.join(root, 'back'));

  assert.deepEqual(slotBytes(store), before, 'the source is unchanged by being copied');
  const restored = slotBytes(back.dest);
  for (const [name, value] of Object.entries(before)) {
    assert.deepEqual(restored[name], value, `${name} came back identical`);
  }
});

test('G07-CH-03 the format facts the adapter reads match the module', () => {
  const root = workspace('ch3');
  const store = path.join(root, 'store');
  const handle = seeded(store, { before: 6, compact: true, after: 3 });
  const state = handle.snapshot();
  const format = readFormat(store);

  assert.deepEqual(format.layout, present(state.schemaVersion));
  assert.deepEqual(format.slots, present(state.slots));
  assert.deepEqual(format.checkpointThrough, present(state.checkpoint));
  assert.equal(state.slots, 9, 'nine slots');
  assert.equal(state.checkpoint, 5, 'compacting after six covers slots 1..5');
});

test('G07-CH-04 a store with no checkpoint reports absent, not unobserved', () => {
  const root = workspace('ch4');
  const store = path.join(root, 'store');
  seeded(store, { before: 3 });
  const format = readFormat(store);
  assert.deepEqual(format.checkpointThrough, absent(), 'observed, and there is none');
  assert.notDeepEqual(format.checkpointThrough, unobserved(), 'which is a different answer');
});

// ── G07-N / B / X / R end to end, through the real modules and the engine ──

test('G07-N a stated capability and a verified copy yield a separate candidate', async () => {
  const root = workspace('n');
  const store = path.join(root, 'store');
  const handle = seeded(store, { before: 6, compact: true, after: 3 });
  const before = slotBytes(store);

  const { preserved } = preserveCurrentState(store, path.join(root, 'copy'));
  const answer = await planDowngrade({
    artifact: ARTIFACT,
    format: readFormat(store),
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(handle.snapshot().slots),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });

  assert.equal(answer.decision, 'plan');
  assert.equal(answer.switchesActiveStore, false);
  assert.equal(answer.applied, false, 'a plan is not an action');
  assert.ok(answer.steps.includes('build-separate-candidate'));
  assert.ok(answer.steps.includes('await-approved-switch-device-not-built'));
  assert.notEqual(answer.candidate, answer.preservedReference);
  assert.deepEqual(slotBytes(store), before, 'and the original is untouched');
});

test('G07-B the later records are the checkpointed ones plus the tail', async () => {
  const root = workspace('b');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3 });
  const format = readFormat(store);
  assert.deepEqual(format.checkpointThrough, present(5));

  const { preserved } = preserveCurrentState(store, path.join(root, 'copy'));
  const answer = await planDowngrade({
    artifact: ARTIFACT,
    format,
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(2),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });

  assert.equal(answer.decision, 'plan');
  // Slots 3..5 were folded into the checkpoint; 6..9 are still the tail.
  assert.deepEqual(answer.afterReference, { total: 7, inCheckpoint: 3, inTail: 4 });
  assert.ok(
    answer.afterReference.total > answer.afterReference.inTail,
    'the physical tail alone is never reported as the whole of them',
  );
});

test('G07-B a format nobody read blocks as undetermined', async () => {
  const root = workspace('b2');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3 });
  const { preserved } = preserveCurrentState(store, path.join(root, 'copy'));
  const answer = await planDowngrade({
    artifact: ARTIFACT,
    // The format is simply not supplied: nothing is defaulted on its behalf.
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(2),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });
  assert.equal(answer.decision, 'blocked-undetermined');
  assert.equal(answer.currentStoreStaysActive, true);
  assert.ok(typeof answer.missing === 'string' && answer.missing.length > 0);
});

test('G07-X a reader without checkpoints is blocked and the store stays active', async () => {
  const root = workspace('x');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3 });
  const before = slotBytes(store);
  const format = readFormat(store);
  const { preserved } = preserveCurrentState(store, path.join(root, 'copy'));

  const blocked = await planDowngrade({
    artifact: ARTIFACT,
    format,
    target: present({
      layouts: [1], readsCheckpoints: false, readsDelta: false,
      readsUnknownFields: false, reverseConversionProven: false,
    }),
    referencePoint: present(9),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });
  assert.equal(blocked.decision, 'blocked-lossless-impossible');
  assert.equal(blocked.reason, 'checkpoint-not-readable');
  assert.equal(blocked.currentStoreStaysActive, true);

  // And with no capability data at all, it is undetermined rather than refused:
  // the two are different, and the spec says this data is not in the inputs.
  const unknown = await planDowngrade({
    artifact: ARTIFACT,
    format,
    referencePoint: present(9),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });
  assert.equal(unknown.decision, 'blocked-undetermined');

  assert.deepEqual(slotBytes(store), before, 'nothing was renamed, deleted or renumbered');
  const still = openStore(store, { openMode: 'existing' }).snapshot();
  assert.equal(still.checkpoint, 5, 'the checkpoint is still a checkpoint');
  assert.equal(still.slots, 9);
});

test('G07-R a cancel before the switch leaves both the store and the copy as they were', async () => {
  const root = workspace('r');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3 });
  const format = readFormat(store);
  const { preserved, dest } = preserveCurrentState(store, path.join(root, 'copy'));
  const storeBefore = slotBytes(store);
  const copyBefore = slotBytes(dest);

  const answer = await planDowngrade({
    artifact: ARTIFACT,
    format,
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(2),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(true),
  });

  assert.equal(answer.decision, 'cancelled');
  assert.equal(answer.currentStoreStaysActive, true);
  assert.equal(answer.preservedCopyUnchanged, true);
  assert.deepEqual(slotBytes(store), storeBefore, 'the active store is exactly as it was');
  assert.deepEqual(slotBytes(dest), copyBefore, 'and so is the preserved copy');
});

test('G07 a past reference point is never taken without the explicit choice', async () => {
  const root = workspace('choice');
  const store = path.join(root, 'store');
  seeded(store, { before: 6, compact: true, after: 3 });
  const format = readFormat(store);
  const { preserved } = preserveCurrentState(store, path.join(root, 'copy'));
  const base = {
    artifact: ARTIFACT,
    format,
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(2),
    preserved,
    writersStopped: present(true),
    cancelled: present(false),
  };
  const silent = await planDowngrade({ ...base, explicitChoice: present(false) });
  assert.equal(silent.decision, 'blocked-needs-explicit-choice');
  assert.equal(silent.currentStoreStaysActive, true);

  const unasked = await planDowngrade({ ...base });
  assert.equal(unasked.decision, 'blocked-undetermined', 'and nobody asking is not a "no"');
});

test('G07 a preserved copy that fails verification blocks, and is reported as absent', async () => {
  const root = workspace('copyfail');
  const store = path.join(root, 'store');
  seeded(store, { before: 3 });
  // A destination that already exists is refused by the backup module, so no
  // copy is published and the adapter reports that there is none.
  fs.mkdirSync(path.join(root, 'taken'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'taken', 'occupied'), 'x', { mode: 0o600 });
  const { preserved, dest } = preserveCurrentState(store, path.join(root, 'taken'));
  assert.deepEqual(preserved, absent(), 'observed, and there is no copy');
  assert.equal(dest, null);

  const answer = await planDowngrade({
    artifact: ARTIFACT,
    format: readFormat(store),
    target: present({
      layouts: [1], readsCheckpoints: true, readsDelta: true,
      readsUnknownFields: true, reverseConversionProven: false,
    }),
    referencePoint: present(3),
    preserved,
    writersStopped: present(true),
    explicitChoice: present(true),
    cancelled: present(false),
  });
  assert.equal(answer.decision, 'blocked-lossless-impossible');
  assert.equal(answer.reason, 'preserved-copy-not-verified');
});

test('G07 the adapter never creates the store it was asked to read', () => {
  const root = workspace('absent');
  const missing = path.join(root, 'not-a-store');
  assert.throws(() => readFormat(missing));
  assert.equal(fs.existsSync(missing), false, 'and it is still not there');
});

test('G07 a verified copy re-checked through the module reports verified', () => {
  const root = workspace('verify');
  const store = path.join(root, 'store');
  const handle = seeded(store, { before: 4 });
  const { dest } = preserveCurrentState(store, path.join(root, 'copy'));
  const slots = handle.snapshot().slots;
  const checked = verifyPreservedCopy(dest, path.join(root, 'back'), slots);
  assert.equal(checked.value.verdict, 'verified');
  assert.equal(checked.value.matches, true);
  assert.equal(checked.value.slots, slots);
});
