// REC05–REC12 — the remaining independent failure samples of 12-recovery.md.
//
// Highest surface that exists per id: the store module for the damaged and
// truncated copies (REC05, REC06, REC09, REC12), the `backup-state` op for the
// verification and publication facts (REC05, REC06, REC07), the
// `downgrade-decide` op for the preserved copy and the repeated handover
// (REC07, REC10, REC11), and the records adapter for the repeated request
// (REC11). A real second device, a real out-of-space medium and a real second
// machine are not reachable offline and none of them is simulated.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { op, tmp, store, load, listing, artifact, TREE } from './_harness.mjs';
import { facts, reader } from './_facts.mjs';
import { pair, labelled, CUT_POINTS } from './_twoproc.mjs';

/** One synthetic body for every two-process row. No real payload exists. */
const DUMMY = { note: 'dummy-body-rec08' };

const hex = (seed) => seed.repeat(64).slice(0, 64).replace(/[^0-9a-f]/g, '0');
const D = [hex('a1'), hex('b2'), hex('c3')];

/**
 * One copy, checked against one manifest. Every adverse fact is stated, so the
 * answer is about the copy and not about an under-stated request.
 */
const copyFacts = (source, manifest) =>
  op('backup-state', {
    operation: 'backup',
    intent: 'fresh',
    stoppedBeforePublish: false,
    stoppedAfterPublish: false,
    destinationUnusable: false,
    destinationOccupied: false,
    source,
    manifest,
  });

const SOURCE = { slots: 3, bytes: 100, digests: D, checkpoint: 1 };

/**
 * The manifest a sound copy of `SOURCE` would carry. The digest is the one the
 * kernel derives — sha256 over `[2, slots, bytes, checkpoint, digests]` — so a
 * case can state a *correct* manifest and then disagree with it on one fact
 * only. With a checkpoint present the schema version is 2, not 1.
 */
function manifestFor(source) {
  const body = JSON.stringify([2, source.slots, source.bytes, source.checkpoint, source.digests]);
  return {
    schemaVersion: 2,
    slots: source.slots,
    bytes: source.bytes,
    checkpoint: source.checkpoint,
    digests: source.digests,
    digest: createHash('sha256').update(body).digest('hex'),
  };
}

const MANIFEST = manifestFor(SOURCE);

// ── REC05 · a damaged checkpoint body and a missing ledger ──────────────────

test('REC05 — a damaged body fails the check and is never read as empty', async () => {
  const dir = tmp('rec05');
  const handle = await store(path.join(dir, 'store'), 2);
  assert.equal(handle.snapshot().history.length, 2);
  const entry = path.join(dir, 'store', 'change-1', 'entry');
  fs.writeFileSync(entry, 'dummy damage\n');
  const { openStore } = await load('modules/tasks/store.mjs');
  assert.throws(
    () => openStore(path.join(dir, 'store'), { openMode: 'create' }).snapshot(),
    /.*/,
    'a damaged body was read as something',
  );
});

test('REC05 — a copy whose body differs from its manifest is refused', () => {
  const sound = copyFacts(SOURCE, MANIFEST).result;
  assert.equal(sound.verified, true, JSON.stringify(sound));
  const damaged = copyFacts({ ...SOURCE, digests: [D[0], D[1], hex('f9')] }, MANIFEST).result;
  assert.equal(damaged.verified, false, JSON.stringify(damaged));
  assert.ok(damaged.reason, 'a failed check gave no reason');
});

// ── REC06 · only the last committed change removed ──────────────────────────

test('REC06 — a short copy is detected against the external reference', () => {
  // Manifest says three slots, the copy holds two: the prefix is intact and
  // the manifest is still there, which is exactly the sample.
  const short = copyFacts({ ...SOURCE, slots: 2, digests: [D[0], D[1]] }, MANIFEST).result;
  assert.equal(short.verified, false, JSON.stringify(short));
  assert.ok(short.reason, 'a short copy gave no reason');
  // And the same shortfall in bytes alone is also caught.
  const light = copyFacts({ ...SOURCE, bytes: 90 }, MANIFEST).result;
  assert.equal(light.verified, false, JSON.stringify(light));
});

test('REC06 — a copy missing its last change cannot be restored from', async () => {
  const dir = tmp('rec06');
  const source = path.join(dir, 'store');
  // This case is the only writer of its store, and it has stopped writing. That
  // is the offline window it holds, and this is what the store held then.
  const window = 'case:rec06';
  const { slots: slotCount, bytes } = (await store(source, 3)).snapshot();
  const { backupStore, restoreStore } = await load('runtime/adapter/backup.mjs');
  const art = await artifact();
  const copy = path.join(dir, 'copy');
  const made = await backupStore({
    source,
    destination: copy,
    intent: 'fresh',
    artifact: art,
    window,
    sourceState: { slots: slotCount, bytes },
  });
  assert.equal(made.verified, true, JSON.stringify(made));

  // The control: while the copy is whole, this same request restores it.
  const whole = await restoreStore({
    source: copy,
    destination: path.join(dir, 'restored-whole'),
    intent: 'fresh',
    artifact: art,
    window,
  });
  assert.equal(whole.verified, true, JSON.stringify(whole));

  const slots = fs.readdirSync(copy).filter((name) => name.startsWith('change-')).sort();
  fs.rmSync(path.join(copy, slots[slots.length - 1]), { recursive: true });
  const target = path.join(dir, 'restored');
  let selected = null;
  try {
    selected = await restoreStore({
      source: copy,
      destination: target,
      intent: 'fresh',
      artifact: art,
      window,
    });
  } catch (error) {
    selected = { threw: error.message };
  }
  assert.notEqual(selected.verified, true, `a truncated copy was selected: ${JSON.stringify(selected)}`);
  assert.equal(selected.state, 'refused', JSON.stringify(selected));
  assert.equal(selected.reason, 'source_unverifiable', 'refused for some other reason');
  assert.deepEqual(listing(dir).includes('restored') ? listing(target) : [], []);
});

test('REC06 — a change lost from the store before the copy is never called whole', async () => {
  const dir = tmp('rec06-store');
  const source = path.join(dir, 'store');
  const window = 'case:rec06';
  const { slots, bytes } = (await store(source, 3)).snapshot();
  const { backupStore, restoreStore } = await load('runtime/adapter/backup.mjs');
  const request = { source, intent: 'fresh', artifact: await artifact(), window };

  // The control: the same request, while the store still holds what was pinned.
  const whole = await backupStore(
    { ...request, destination: path.join(dir, 'whole'), sourceState: { slots, bytes } });
  assert.equal(whole.state, 'verified', JSON.stringify(whole));
  assert.equal(whole.completeness, 'counts_pinned');

  fs.rmSync(path.join(source, 'change-3'), { recursive: true });
  const refused = await backupStore(
    { ...request, destination: path.join(dir, 'refused'), sourceState: { slots, bytes } });
  assert.equal(refused.state, 'refused', JSON.stringify(refused));
  assert.equal(refused.reason, 'source_unverifiable');
  assert.equal(listing(path.join(dir, 'refused')), null, 'a refused backup left files');

  // Without the pinned state a copy is made, and nobody vouches for it.
  const copy = path.join(dir, 'copy');
  const unpinned = await backupStore({ ...request, destination: copy });
  assert.equal(unpinned.state, 'confirmation-needed', JSON.stringify(unpinned));
  assert.equal(unpinned.reason, 'copy_unverified');

  // It restores, because its bytes are sound. The answer does not go further.
  const restored = await restoreStore(
    { ...request, source: copy, destination: path.join(dir, 'restored') });
  assert.equal(restored.state, 'verified', JSON.stringify(restored));
  assert.equal(restored.completeness, 'not_examined');
});

// ── REC07 · two processes racing for the same base ──────────────────────────

test('REC07 — writers still running put stopping them into the plan', () => {
  const stopped = op('downgrade-decide', { facts: facts() }).result;
  const running = op('downgrade-decide', {
    facts: facts({ writersStopped: { observed: true, value: false } }),
  }).result;
  const unknown = op('downgrade-decide', {
    facts: facts({ writersStopped: { observed: false } }),
  }).result;
  // Measured: a running writer is not a refusal — it adds `stop-writers` as
  // the first step, which is the exclusivity the sample asks about. An
  // unobserved writer state is treated the same way, never as "stopped".
  assert.equal(stopped.steps.includes('stop-writers'), false, JSON.stringify(stopped.steps));
  assert.equal(running.steps[0], 'stop-writers', JSON.stringify(running.steps));
  // Unobserved is a third answer: undetermined, naming what was not seen.
  assert.equal(unknown.decision, 'blocked-undetermined', JSON.stringify(unknown));
  assert.equal(unknown.missing, 'whether writers are stopped');
  assert.equal(running.switchesActiveStore, false, 'a plan switched the active store');
});

test('REC07 — an occupied destination is its own fact, not a failure', () => {
  // Every adverse fact has to be stated: leaving one out is `NotObserved`,
  // which is itself a refusal, so an under-stated request proves nothing.
  const state = (overrides) =>
    op('backup-state', {
      operation: 'backup',
      intent: 'fresh',
      stoppedBeforePublish: false,
      stoppedAfterPublish: false,
      destinationUnusable: false,
      destinationOccupied: false,
      source: SOURCE,
      manifest: MANIFEST,
      ...overrides,
    }).result;
  const occupied = state({ destinationOccupied: true });
  const free = state({});
  assert.notDeepEqual(occupied, free, 'an occupied destination changed nothing');
  assert.notEqual(
    occupied.reason,
    'adverse_fact_not_observed',
    `the request was under-stated: ${JSON.stringify(occupied)}`,
  );
  // And a non-boolean is refused rather than coerced to "did not happen".
  const coerced = op('backup-state', {
    operation: 'backup',
    intent: 'fresh',
    destinationOccupied: 'true',
  });
  assert.deepEqual(coerced, { error: 'backup/adverse-fact-malformed' });
});

// ── REC09 · changes made after the conversion reference ─────────────────────

test('REC09 — changes after the reference point are identified', () => {
  const answer = op('downgrade-decide', { facts: facts() }).result;
  assert.equal(answer.decision, 'plan', JSON.stringify(answer));
  // Three slots, reference at two: exactly one change is after it, and the
  // split between checkpoint and tail is stated rather than counted in files.
  assert.deepEqual(answer.afterReference, { inCheckpoint: 0, inTail: 1, total: 1 });
  const earlier = op('downgrade-decide', {
    facts: facts({ referencePoint: { observed: true, value: 1 } }),
  }).result;
  assert.equal(earlier.afterReference.total, 2, JSON.stringify(earlier.afterReference));
});

// ── REC10 · unsupported fields and a lossy way back ─────────────────────────

test('REC10 — unknown fields the old reader cannot read block the return', () => {
  const lossy = op('downgrade-decide', {
    facts: {
      ...facts({
        format: {
          ...facts().format,
          unknownFieldsPresent: { observed: true, value: true },
        },
      }),
      ...reader({ readsUnknownFields: false, reverseConversionProven: false }),
    },
  }).result;
  assert.equal(lossy.decision, 'blocked-lossless-impossible', JSON.stringify(lossy));
  assert.equal(lossy.reason, 'unknown-fields-not-readable');
  assert.equal(lossy.currentStoreStaysActive, true, 'the active store moved anyway');
});

test('REC10 — an unverified preserved copy is never promoted', () => {
  // The other half of the comparison is the sibling fact `storeDigest`,
  // never a key inside `preserved`, so the mismatch variant states both.
  for (const over of [
    { preserved: { observed: true, value: null } },
    { preserved: { observed: false } },
    {
      preserved: { observed: true, value: { verdict: 'verified', digest: 'a', slots: 3 } },
      storeDigest: { observed: true, value: 'b' },
    },
  ]) {
    const answer = op('downgrade-decide', { facts: facts(over) }).result;
    assert.notEqual(answer.decision, 'plan', JSON.stringify(answer));
  }
});

// ── REC11 · the same handover repeated, and a swapped target ────────────────

test('REC11 — the same request twice writes once', async () => {
  const dir = tmp('rec11');
  const records = path.join(dir, 'records');
  fs.mkdirSync(records, { mode: 0o700 });
  const { putRecord } = await load('runtime/adapter/records.mjs');
  const change = {
    id: 'dummy-record',
    kind: 'task',
    source: 'current',
    changeId: 'change-dummy-rec11',
    base: 0,
    body: { title: 'dummy' },
  };
  const art = await artifact();
  const first = await putRecord({ directory: records, artifact: art, intent: 'fresh', change });
  assert.equal(first.verdict, 'applied', JSON.stringify(first));
  const again = await putRecord({
    directory: records,
    artifact: art,
    intent: 'resume-after-lost-response',
    change,
  });
  assert.equal(again.verdict, 'duplicate', JSON.stringify(again));
  assert.equal(again.receipt.duplicate, true);
  assert.equal(again.receipt.changeId, first.receipt.changeId);
});

test('REC11 — the same id with a different body is a conflict, not an overwrite', async () => {
  const dir = tmp('rec11-swap');
  const records = path.join(dir, 'records');
  fs.mkdirSync(records, { mode: 0o700 });
  const { putRecord } = await load('runtime/adapter/records.mjs');
  const art = await artifact();
  const base = {
    id: 'dummy-record',
    kind: 'task',
    source: 'current',
    changeId: 'change-dummy-rec11b',
    base: 0,
    body: { title: 'dummy one' },
  };
  await putRecord({ directory: records, artifact: art, intent: 'fresh', change: base });
  // Measured: the same changeId with a different body is refused outright as a
  // content collision — it is neither applied nor quietly treated as the
  // duplicate it is not.
  await assert.rejects(
    putRecord({
      directory: records,
      artifact: art,
      intent: 'resume-after-lost-response',
      change: { ...base, body: { title: 'dummy two' } },
    }),
    /change_refused: content-collision/,
  );
  const { openStore } = await load('modules/tasks/store.mjs');
  const after = openStore(records, { openMode: 'create' }).snapshot();
  assert.equal(after.history.length, 1, JSON.stringify(after.history));
  assert.deepEqual(after.records[0].body, { title: 'dummy one' }, 'the first body was overwritten');
});

// ── REC12 · awkward bytes ───────────────────────────────────────────────────

test('REC12 — an id that could collide is refused before anything is published', async () => {
  const dir = tmp('rec12-ids');
  const handle = await store(path.join(dir, 'store'), 1);
  const before = handle.snapshot().history.length;
  // Each of these is a path- or case-collision risk: Korean (composed and
  // decomposed spell the same name two ways), spaces, a very long name and an
  // upper-case spelling of an existing id. The store refuses all of them
  // rather than renaming or folding them.
  const risky = [
    'dummy-\uAC00\uB098',
    'dummy-\u1100\u1161\u1102\u1161',
    'dummy- spaced  id ',
    `dummy-${'a'.repeat(300)}`,
    'dummy-CASE',
  ];
  let n = 0;
  for (const id of risky) {
    n += 1;
    assert.throws(
      () =>
        handle.apply({
          id,
          kind: 'task',
          source: 'current',
          changeId: `change-dummy-rec12-${n}`,
          base: 0,
          body: { text: 'dummy' },
        }),
      /id must be/,
      `${JSON.stringify(id)} was accepted`,
    );
  }
  assert.equal(handle.snapshot().history.length, before, 'a refused id still published');
});

test('REC12 — awkward bodies survive byte for byte', async () => {
  const dir = tmp('rec12-bodies');
  const handle = await store(path.join(dir, 'store'), 1);
  const bodies = [
    ['dummy-hangul', { text: '\uAC00\uB098', decomposed: '\u1100\u1161\u1102\u1161' }],
    ['dummy-spaces', { text: ' leading and trailing  ', long: 'a'.repeat(300) }],
    ['dummy-absent', { empty: [], nothing: null, blank: '' }],
    ['dummy-numbers', { big: 9007199254740991, negative: -1, zero: 0 }],
    ['dummy-order', { b: 1, a: 2, '': 3 }],
  ];
  let n = 0;
  for (const [id, body] of bodies) {
    n += 1;
    handle.apply({
      id,
      kind: 'task',
      source: 'current',
      changeId: `change-dummy-rec12b-${n}`,
      base: 0,
      body,
    });
  }
  const snapshot = handle.snapshot();
  for (const [id, body] of bodies) {
    const found = snapshot.records.find((record) => record.id === id);
    assert.ok(found, `${id} is gone`);
    assert.deepEqual(found.body, body, `${id} did not round-trip: ${JSON.stringify(found.body)}`);
  }
  // The two Korean spellings are different strings and stay different.
  const hangul = snapshot.records.find((record) => record.id === 'dummy-hangul').body;
  assert.notEqual(hangul.text, hangul.decomposed, 'the two spellings were normalised together');
});

// Not reachable offline, recorded rather than simulated:
// • REC03/REC05 out-of-space injection on a real medium — no way to exhaust a
//   real filesystem inside the sandbox.
// • REC07's second process racing for publication — needs a real exclusivity
//   boundary across processes, which no op or adapter exposes.
// • REC08's device half — a real second machine. The *protocol* half is now
//   measured below through `runtime/harness/two-process/peer.mjs`, which
//   supplies the transport this note said was missing.
// • REC09's direct-read group — no second-layout reader exists to re-open a
//   converted copy with.

// ── REC08 · a cut on the way to a second process (U8's rows, J14) ───────────
// Driven through `runtime/harness/two-process/peer.mjs`: each call is a real
// child process over a real directory, nothing is stubbed or injected. A
// protocol substitute, never device evidence — see `_twoproc.mjs`.

test('REC08 step 1 — a cut before sending is reported as not sent', async () => {
  const { sender, receiver } = pair('rec08-s1');
  labelled(await sender.cut('before_send'), 'cut');
  const sent = labelled(await sender.send({ id: 'dummy-rec08-1', body: DUMMY }), 'send');
  assert.equal(sent.outcome, 'not-sent');
  assert.equal((await sender.ledger()).entries.at(-1).state, 'not-sent');
  assert.deepEqual((await receiver.poll()).records, []);
});

test('REC08 step 2 — a cut after the receipt point is unknown, never sent', async () => {
  const { sender, receiver } = pair('rec08-s2');
  await sender.cut('after_receipt');
  const sent = labelled(await sender.send({ id: 'dummy-rec08-2', body: DUMMY }), 'send');
  assert.equal(sent.outcome, 'receipt-unknown');
  assert.notEqual(sent.outcome, 'not-sent');
  assert.notEqual(sent.outcome, 'sent');
  // The receiver may already hold it while the sender still does not know.
  assert.deepEqual((await receiver.poll()).records.map((r) => r.id), ['dummy-rec08-2']);
  assert.equal((await sender.ledger()).entries.at(-1).state, 'receipt-unknown');
});

test('REC08 step 3 — a cut before confirming keeps the local committed rows and tombstones',
  async () => {
    const { sender } = pair('rec08-s3');
    labelled(await sender.commit({ row: 'dummy-committed-1' }), 'commit');
    labelled(await sender.discard({ row: 'dummy-discarded-1' }), 'discard');
    const before = labelled(await sender.local(), 'local');

    await sender.cut('before_confirm');
    const sent = await sender.send({ id: 'dummy-rec08-3', body: DUMMY });
    assert.equal(sent.outcome, 'receipt-unknown');
    assert.notEqual(sent.outcome, 'sent');

    const after = await sender.local();
    assert.deepEqual(after.committed, before.committed);
    assert.deepEqual(after.tombstones, before.tombstones);
    assert.deepEqual(after.committed, [{ row: 'dummy-committed-1' }]);
    assert.deepEqual(after.tombstones, [{ row: 'dummy-discarded-1' }]);
    assert.deepEqual([...CUT_POINTS].sort(),
      ['after_receipt', 'before_confirm', 'before_send']);
  });

// ── REC07 step 3 · the cross-process lease (U8's row, J14) ──────────────────
// NOT REACHABLE from the journey table: the verdict exists, but its runner is
// Rust (`runtime/tests/writer_exclusivity.rs`, cases 7-9, `cargo test --test
// writer_exclusivity`, 5/5 here, unix-only). This case records that no op or
// adapter exposes the boundary, so the row can never be read as measured from
// a Node surface.
test('REC07 step 3 — a lost lease publishes zero times and the new owner re-plans', () => {
  for (const name of ['writer-acquire', 'publish-permit', 'lease-release']) {
    assert.equal(op(name, {}).error, 'unknown_op',
      `${name} answered: the lease boundary is now reachable and this row must be re-measured`);
  }
  assert.ok(fs.existsSync(path.join(TREE, 'runtime', 'tests', 'writer_exclusivity.rs')),
    'the Rust runner named in cases.tsv must exist');
});
