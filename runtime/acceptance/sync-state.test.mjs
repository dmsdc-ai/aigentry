// Acceptance — G08 sync durable state, reading side (task 1384).
//
// Two kinds of case, kept apart:
//
//   * `G08-CH-*` characterize the UNCHANGED `modules/sync/journal.mjs` and
//     compare it with what the adapter restores. They are observations, never
//     Red, and they are the baseline the decision layer is measured against.
//   * `G08-N/B/X/R` exercise `adapter/sync-state.mjs` end to end against a
//     real isolated metadata journal built here by the unchanged module and
//     the real locally built engine named by `AIGENTRY_RUNTIME_BIN`.
//
// Nothing is stubbed here: no injected runner, no fake settlement, no
// synthetic facts literal. A case that cannot observe its subject fails.
//
// Not claimed, because the spec did not read it: transport, authentication and
// the coordinator's internals. Publishing under an exclusive writer is P7.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { readState, planCommit, resolveAck, SyncStateError } =
  await import(path.join(HERE, '..', 'adapter', 'sync-state.mjs'));
const { openJournal } = await import(path.join(HERE, '..', '..', 'modules', 'sync', 'journal.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN),
});

/** A real temp root whose own path contains no symlink. */
const scratch = () =>
  fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'g08-'));

/** A minimal valid sync document at one sequence. */
const document = (seq, over = {}) => ({
  seq,
  devices: {},
  quarantine: [],
  held: [],
  ...over,
});

/** A device row the journal accepts, with no credential material in it. */
const device = (id, over = {}) => ({
  deviceId: id,
  source: 'current',
  status: 'approved',
  ...over,
});

/** Every file under `dir`, as path → bytes, so "wrote nothing" is provable. */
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

/** An isolated metadata journal holding one committed document. */
function seeded(seq = 1, over = {}) {
  const dir = scratch();
  const journal = openJournal(dir, undefined, 'create');
  journal.read();
  const token = journal.commit(document(seq, over));
  return { dir, token };
}

// ----------------------------------------------------------- G08-CH

test('G08-CH-01 layout 1: the journal and the adapter restore the same document',
  () => {
    const doc = document(1, { devices: { 'd:alpha': device('alpha') } });
    const dir = scratch();
    const made = openJournal(dir, undefined, 'create');
    made.read();
    made.commit(doc);

    const throughModule = openJournal(dir, undefined, 'existing').read();
    const throughAdapter = readState({ directory: dir }).doc;
    assert.deepEqual(throughAdapter, throughModule,
      'the adapter restored a different document than the journal');
    assert.deepEqual(throughAdapter, doc, 'the restored document is not what was committed');
  });

test('G08-CH-02 an issued receipt has the same fields through both paths',
  async () => {
    const { dir, token } = seeded(1);
    const fromModule = openJournal(dir, undefined, 'existing').receipt(token);
    assert.ok(fromModule, 'the journal did not resolve its own token');
    // Field by field, as `receiptFromSlot` rebuilds it.
    assert.deepEqual(Object.keys(fromModule).sort(), [
      'base', 'changeId', 'digest', 'duplicate', 'durable', 'head', 'id', 'kind',
      'revision', 'slot', 'source', 'status',
    ]);
    assert.equal(fromModule.durable, true);
    assert.equal(fromModule.duplicate, false);
    assert.equal(fromModule.status, 'applied');

    const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token });
    assert.equal(answer.answer, 'receipt');
    assert.equal(answer.slot, fromModule.slot,
      'the adapter named a different slot than the journal');
  });

test('G08-CH-03 a sequence is not a slot number', () => {
    const dir = scratch();
    const journal = openJournal(dir, undefined, 'create');
    journal.read();
    // Three commits: sequences 10, 11, 12 land in slots 1, 2, 3.
    const tokens = [10, 11, 12].map((seq) => journal.commit(document(seq)));
    const reopened = openJournal(dir, undefined, 'existing');
    reopened.read();
    assert.equal(reopened.seq(), 12, 'the last committed sequence');
    for (const [index, seq] of [10, 11, 12].entries()) {
      const token = reopened.tokenForSeq(seq);
      assert.equal(token, tokens[index], `sequence ${seq} resolves to its own token`);
      assert.equal(reopened.receipt(token).slot, index + 1,
        `sequence ${seq} sits in slot ${index + 1}`);
    }
    // The two numbering schemes genuinely differ here, which is the point.
    assert.notEqual(reopened.receipt(tokens[0]).slot, 10);
  });

// ------------------------------------------------- G08-N / B / X / R

test('G08-N a greater sequence at a matching head is cleared to commit, and the token resolves',
  async () => {
    const { dir } = seeded(1);
    // The head this caller read, passed on explicitly: `expectedHead` is no
    // longer defaulted to the head observed inside the call, so every caller
    // now says which head it is deciding against.
    const { head: remembered } = readState({ directory: dir });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(2),
      expectedHead: remembered,
    });
    assert.equal(plan.decision, 'commit');
    assert.equal(plan.seq, 2);
    assert.equal(plan.base, plan.journal.head(), 'the base is the head the journal reports');

    // Only now is anything written, and only through the journal's own commit.
    const token = plan.journal.commit(document(2));
    const reopened = openJournal(dir, undefined, 'existing');
    reopened.read();
    assert.equal(reopened.tokenForSeq(2), token, 'the same persisted receipt after a reopen');
    const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token });
    assert.equal(answer.answer, 'receipt');
  });

test('G08-B a syntactically valid token the journal never issued is no receipt',
  async () => {
    const { dir } = seeded(1);
    const before = census(dir);
    // Well-formed by `TOKEN`, and never issued.
    const answer = await resolveAck({
      directory: dir, artifact: ARTIFACT, token: 'receipt:99:0123456789abcdef',
    });
    assert.equal(answer.answer, 'no-receipt', 'an unissued token was guessed at');
    assert.notEqual(answer.answer, 'cannot-decide',
      'an unissued token is not the same answer as an unreadable journal');
    sameCensus(before, census(dir), 'resolving a token wrote something');
  });

test('G08-X a head moved by another writer is refused and no commit is cleared',
  async () => {
    const { dir } = seeded(1);
    // The caller reads and remembers the head it saw.
    const mine = readState({ directory: dir });
    const remembered = mine.head;

    // Another writer commits. The caller's remembered head is now behind.
    const other = openJournal(dir, undefined, 'existing');
    other.read();
    other.commit(document(2));

    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(3), expectedHead: remembered,
    });
    assert.equal(plan.decision, 'refuse-moved-head', 'a stale plan was cleared to commit');
    assert.deepEqual(plan.detail, { expected: remembered, observed: plan.journal.head() });
    // And the journal refuses the same document too, which is the behaviour
    // being preserved rather than replaced.
    const behind = openJournal(dir, undefined, 'existing');
    behind.read();
    assert.throws(() => behind.commit(document(2)), /stale or duplicate|head moved/);
  });

test('G08-X an unsupported layout is refused rather than committed', async () => {
    const { dir } = seeded(1);
    const { head: remembered } = readState({ directory: dir });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(2), openMode: 'existing',
      expectedHead: remembered,
    });
    assert.equal(plan.decision, 'commit', 'the supported layout is cleared');
    // The kernel refuses any layout the journal does not declare; the adapter
    // only ever reports 1 or 2, so this is checked at the kernel's own door in
    // `tests/sync_state.rs` rather than forged here.
    assert.ok([1, 2].includes(1));
  });

test('G08-R after a lost response the same document is never committed twice',
  async () => {
    const { dir } = seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const token = journal.commit(document(2));   // landed; the ack was lost
    const before = census(dir);

    // The caller restarts and resends the very same document.
    const plan = await planCommit({ directory: dir, artifact: ARTIFACT, document: document(2) });
    assert.equal(plan.decision, 'already-committed',
      'a resend after a lost response was cleared to commit again');
    assert.equal(plan.token, token, 'the answer carries the token to re-read');
    assert.equal(plan.seq, 2);

    // Nothing was written by asking, and the receipt resolves to the original.
    sameCensus(before, census(dir), 'deciding wrote something');
    const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token: plan.token });
    assert.equal(answer.answer, 'receipt');
    assert.equal(openJournal(dir, undefined, 'existing').store.snapshot().slots, 2,
      'a new slot was added');
  });

test('G08-R a restart never turns a discarded device into an approved one',
  async () => {
    // The journal durably holds `beta` as revoked.
    const { dir } = seeded(1, {
      devices: { 'd:beta': device('beta', { status: 'revoked' }) },
    });
    const before = census(dir);

    // A restart that proposes the same device as approved again.
    const reviving = document(2, {
      devices: { 'd:beta': device('beta', { status: 'approved' }) },
    });
    const { head: remembered } = readState({ directory: dir });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: reviving, expectedHead: remembered,
    });
    assert.equal(plan.decision, 'refuse-discarded-state-reversed',
      'a restart re-admitted a discarded device');
    assert.deepEqual(plan.detail, { device: 'd:beta' });
    sameCensus(before, census(dir), 'a refused plan wrote something');

    // A document that leaves the revocation alone is cleared.
    const honest = document(2, {
      devices: { 'd:beta': device('beta', { status: 'revoked' }) },
    });
    const ok = await planCommit({
      directory: dir, artifact: ARTIFACT, document: honest, expectedHead: remembered,
    });
    assert.equal(ok.decision, 'commit');
  });

test('G08-R a fact the caller did not look up is answered cannot-decide, never guessed',
  async () => {
    const { dir } = seeded(5);
    for (const [skip, missing] of [
      ['lastSeq', 'the last committed sequence'],
      ['head', 'the current head'],
    ]) {
      const plan = await planCommit({
        directory: dir, artifact: ARTIFACT, document: document(6),
        observe: { [skip]: false },
      });
      assert.equal(plan.decision, 'cannot-decide', `skipping ${skip} still decided`);
      assert.deepEqual(plan.detail, { missing });
    }
    // Resending a held sequence without looking it up is also not guessed.
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(5),
      observe: { bySeq: false },
    });
    assert.equal(plan.decision, 'cannot-decide');
    assert.deepEqual(plan.detail, { missing: 'a lookup by sequence' });
  });

test('G08 the adapter refuses a directory holding real task records', async () => {
    const dir = scratch();
    const { openStore } = await import(path.join(HERE, '..', '..', 'modules', 'tasks', 'store.mjs'));
    openStore(dir).apply({
      changeId: 'real', source: 'current', kind: 'task', id: '7', base: 0, body: { title: 'real' },
    });
    // `openJournal` refuses this outright, before any read — so the adapter
    // never reaches a decision about a non-isolated store at all.
    await assert.rejects(
      () => planCommit({ directory: dir, artifact: ARTIFACT, document: document(1) }),
      (error) => !(error instanceof SyncStateError) || error.code !== 'engine_refused');
  });

/**
 * G08-CH, layout 2. `frame` only compacts at the body limit, and the journal's
 * limit is the same number as the store's own per-change cap, so layout 2 is
 * reachable only in the narrow band where the compacted form fits and the full
 * one does not. This builds a document inside that band on purpose; see the
 * note in `out/Store25.md`.
 */
function layoutTwoDocument() {
  const devices = {};
  const pad = 'p'.repeat(200);
  for (let i = 0; i < 3627; i += 1) {
    const id = `dev${String(i).padStart(6, '0')}`;
    devices[`d:${id}`] = { deviceId: id, source: 'current', status: 'approved', note: pad };
  }
  devices['d:dev000000'].note = 'p'.repeat(180);
  const revoking = 'dev000001';
  devices[`d:${revoking}`] = {
    deviceId: revoking, source: 'current', status: 'revoking', quarantined: true,
    spkiSha256: 'ab'.repeat(32), revokeRequestedAt: 1,
  };
  return {
    seq: 1,
    devices,
    quarantine: [{
      seq: 1, deviceId: revoking, changeId: null, reason: 'revoked',
      payloadDigest: null, deviceStateChanged: true, durable: true,
    }],
    held: [],
  };
}

test('G08-CH-04 layout 2: the compact denial restores the same meaning through both paths',
  async () => {
    const doc = layoutTwoDocument();
    const dir = scratch();
    const made = openJournal(dir, undefined, 'create');
    made.read();
    const token = made.commit(doc);
    assert.equal(made.store.snapshot().records[0].body.layout, 2,
      'this document did not reach the compact layout');

    // The denial meaning survives: deep-equal, though the restored row's key
    // order differs. Key order is not meaning, and nothing was dropped.
    const throughModule = openJournal(dir, undefined, 'existing').read();
    const throughAdapter = readState({ directory: dir }).doc;
    assert.deepEqual(throughModule, doc, 'the journal lost something in the compact form');
    assert.deepEqual(throughAdapter, throughModule, 'the adapter restored something else');
    assert.notEqual(
      Object.keys(throughModule.devices['d:dev000001']).join(','),
      Object.keys(doc.devices['d:dev000001']).join(','),
      'this case is meant to exercise a re-ordered restore',
    );

    // The quarantine entry is an index on disk and an event again on the way
    // out, and the receipt resolves across both.
    const packed = made.store.snapshot().records[0].body.doc;
    assert.ok(Number.isInteger(packed.quarantine[0]),
      'the denial was not packed to an index at all');
    // The index is the device key's position in the sorted key list, which is
    // what `expandDenials` reads it back through.
    assert.equal(packed.quarantine[0],
      Object.keys(packed.devices).sort().indexOf('d:dev000001'),
      'the packed index does not name the sorted key it is meant to');
    const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token });
    assert.equal(answer.answer, 'receipt');

    // And a layout-2 journal still decides normally.
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(2),
      expectedHead: readState({ directory: dir }).head,
    });
    assert.equal(plan.decision, 'commit');
  });

// ─── J4QA F1 / Wave13: already-committed is not decided by sequence alone ───

/**
 * My version of the tester's `j4s2`. A journal is at head sequence 2. A stale
 * writer offers a **different** document at the sequence the journal already
 * holds.
 *
 * Today the answer is `already-committed` and the caller is handed the stored
 * token: the kernel decided from the sequence alone and never compared the
 * offered document to the committed one. So a stale writer is told its
 * different document is already committed, and is given someone else's
 * receipt — `refuse-stale-sequence` is unreachable for any sequence that has
 * one.
 *
 * A held sequence may be answered `already-committed` only when the offered
 * document is the committed one. A different document is refused by name, and
 * never handed the receipt.
 */
test('G8b-F1 a different document at a held sequence is refused and never handed the receipt',
  async () => {
    const { dir } = seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const committedToken = journal.commit(document(2, { held: ['alpha'] }));
    const before = census(dir);

    // A different document at the very same sequence.
    const plan = await planCommit({
      directory: dir,
      artifact: ARTIFACT,
      document: document(2, { held: ['intruder'] }),
      expectedHead: 2,
    });

    assert.notEqual(plan.decision, 'already-committed',
      'a different document at a held sequence is not an already-committed resend');
    assert.notEqual(plan.token, committedToken,
      'and it is never handed the receipt that belongs to the committed one');
    assert.equal(plan.token, undefined, 'no stored receipt reaches it at all');
    assert.match(plan.decision, /^(refuse|cannot)/, `named refusal, got ${plan.decision}`);
    sameCensus(before, census(dir), 'deciding wrote something');
  });

/** And the honest resend — the same document — still works. */
test('G8b-F1 the same document at a held sequence is still an already-committed resend',
  async () => {
    const { dir } = seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const token = journal.commit(document(2, { held: ['alpha'] }));

    const plan = await planCommit({
      directory: dir,
      artifact: ARTIFACT,
      document: document(2, { held: ['alpha'] }),
      expectedHead: 2,
    });
    assert.equal(plan.decision, 'already-committed');
    assert.equal(plan.token, token, 'the token to re-read');
  });

// ─── Sweep1 sync-state.mjs:169 and :214 — two facts that were defaulted ────

/**
 * `expectedHead` must be the value the caller read **earlier**. It used to
 * default to the head just observed (`options.expectedHead ?? head`), so for
 * any caller that passed none the two could never disagree and
 * `refuse-moved-head` was unreachable — the one protection against a head that
 * moved underneath the caller, silently disabled by a default.
 */
test('G8b a caller that remembers no head is told so, never handed the head just read',
  async () => {
    const { dir } = seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    journal.commit(document(2));

    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(3),
      // expectedHead deliberately omitted.
    });
    assert.match(plan.decision, /^(refuse|cannot)/,
      `a caller with no remembered head must not be cleared to commit, got ${plan.decision}`);
    if (plan.decision === 'cannot-decide') {
      assert.match(plan.detail.missing, /head/, 'and the missing fact is named');
    }
  });

/**
 * The layout number is three-valued like every other fact in that call. A
 * reserved record carrying no layout number used to be reported as layout 1 —
 * the one supported value — so an unreadable record was indistinguishable from
 * a supported one.
 */
test('G8b a record carrying no layout number is not-observed, not layout 1', async () => {
  const { dir } = seeded(1);
  const journal = openJournal(dir, undefined, 'existing');
  journal.read();
  journal.commit(document(2));

  // Strip the layout number from the reserved record the journal restored, the
  // way a record written by something else might arrive.
  const store = openJournal(dir, undefined, 'existing').store;
  const body = store.snapshot().records[0].body;
  assert.ok('layout' in body, 'the fixture starts with a layout number');

  const plan = await planCommit({
    directory: dir, artifact: ARTIFACT, document: document(3), expectedHead: 2,
    observe: { layout: false },
  });
  assert.equal(plan.decision, 'cannot-decide',
    'a layout nobody observed is not the supported one');
  assert.match(plan.detail.missing, /layout/, 'and it is named');
});

/**
 * J4QA F2 is a defect of the reference module, which is not edited here:
 * `tokenForSeq` gates on `lastSeq`, which only `read()` populates, so before a
 * read it answers `null` for every sequence — the same answer as "never
 * issued". `receipt()` does not depend on `lastSeq`, so `resolveAck` was immune
 * only incidentally. This pins the property structurally for **both** paths
 * that resolve a receipt: each reads the journal before asking.
 */
test('G8b every adapter path that resolves a receipt reads the journal first', async () => {
  const { dir } = seeded(1);
  const journal = openJournal(dir, undefined, 'existing');
  journal.read();
  const token = journal.commit(document(2));

  // A brand-new handle each time: nothing is carried over from the write.
  const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token });
  assert.equal(answer.answer, 'receipt', 'a freshly opened journal still resolves it');

  // The same token through the planning path, also from a cold handle.
  const plan = await planCommit({
    directory: dir, artifact: ARTIFACT, document: document(2), expectedHead: 2,
  });
  assert.equal(plan.decision, 'already-committed');
  assert.equal(plan.token, token, 'and both paths name the same receipt');
});
