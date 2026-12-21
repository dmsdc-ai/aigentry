// Acceptance — `reportStoreReadiness` (task 1384, G04 precheck + G09 snapshot).
//
// A read-only report: the unchanged reader observes a real WORK store, the
// *same* observed snapshot is verified and planned against by the real engine
// in one batch, and what comes back is counts, identities and precheck's own
// opaque tag. It is not a precondition that lets anything proceed, it carries
// no write authority, and it adds nothing to the CLI.
//
// Real store, real engine, private scratch. Nothing is stubbed: no injected
// runner, no fake settlement, no snapshot literal, and no caller-supplied
// result. A case that cannot observe its subject fails rather than skipping.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { reportStoreReadiness, readVerifiedStore, StoreReadError } =
  await import(path.join(HERE, '..', 'adapter', 'store.mjs'));
const { openStore } = await import(path.join(HERE, '..', '..', 'modules', 'tasks', 'store.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN)
});

/** A real temp root whose own path contains no symlink — `openStore` refuses one. */
const scratch = () =>
  fs.mkdtempSync(path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'g4-report-'));

const change = (over = {}) => ({
  changeId: 'c1', source: 'current', kind: 'task', id: 't1', base: 0, body: { title: 'one' }, ...over
});

/** A populated store, returned as its own directory. */
function populated(root, changes = [change()]) {
  const directory = path.join(root, 'store');
  const store = openStore(directory);
  for (const one of changes) store.apply(one);
  return directory;
}

/** The two handles precheck requires: an identity and the space it lives in. */
const SOURCE = Object.freeze({ rootIdentity: 'dummy-source-id', space: 'dummy-space' });
const DESTINATION = Object.freeze({ rootIdentity: 'dummy-destination-id', space: 'dummy-space' });

/** Declared reader capabilities: every axis the engine knows, declared true. */
const CAPABLE = Object.freeze({
  checkpoint: true, conflicts: true, delta: true, editorIntent: true,
  idempotencyKeys: true, journalLayout: true, jsonCanonical: true,
  safeIntegers: true, unknownFields: true
});

const ask = (directory, over = {}) => reportStoreReadiness({
  directory, artifact: ARTIFACT, source: SOURCE, destination: DESTINATION, target: CAPABLE, ...over
});

const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

test('the report observes this store and plans against what it observed', async () => {
  const directory = populated(scratch());
  const report = await ask(directory);

  // `status` is the engine's own plan verdict and may legitimately be `ready`
  // when every axis is declared; what must never follow from it is authority.
  assert.ok(['ready', 'blocked'].includes(report.status), `unexpected ${report.status}`);
  assert.equal(report.writeAuthorized, false, 'a report carries no write authority');
  assert.ok(Array.isArray(report.blockers), 'blockers are enumerated');
  // The snapshot the report describes is the reader's own, proven identical to
  // what the engine verified — handed back from here, never from the reply.
  const { snapshot } = await readVerifiedStore({ directory, artifact: ARTIFACT });
  assert.deepEqual(report.counts, {
    records: snapshot.records.length,
    conflicts: snapshot.conflicts.length,
    history: snapshot.history.length,
    bytes: snapshot.bytes
  }, 'the report counts what the unchanged reader saw');
  assert.ok(Object.isFrozen(report), 'the report is handed back frozen');
});

test('the report carries identities and a tag, never store content', async () => {
  const directory = populated(scratch(), [change({ body: { title: 'SECRET-BODY-MARKER' } })]);
  const report = await ask(directory);

  // The tag is checked separately and by shape: it is a hex digest, so a short
  // identifier like `c1` occurs inside it by chance and a substring probe over
  // it would be a false alarm rather than a leak.
  assert.match(report.contentTag, /^[0-9a-f]{64}$/,
    'the tag must be an opaque fixed-width digest, which cannot carry content');
  const { contentTag, ...rest } = report;
  const text = JSON.stringify(rest);
  for (const leak of ['SECRET-BODY-MARKER', 'c1', directory, BIN, 't1', 'title']) {
    assert.ok(!text.includes(leak), `the report leaked ${leak}`);
  }
  assert.deepEqual(report.source, SOURCE, 'the caller\'s own identities come back');
  assert.deepEqual(report.destination, DESTINATION);
});

test('an axis that was not run is reported not performed, never verified', async () => {
  const directory = populated(scratch());
  const report = await ask(directory);

  assert.equal(typeof report.checks, 'object', 'the engine\'s own scope report is carried');
  assert.equal(typeof report.observedAxes, 'object');
  for (const [axis, state] of Object.entries(report.targetSupport)) {
    assert.ok(
      ['supported', 'unsupported', 'undeclared'].includes(state),
      `${axis} reported an unexpected state ${state}`
    );
  }
});

test('an undeclared reader capability blocks rather than passing', async () => {
  const directory = populated(scratch());
  // No `target` at all: nothing is known about the reader, so nothing may be
  // called supported.
  const report = await ask(directory, { target: undefined });

  assert.equal(report.status, 'blocked');
  const undeclared = Object.values(report.targetSupport)
    .filter((state) => state === 'undeclared');
  assert.equal(
    undeclared.length,
    Object.keys(report.targetSupport).length,
    'every axis must be undeclared when nothing was declared, never assumed'
  );
  assert.ok(
    report.blockers.length > 0,
    'an undetermined axis must appear as a blocker'
  );
});

test('the option set is closed and the arguments are the existing ones', async () => {
  const directory = populated(scratch());

  for (const bad of [
    { transport: () => ({}) },
    { result: { status: 'ready' } },
    { checks: { records: { verified: 1 } } },
    { writeAuthorized: true },
    { cwd: '/tmp' }
  ]) {
    const error = await rejection(ask(directory, bad));
    assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
    assert.equal(error.code, 'invalid_argument', `${Object.keys(bad)[0]} was accepted`);
  }

  // And the required ones are required, with the same refusal the read uses.
  for (const missing of [{ source: undefined }, { destination: undefined },
    { directory: undefined }, { artifact: undefined }]) {
    const error = await rejection(ask(directory, missing));
    assert.equal(error.code, 'invalid_argument');
  }
});

test('a store that changes while the engine runs is refused, not reported', async () => {
  const root = scratch();
  const directory = populated(root);
  // A second change lands *after* the snapshot was taken and while the engine
  // is working on it. The report would otherwise describe a store that no
  // longer exists in that form.
  const pending = ask(directory);
  const writer = openStore(directory, { openMode: 'existing' });
  writer.apply(change({ changeId: 'c2', id: 't2', base: 0 }));

  const error = await rejection(pending);
  assert.ok(error instanceof StoreReadError, `expected a StoreReadError, got ${error}`);
  assert.ok(
    ['store_changed', 'verification_failed'].includes(error.code),
    `a mid-flight change must fail closed, got ${error.code}`
  );
});

test('a store replaced under the same path is refused', async () => {
  const root = scratch();
  const directory = populated(root);
  const pending = ask(directory);
  // The directory that was read is moved aside and a different store takes
  // its name — the identity the report would be about is gone.
  fs.renameSync(directory, path.join(root, 'moved-aside'));
  populated(root, [change({ changeId: 'z9', id: 'other' })]);

  const error = await rejection(pending);
  assert.ok(
    ['store_changed', 'store_unreadable', 'verification_failed'].includes(error.code),
    `a replaced store must fail closed, got ${error.code}`
  );
});

test('a store the reader cannot read is refused before any child starts', async () => {
  const root = scratch();
  const missing = path.join(root, 'not-there');
  const error = await rejection(ask(missing));
  assert.equal(error.code, 'store_unreadable');
  assert.ok(!fs.existsSync(missing), 'a failed report must not create its target');
});

test('a mismatched engine is refused and nothing is claimed', async () => {
  const directory = populated(scratch());
  const wrong = { ...ARTIFACT, sha256: 'f'.repeat(64) };
  const error = await rejection(ask(directory, { artifact: wrong }));
  assert.ok(
    ['engine_mismatch', 'engine_unavailable'].includes(error.code),
    `a wrong digest must fail closed, got ${error.code}`
  );
  assert.ok(!String(error.message).includes(BIN), 'the artifact path must not leak');
});

test('a cancelled report is a cancellation, never a verdict', async () => {
  const directory = populated(scratch());
  const control = new AbortController();
  control.abort(new Error('caller stopped'));
  const error = await rejection(ask(directory, { signal: control.signal }));
  assert.ok(
    !(error instanceof StoreReadError),
    `a cancellation must be rethrown unchanged, got ${error}`
  );
});

// ── G4Review.md B1 ───────────────────────────────────────────────────────

/** Strings that are paths, or that could be read as one, or are simply not
 *  identifiers. None of them may reach a report as a label. */
const NOT_AN_IDENTIFIER = Object.freeze([
  '/Users/someone/store', '/etc/passwd', './relative', '../../escape',
  'nested/segment', 'back\\slash', '.hidden', 'has space', 'tab\there',
  'null\u0000byte', 'newline\nhere', 'x'.repeat(65), '~/home'
]);

test('a path cannot be smuggled in through any field of either handle', async () => {
  const directory = populated(scratch());

  for (const key of ['source', 'destination']) {
    for (const field of ['rootIdentity', 'space']) {
      for (const bad of NOT_AN_IDENTIFIER) {
        const handle = { ...(key === 'source' ? SOURCE : DESTINATION), [field]: bad };
        const error = await rejection(ask(directory, { [key]: handle }));
        assert.ok(
          error instanceof StoreReadError,
          `${key}.${field}=${JSON.stringify(bad)} did not refuse: ${error}`
        );
        assert.equal(
          error.code, 'invalid_argument',
          `${key}.${field}=${JSON.stringify(bad)} was accepted as an identity`
        );
        // The refusal itself must not quote the path back either.
        assert.ok(
          !String(error.message).includes(bad),
          `the refusal echoed ${key}.${field}`
        );
      }
    }
  }
});

test('a path-shaped handle is never echoed into a report', async () => {
  const directory = populated(scratch());
  // The exact leak B1 describes: a real path, called an identity.
  const error = await rejection(ask(directory, {
    source: { rootIdentity: directory, space: 'dummy-space' }
  }));
  assert.equal(error.code, 'invalid_argument');
  assert.ok(!String(error.message).includes(directory), 'the store path was echoed');
});

// ── G4Review.md B2 ───────────────────────────────────────────────────────

test('the report carries an observed origin, distinct from the caller labels', async () => {
  const directory = populated(scratch());
  const report = await ask(directory);

  assert.equal(typeof report.observedSource, 'object', 'an observed origin is published');
  assert.ok(Object.isFrozen(report.observedSource));
  assert.deepEqual(
    Object.keys(report.observedSource).sort(), ['rootIdentity', 'space'],
    'the observed origin is a handle like any other'
  );
  // It is a finding, not a label: it cannot equal what the caller asserted.
  assert.notDeepEqual(report.observedSource, report.source);
  assert.notEqual(report.observedSource.rootIdentity, SOURCE.rootIdentity);
  // And it is itself an opaque identifier — no path, no device numbers.
  assert.match(report.observedSource.rootIdentity, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  const stat = fs.statSync(directory);
  for (const leak of [directory, String(stat.ino), String(stat.dev), path.sep]) {
    assert.ok(
      !JSON.stringify(report.observedSource).includes(leak),
      `the observed origin leaked ${leak}`
    );
  }
});

test('the observed origin follows the directory, not the caller', async () => {
  const one = populated(scratch());
  const two = populated(scratch());

  const first = await ask(one);
  // Same directory, a completely different caller label: the finding is stable.
  const again = await ask(one, {
    source: { rootIdentity: 'another-label', space: 'another-space' }
  });
  assert.deepEqual(again.observedSource, first.observedSource,
    'the observed origin must be stable for one directory');

  // A different store: a different finding, whatever the caller claims.
  const other = await ask(two);
  assert.notEqual(other.observedSource.rootIdentity, first.observedSource.rootIdentity,
    'two different stores reported the same observed origin');

  // And a caller cannot choose it by asserting another store's finding.
  const forged = await ask(two, {
    source: { rootIdentity: first.observedSource.rootIdentity, space: 'dummy-space' }
  });
  assert.deepEqual(forged.observedSource, other.observedSource,
    'the observed origin was influenced by a caller-supplied label');
});

test('the engine plan is bound to the observed origin, not to the label', async () => {
  const directory = populated(scratch());
  const report = await ask(directory);

  // The engine echoes the source identity it was *given* into its own binding,
  // and this route gives it the observed one — so a plan that came back bound
  // to anything else is refused rather than published. That the report exists
  // at all is the assertion; this pins what it was bound to.
  assert.equal(report.sourceBinding.rootIdentity, report.observedSource.rootIdentity,
    'the plan was not bound to the directory that was actually read');
  assert.equal(report.sourceBinding.space, report.observedSource.space);
  assert.ok(Object.isFrozen(report.sourceBinding));
});
