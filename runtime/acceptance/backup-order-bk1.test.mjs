// Acceptance — bk1: the backup route must not publish before it has been
// judged (`runtime/adapter/backup.mjs`, the `run(source, destination)` call).
//
// Real stores and the real adapter, under this file's own owner-only scratch.
// No real store, no user home, no active store, no network, no activation, no
// resume and no retry. Every value here is synthetic.
//
// The claim under test is an ordering claim, not a wording one: for an
// `intent: 'fresh'` request, no byte and no name may appear at the
// destination unless the kernel has already answered that the operation may
// go ahead. Two ways the judgement can fail after a copy has been made are
// exercised: the pinned engine cannot be used at all, and the destination was
// never admissible in the first place.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestFile } from '../adapter/runtime.mjs';
import { backupStore } from '../adapter/backup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULES = path.join(HERE, '..', '..', 'modules');
const { openStore } = await import(path.join(MODULES, 'tasks', 'store.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the privately built engine');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');
const ARTIFACT = Object.freeze({
  path: BIN, platform: process.platform, arch: process.arch, sha256: await digestFile(BIN)
});
/** The same engine, pinned to a digest it does not have: unusable, by design. */
const WRONG_ARTIFACT = Object.freeze({ ...ARTIFACT, sha256: 'a'.repeat(64) });

const SCRATCH = fs.mkdtempSync(
  path.join(fs.realpathSync.native(process.env.TMPDIR ?? '/tmp'), 'bk1-')
);
let counter = 0;
const spot = (label) => path.join(SCRATCH, `${label}-${counter++}`);

/**
 * The offline window these cases hold, and what each source held inside it.
 * Without them the module refuses every copy, and "nothing was published"
 * would say nothing about the order of the judgement and the copy.
 */
const PINNED = new Map();
const held = (source) => ({ window: 'case:bk1', sourceState: PINNED.get(source) });

/** A dense store with three applied changes. */
function denseStore() {
  const directory = spot('source');
  const store = openStore(directory);
  for (let n = 1; n <= 3; n++) {
    store.apply({
      changeId: `c${n}`, source: 'current', kind: 'task', id: `t${n}`, base: 0,
      body: { title: `one-${n}` }
    });
  }
  const { slots, bytes } = store.snapshot();
  PINNED.set(directory, { slots, bytes });
  return directory;
}

/** Is there a name at this path at all, and if so what does it hold? */
function published(destination) {
  if (!fs.existsSync(destination)) return { name: false, entries: [] };
  const stat = fs.lstatSync(destination);
  const entries = stat.isDirectory() ? fs.readdirSync(destination).sort() : ['<not-a-directory>'];
  return { name: true, entries };
}

test('bk1 a judgement that cannot be reached leaves nothing published', async () => {
  // The engine is pinned to a digest the binary does not have, so no decision
  // about this request can be reached at all. Whatever the caller is told,
  // the destination must still be untouched: an unjudged copy is not an
  // answer a person can act on, and a visible name invites one to act anyway.
  const source = denseStore();
  const destination = spot('unjudged');

  await assert.rejects(
    () => backupStore({
      source, destination, artifact: WRONG_ARTIFACT, intent: 'fresh', ...held(source)
    })
  );

  const after = published(destination);
  assert.equal(after.name, false,
    'a request whose judgement could not be reached left a name at the destination');
  assert.deepEqual(after.entries, []);
});

test('bk1 a refused destination gains nothing, not even a copy later removed', async () => {
  // The destination already holds something, so a fresh request is refused on
  // that fact alone. The refusal must be reached without a copy being made:
  // the only names under the destination afterwards are the ones that were
  // there before, and none of the source's bytes are among them.
  const source = denseStore();
  const destination = spot('occupied');
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(destination, 'tenant.txt'), 'not mine\n', { mode: 0o600 });

  const before = published(destination);
  const state = await backupStore({
    source, destination, artifact: ARTIFACT, intent: 'fresh', ...held(source)
  });

  assert.equal(state.state, 'refused');
  assert.equal(state.verified, false);
  assert.equal(state.reason, 'destination_not_empty');
  const after = published(destination);
  assert.deepEqual(after.entries, before.entries,
    'a refused request added a name under the destination');
  assert.deepEqual(after.entries, ['tenant.txt']);
});

test('bk1 a cancelled request publishes no name at all', async () => {
  // A caller that stopped before the request was admitted is owed an answer,
  // and the destination must be as though the call had never been made.
  const source = denseStore();
  const destination = spot('cancelled');
  const controller = new AbortController();
  controller.abort();

  const state = await backupStore({
    source, destination, artifact: ARTIFACT, intent: 'fresh', signal: controller.signal,
    ...held(source)
  });

  assert.equal(state.state, 'cancelled');
  assert.equal(published(destination).name, false);
});

test('bk1 a judgement that passes still publishes, and is verified', async () => {
  // The ordering fix must not cost the ordinary path its result: a fresh
  // request against a fresh destination is verified and the copy is there.
  const source = denseStore();
  const destination = spot('verified');

  const state = await backupStore({
    source, destination, artifact: ARTIFACT, intent: 'fresh', ...held(source)
  });

  assert.equal(state.state, 'verified');
  assert.equal(state.verified, true);
  assert.match(state.digest, /^[0-9a-f]{64}$/);
  assert.ok(published(destination).entries.length > 0, 'the admitted copy was not published');
});
