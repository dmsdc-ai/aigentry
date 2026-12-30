// REC01–REC04 — independent failure injections during backup, conversion,
// out-of-space and lost-response.
//
// Surfaces used: the `backup` adapter and the `backup-state` op (REC01, REC03),
// the `downgrade-decide` op (REC02), and the `records` adapter (REC04). All
// four run against synthetic stores in temporary directories.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { load, artifact, store, tmp, listing, op } from './_harness.mjs';
import { pair, labelled } from './_twoproc.mjs';

const { backupStore, restoreStore } = await load('runtime/adapter/backup.mjs');
const { putRecord } = await load('runtime/adapter/records.mjs');
const ART = await artifact();

/** Fingerprint every file under a directory, so "unchanged" is bytes. */
function snapshotOf(dir) {
  const out = {};
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, entry.name);
      if (entry.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

/** The offline window each case holds: it is the only writer of its own store. */
const WINDOW = 'case:recovery';

/** The window, and what the store held when the case stopped writing to it. */
function held(handle) {
  const { slots, bytes } = handle.snapshot();
  return { window: WINDOW, sourceState: { slots, bytes } };
}

// ── REC01 · interrupted after the first copy and before the final manifest ──

test('REC01 — an incomplete backup leaves the source unchanged and is not selectable', async () => {
  const root = tmp('rec01');
  const source = path.join(root, 'source');
  const offline = held(await store(source, 2));
  const before = snapshotOf(source);

  const dest = path.join(root, 'copy');
  const made = await backupStore({
    source,
    destination: dest,
    intent: 'fresh',
    artifact: ART,
    ...offline,
  });
  assert.equal(made.verified, true, JSON.stringify(made));
  assert.deepEqual(snapshotOf(source), before, 'the backup changed the source');

  // The control: while the copy is whole, this same request restores it. So the
  // refusal below is about the missing change and nothing else.
  const whole = await restoreStore({
    source: dest,
    destination: path.join(root, 'from-complete'),
    intent: 'fresh',
    artifact: ART,
    window: WINDOW,
  });
  assert.equal(whole.verified, true, JSON.stringify(whole));

  // The injection: the run stopped after the first slot was copied and before
  // the last one, so the copy is short a committed change. (Deleting the
  // manifest is *not* this injection — the manifest is re-derived from the
  // slots, so a copy without one still verifies; measured, not assumed.)
  const slots = fs
    .readdirSync(dest, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('change-'))
    .map((e) => e.name)
    .sort();
  assert.ok(slots.length >= 2, `the copy has slots to truncate: ${slots}`);
  fs.rmSync(path.join(dest, slots[slots.length - 1]), { recursive: true });

  // "Not selectable" means it cannot be **restored from** — that is the act of
  // choosing a backup. (Making a *new* backup of the damaged directory is a
  // different question: it verifies, because a store short one slot is still
  // an internally sound store of fewer records. Measured, not assumed.)
  let answer = null;
  let caught = null;
  try {
    answer = await restoreStore({
      source: dest,
      destination: path.join(root, 'from-incomplete'),
      intent: 'fresh',
      artifact: ART,
      window: WINDOW,
    });
  } catch (error) {
    caught = error;
  }
  const text = JSON.stringify(answer ?? { error: String(caught) });
  assert.equal(/"verified"\s*:\s*true/.test(text), false, `an incomplete copy verified: ${text}`);
  assert.equal(answer?.state, 'refused', text);
  assert.equal(answer.reason, 'source_unverifiable', 'refused for some other reason');
  assert.equal(listing(path.join(root, 'from-incomplete')), null, 'a refused restore left files');
  assert.deepEqual(snapshotOf(source), before, 'the source changed while being re-read');
});

test('REC01 repeat — a second run makes one new complete copy and leaves the first alone', async () => {
  const root = tmp('rec01-repeat');
  const source = path.join(root, 'source');
  const offline = held(await store(source, 2));

  const first = await backupStore({
    source,
    destination: path.join(root, 'copy-1'),
    intent: 'fresh',
    artifact: ART,
    ...offline,
  });
  assert.equal(first.verified, true, JSON.stringify(first));
  const firstBytes = snapshotOf(path.join(root, 'copy-1'));

  const second = await backupStore({
    source,
    destination: path.join(root, 'copy-2'),
    intent: 'fresh',
    artifact: ART,
    ...offline,
  });
  assert.equal(second.verified, true, JSON.stringify(second));
  assert.equal(second.digest, first.digest, 'two copies of one state must agree');
  assert.deepEqual(snapshotOf(path.join(root, 'copy-1')), firstBytes, 'the earlier copy changed');
});

// ── REC02 · killed mid-conversion and just before the progress record ───────

test('REC02 — a conversion with no explicit choice yields no plan', () => {
  const facts = (overrides = {}) => ({
    format: {
      layout: { observed: true, value: 2 },
      checkpointThrough: { observed: true, value: 1 },
      slots: { observed: true, value: 3 },
      deltaPresent: { observed: true, value: false },
      unknownFieldsPresent: { observed: true, value: false },
    },
    target: {
      observed: true,
      value: {
        layouts: [1, 2],
        readsCheckpoints: true,
        readsDelta: true,
        readsUnknownFields: true,
        reverseConversionProven: true,
      },
    },
    referencePoint: { observed: true, value: 2 },
    preserved: {
      observed: true,
      value: {
        verdict: 'verified',
        digest: 'digest-dummy',
        slots: 3,
      },
    },
    // `storeDigest` is a required three-state fact of its own; a key
    // this reader does not find at all is malformed, not unobserved.
    storeDigest: { observed: true, value: 'digest-dummy' },
    writersStopped: { observed: true, value: true },
    explicitChoice: { observed: true, value: true },
    cancelled: { observed: true, value: false },
    ...overrides,
  });

  // The control: everything observed, a plan comes back.
  const planned = op('downgrade-decide', { facts: facts() });
  assert.ok(planned.result, JSON.stringify(planned));
  assert.equal(planned.result.switchesActiveStore, false, 'a plan is not a switch');

  // Injection: the process died before the choice was recorded.
  const unchosen = op('downgrade-decide', {
    facts: facts({ explicitChoice: { observed: false } }),
  });
  assert.ok(unchosen.result, JSON.stringify(unchosen));
  assert.notEqual(unchosen.result.decision, 'plan', JSON.stringify(unchosen.result));

  // Injection: writers were never confirmed stopped.
  const running = op('downgrade-decide', {
    facts: facts({ writersStopped: { observed: false } }),
  });
  assert.notEqual(running.result.decision, 'plan', JSON.stringify(running.result));
});

test('REC02 — a cancelled conversion is never exposed as complete', () => {
  const answer = op('downgrade-decide', {
    facts: {
      format: {
        layout: { observed: true, value: 2 },
        checkpointThrough: { observed: true, value: 1 },
        slots: { observed: true, value: 3 },
        deltaPresent: { observed: true, value: false },
        unknownFieldsPresent: { observed: true, value: false },
      },
      target: {
        observed: true,
        value: {
          layouts: [1, 2],
          readsCheckpoints: true,
          readsDelta: true,
          readsUnknownFields: true,
          reverseConversionProven: true,
        },
      },
      referencePoint: { observed: true, value: 2 },
      preserved: { observed: true, value: null },
      storeDigest: { observed: true, value: 'digest-dummy' },
      writersStopped: { observed: true, value: true },
      explicitChoice: { observed: true, value: true },
      cancelled: { observed: true, value: true },
    },
  });
  assert.ok(answer.result, JSON.stringify(answer));
  assert.equal(answer.result.decision, 'cancelled', JSON.stringify(answer.result));
  // A cancelled decision reports the store it left alone rather than a switch
  // field; either way, nothing may say the active store moved.
  assert.notEqual(answer.result.switchesActiveStore, true, JSON.stringify(answer.result));
  assert.equal(answer.result.currentStoreStaysActive, true, JSON.stringify(answer.result));
});

// ── REC03 · out of space at three points ────────────────────────────────────

test('REC03 — an unwritable destination names the failed step and issues no receipt', async () => {
  const root = tmp('rec03');
  const source = path.join(root, 'source');
  const offline = held(await store(source, 2));
  const before = snapshotOf(source);

  // The control: the same request succeeds where the parent can be written.
  const open = await backupStore({
    source,
    destination: path.join(root, 'open'),
    intent: 'fresh',
    artifact: ART,
    ...offline,
  });
  assert.equal(open.verified, true, JSON.stringify(open));

  // Nearest reachable stand-in for "no space": the destination's parent cannot
  // be written. A real ENOSPC needs a full filesystem, which is not reachable
  // offline — this is recorded as an unwritable-destination injection, not as
  // an out-of-space one.
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked, { mode: 0o500 });

  let answer = null;
  let caught = null;
  try {
    answer = await backupStore({
      source,
      destination: path.join(locked, 'copy'),
      intent: 'fresh',
      artifact: ART,
      ...offline,
    });
  } catch (error) {
    caught = error;
  }
  const text = JSON.stringify(answer ?? { error: String(caught), code: caught?.code });
  assert.equal(/"verified"\s*:\s*true/.test(text), false, `a failed copy verified: ${text}`);
  assert.equal(answer?.state, 'refused', text);
  assert.equal(answer.reason, 'destination_unusable', 'the failed step is not named');
  assert.deepEqual(snapshotOf(source), before, 'the source changed on a failed backup');
  // The last committed state is still readable.
  const { openStore } = await load('modules/tasks/store.mjs');
  assert.equal(openStore(source).snapshot().records.length > 0, true, 'the source is unreadable');
  fs.chmodSync(locked, 0o700);
});

// ── REC04 · only the response is lost ───────────────────────────────────────

test('REC04 — a lost response is reconciled by receipt, with zero extra writes', async () => {
  const root = tmp('rec04');
  const target = path.join(root, 'store');
  await store(target, 1);

  const change = (body) => ({
    id: 'dummy-record',
    kind: 'task',
    source: 'current',
    changeId: 'change-dummy-lost',
    base: 1,
    body,
  });

  const first = await putRecord({
    directory: target,
    artifact: ART,
    intent: 'fresh',
    change: change({ title: 'dummy' }),
  });
  assert.equal(first.verdict, 'applied', JSON.stringify(first));
  const afterFirst = listing(target);

  // The client never saw that answer and repeats the same logical id.
  const again = await putRecord({
    directory: target,
    artifact: ART,
    intent: 'resume-after-lost-response',
    change: change({ title: 'dummy' }),
  });
  assert.equal(again.verdict, 'duplicate', JSON.stringify(again));
  assert.equal(again.receipt.digest, first.receipt.digest, 'a different receipt came back');
  assert.deepEqual(listing(target), afterFirst, 'the repeat wrote again');

  // A different body under the same id is a conflict, never a merge.
  await assert.rejects(
    () =>
      putRecord({
        directory: target,
        artifact: ART,
        intent: 'resume-after-lost-response',
        change: change({ title: 'different' }),
      }),
    'a different body under one id must not be accepted',
  );
  assert.deepEqual(listing(target), afterFirst, 'the conflicting body landed');
});

// Not reachable offline, not simulated:
//   * a genuine ENOSPC at each of the three REC03 points — missing: a
//     filesystem that can be filled (or an injectable allocator); the
//     unwritable-destination case above covers the "failed step named, no
//     receipt" half only;
//   * REC04's "after the sync commit" point — the device half still needs a
//     real second machine; the transport half is measured below through
//     `runtime/harness/two-process/peer.mjs`.

// ── REC04 step 3 · the same logical id, re-sent after a cut (U8's row, J14) ──
// The transport half of REC04, driven through
// `runtime/harness/two-process/peer.mjs` — real child processes over a real
// directory. A protocol substitute, never device evidence.

test('REC04 step 3 — the same logical id re-sent after a cut adds zero writes', async () => {
  const { sender } = pair('rec04-s3');
  const first = await sender.send({ id: 'dummy-rec04-3', body: { note: 'dummy-body-rec04' } });
  assert.equal(first.outcome, 'sent');

  const fingerprint = (await sender.fingerprint()).fingerprint;
  const rows = (await sender.ledger()).entries.length;

  const again = labelled(
    await sender.send({ id: 'dummy-rec04-3', body: { note: 'dummy-body-rec04' } }),
    'send again',
  );
  assert.equal(again.writes, 0, 'a re-send of the same id must add no write');
  assert.equal(again.duplicate, true);
  assert.equal(again.outcome, 'sent');
  assert.equal((await sender.fingerprint()).fingerprint, fingerprint);
  assert.equal((await sender.ledger()).entries.length, rows);
});
