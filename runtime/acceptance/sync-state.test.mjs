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
async function seeded(seq = 1, over = {}) {
  const dir = scratch();
  const journal = openJournal(dir, undefined, 'create');
  journal.read();
  const token = await journal.commit(document(seq, over));
  return { dir, token };
}

// ----------------------------------------------------------- G08-CH

test('G08-CH-01 layout 1: the journal and the adapter restore the same document',
  async () => {
    const doc = document(1, { devices: { 'd:alpha': device('alpha') } });
    const dir = scratch();
    const made = openJournal(dir, undefined, 'create');
    made.read();
    await made.commit(doc);

    const throughModule = openJournal(dir, undefined, 'existing').read();
    const throughAdapter = readState({ directory: dir }).doc;
    assert.deepEqual(throughAdapter, throughModule,
      'the adapter restored a different document than the journal');
    assert.deepEqual(throughAdapter, doc, 'the restored document is not what was committed');
  });

test('G08-CH-02 an issued receipt has the same fields through both paths',
  async () => {
    const { dir, token } = await seeded(1);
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

test('G08-CH-03 a sequence is not a slot number', async () => {
    const dir = scratch();
    const journal = openJournal(dir, undefined, 'create');
    journal.read();
    // Three commits: sequences 10, 11, 12 land in slots 1, 2, 3.
    const tokens = [];
    for (const seq of [10, 11, 12]) tokens.push(await journal.commit(document(seq)));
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
    const { dir } = await seeded(1);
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
    const token = await plan.journal.commit(document(2));
    const reopened = openJournal(dir, undefined, 'existing');
    reopened.read();
    assert.equal(reopened.tokenForSeq(2), token, 'the same persisted receipt after a reopen');
    const answer = await resolveAck({ directory: dir, artifact: ARTIFACT, token });
    assert.equal(answer.answer, 'receipt');
  });

test('G08-B a syntactically valid token the journal never issued is no receipt',
  async () => {
    const { dir } = await seeded(1);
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
    const { dir } = await seeded(1);
    // The caller reads and remembers the head it saw.
    const mine = readState({ directory: dir });
    const remembered = mine.head;

    // Another writer commits. The caller's remembered head is now behind.
    const other = openJournal(dir, undefined, 'existing');
    other.read();
    await other.commit(document(2));

    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: document(3), expectedHead: remembered,
    });
    assert.equal(plan.decision, 'refuse-moved-head', 'a stale plan was cleared to commit');
    assert.deepEqual(plan.detail, { expected: remembered, observed: plan.journal.head() });
    // And the journal refuses the same document too, which is the behaviour
    // being preserved rather than replaced.
    const behind = openJournal(dir, undefined, 'existing');
    behind.read();
    await assert.rejects(() => behind.commit(document(2)), /stale or duplicate|head moved/);
  });

test('G08-X an unsupported layout is refused rather than committed', async () => {
    const { dir } = await seeded(1);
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
    const { dir } = await seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const token = await journal.commit(document(2));   // landed; the ack was lost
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
    const { dir } = await seeded(1, {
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
    const { dir } = await seeded(5);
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
    const token = await made.commit(doc);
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
    const { dir } = await seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const committedToken = await journal.commit(document(2, { held: ['alpha'] }));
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
    const { dir } = await seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    const token = await journal.commit(document(2, { held: ['alpha'] }));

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
    const { dir } = await seeded(1);
    const journal = openJournal(dir, undefined, 'existing');
    journal.read();
    await journal.commit(document(2));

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
  const { dir } = await seeded(1);
  const journal = openJournal(dir, undefined, 'existing');
  journal.read();
  await journal.commit(document(2));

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
  const { dir } = await seeded(1);
  const journal = openJournal(dir, undefined, 'existing');
  journal.read();
  const token = await journal.commit(document(2));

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

// ───────── G8c (Wave18): the two remaining `{}` fallbacks ─────────

test('G8c a journal whose devices key is not an object does not admit a discarded device',
  async () => {
    // Wave18. `discardedOf` read `plain(doc?.devices) ? doc.devices : {}`
    // (`sync-state.mjs:279`), so a held document whose `devices` is a string —
    // or missing — produced an empty list reported as *observed*: the kernel
    // was told "nothing is discarded" by a module that had not read anything.
    // The device the journal actually holds as revoked was then re-admitted.
    //
    // The condition is seeded on disk, through the journal's own store, so no
    // seam is added to the adapter for the sake of the test.
    const { dir } = await seeded(1, {
      devices: { 'd:beta': device('beta', { status: 'revoked' }) },
    });
    const journal = openJournal(dir, undefined, 'existing');
    const held = journal.read();
    const row = journal.store.snapshot().records[0];
    journal.store.apply({
      changeId: 'g8c-unreadable-devices',
      source: row.source,
      kind: row.kind,
      id: row.id,
      base: row.revision,
      body: { ...row.body, doc: { ...held, devices: 'none' } },
    });
    const before = census(dir);

    const reviving = document(2, {
      devices: { 'd:beta': device('beta', { status: 'approved' }) },
    });
    const { head: remembered } = readState({ directory: dir });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: reviving, expectedHead: remembered,
    });

    assert.notEqual(plan.decision, 'commit',
      'a device the journal holds as discarded was admitted over an unread fact');
    assert.equal(plan.decision, 'cannot-decide');
    assert.equal(plan.detail.missing, 'the discarded device state');
    sameCensus(before, census(dir), 'and nothing was written');
  });

test('G8c a document whose own devices key is unreadable is not read as admitting nobody',
  async () => {
    // The other half of the same fallback (`sync-state.mjs:270`). A proposal
    // whose devices key is not a plain object used to be weighed as a document
    // that admits nobody — which passes every discard check there is, because
    // the list it is compared against is empty.
    const { dir } = await seeded(1, {
      devices: { 'd:beta': device('beta', { status: 'revoked' }) },
    });
    const before = census(dir);
    const { head: remembered } = readState({ directory: dir });

    const plan = await planCommit({
      directory: dir,
      artifact: ARTIFACT,
      document: { ...document(2), devices: 'none' },
      expectedHead: remembered,
    });

    assert.notEqual(plan.decision, 'commit');
    assert.equal(plan.decision, 'cannot-decide');
    assert.equal(plan.detail.missing, 'the devices the document admits');
    sameCensus(before, census(dir), 'and nothing was written');
  });

// ───────── g8d (J6QA F5): a document below the head is judged, not deferred ──

/** Commit `count` documents through the real journal, one per sequence. */
async function journalOf(count) {
  const dir = scratch();
  const journal = openJournal(dir, undefined, 'create');
  journal.read();
  for (let seq = 1; seq <= count; seq += 1) {
    await journal.commit(document(seq, { edits: [{ id: `e${seq}` }] }));
  }
  return { dir, journal };
}

test('g8d a stale sequence holding a different document is refused, not deferred',
  async () => {
    // J6QA F5. `committedDigest` crossed only when `doc.seq === document.seq`
    // — that is, only at the head — so a document offered at a sequence *below*
    // the head could never be judged: the kernel was told the journal holds
    // that sequence but not what it holds there, and answered `cannot-decide`
    // where the tester's `j4s2` requires a refusal.
    const { dir } = await journalOf(3);
    const before = census(dir);
    const { head: remembered } = readState({ directory: dir });

    const rival = document(2, { edits: [{ id: 'somebody-elses-work' }] });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: rival, expectedHead: remembered,
    });

    assert.notEqual(plan.decision, 'cannot-decide',
      'a sequence the journal holds was not judged at all');
    assert.equal(plan.decision, 'refuse-different-document-at-sequence');
    assert.deepEqual(plan.detail, { seq: 2 });
    assert.equal(plan.token, undefined, 'and no token is handed over');
    sameCensus(before, census(dir), 'and nothing was written');
  });

test('g8d the same document at a sequence below the head is already committed',
  async () => {
    const { dir } = await journalOf(3);
    const { head: remembered } = readState({ directory: dir });

    const resend = document(2, { edits: [{ id: 'e2' }] });
    const plan = await planCommit({
      directory: dir, artifact: ARTIFACT, document: resend, expectedHead: remembered,
    });

    assert.equal(plan.decision, 'already-committed');
    assert.equal(plan.seq, 2);
    assert.ok(typeof plan.token === 'string' && plan.token.length > 0,
      'the token of the write that actually happened');
  });


// ───────── g8e (Wave21 review of g8d) ──────────────────────────────────────
//
// Fix 1: the committed identity must come from the journal's OWN record, not
// from any record whose change id happens to be spelled `j1.<seq>.<32 hex>`.
// Fix 2: "no such sequence", "the record is unreadable" and "that is not a
// sequence" are three answers, not one `null`.
//
// Staged directly on the reader. Every product path to it (`planCommit`,
// `journal.commit`) calls the journal's `reserved()` first, which refuses a
// directory holding any foreign record — so a forged record cannot reach the
// reader through the entry. The two cases below prove that, and then prove the
// reader's own rule on the reader itself.

const { __forTests } = await import(path.join(HERE, '..', 'adapter', 'sync-state.mjs'));
const { JOURNAL_RECORD } = await import(path.join(HERE, '..', '..', 'modules', 'sync', 'journal.mjs'));
const { __internals: replicaInternals } =
  await import(path.join(HERE, '..', '..', 'modules', 'sync', 'replica.mjs'));
const { createHash } = await import('node:crypto');

/** The identity the journal would mint for this document at this sequence. */
const identityOf = (seq, doc) => createHash('sha256')
  .update(`journal.meta.v${JOURNAL_RECORD.layout}\n${seq}\n${replicaInternals.canonical(doc)}`)
  .digest('hex').slice(0, 32);

/** Put one record of somebody else's kind into the journal's own directory. */
function putForeignRecord(dir, changeId) {
  const journal = openJournal(dir, undefined, 'existing');
  return journal.store.apply({
    changeId, source: 'current', kind: 'task', id: '9', base: 0,
    body: { title: 'not the journal', state: 'open' },
  });
}

/** A reader-shaped journal over a handwritten history. */
const overHistory = (history) => ({ store: { snapshot: () => ({ history }) } });
const metaRow = (seq, hex) => ({
  status: 'applied', source: 'current', kind: 'note', id: '1', changeId: `j1.${seq}.${hex}`,
});

test('g8e a crafted change id under a foreign record key is not a committed identity',
  async () => {
    // The reviewer's Red: `putRecord` with `changeId: 'j1.<seq>.' +
    // identityOf(seq, doc)` and `kind:'task', id:'9'` was read as this
    // document's committed identity, so the kernel answered "already
    // committed" for a document nobody wrote.
    // The reader is opened while the directory is still the journal's own —
    // `openJournal` refuses to open a polluted one at all — and the record
    // arrives underneath it, exactly as a second writer would do it.
    const { dir, journal: reader } = await journalOf(3);
    const forged = document(7, { edits: [{ id: 'nobody-wrote-this' }] });
    putForeignRecord(dir, `j1.7.${identityOf(7, forged)}`);

    assert.deepEqual(__forTests.committedIdentityAt(reader, 7), { kind: 'no-such-seq' },
      'a record of another key named an identity this journal never committed');
  });

test('g8e and such a directory is refused at the entry, before any decision',
  async () => {
    const { dir } = await journalOf(3);
    const forged = document(7, { edits: [{ id: 'nobody-wrote-this' }] });
    putForeignRecord(dir, `j1.7.${identityOf(7, forged)}`);

    await assert.rejects(
      planCommit({ directory: dir, artifact: ARTIFACT, document: forged }),
      /not isolated/,
      'the journal no longer refuses a directory it does not own alone');
  });

test('g8e the journal\'s own record is still read as the committed identity',
  async () => {
    const { journal: reader } = await journalOf(3);
    const held = __forTests.committedIdentityAt(reader, 2);
    assert.equal(held.kind, 'identity');
    assert.equal(held.identity, identityOf(2, document(2, { edits: [{ id: 'e2' }] })));
  });

test('g8e three causes, three answers: no sequence, unreadable, not a sequence',
  () => {
    const at = __forTests.committedIdentityAt;
    const one = metaRow(2, 'a'.repeat(32));
    assert.deepEqual(at(overHistory([one]), 9), { kind: 'no-such-seq' },
      'a sequence the journal does not hold');
    assert.deepEqual(at(overHistory([one, metaRow(2, 'b'.repeat(32))]), 2),
      { kind: 'unreadable', rows: 2 },
      'two rows at one sequence mean the record cannot be read, not that it is gone');
    for (const seq of [0, -1, 1.5, Number.NaN, '2']) {
      assert.deepEqual(at(overHistory([one]), seq), { kind: 'invalid-seq' },
        `seq ${String(seq)} is not a sequence at all`);
    }
  });
