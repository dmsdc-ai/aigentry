/**
 * w3c — what "no engine is installed" is allowed to mean, and what runs.
 *
 * Wave23Review on w3: the absent branch is `ENOENT || ENOTDIR`
 * (`engine-artifact.mjs:53`), and `ENOTDIR` is the hole — it says a *parent
 * component is a file*, not that nothing is installed. A regular file where
 * the engine's parent directory belongs therefore made the product proceed as
 * though no engine existed, which turns a broken installation into a bypass.
 *
 * Controller decision: only "every parent exists as a directory and the engine
 * file itself is not there" is absent. `ENOTDIR`, `EACCES`, `ELOOP` and
 * anything else that prevents knowing is **unusable**, and cannot-determine
 * refuses.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

// lay1 section 3: the roots this fixture copies come from one source — the
// installer's own `REQUIRED_PACKAGE_ROOTS` — instead of a literal list restated
// in every suite. Under the re-homed entry (`bin/aigentry.js` + `lib/*.js`) a
// copy without `lib/` cannot load at all, and a list restated here is a list
// that has to be remembered. Only roots present in ROOT are copied.
const { REQUIRED_PACKAGE_ROOTS } =
  await import(path.join(ROOT, 'modules', 'installer', 'artifacts.mjs'));
const SHIPPED_PARTS = [
  ...REQUIRED_PACKAGE_ROOTS.filter((part) => fs.existsSync(path.join(ROOT, part))),
  'package.json',
];
const { resolveEngine, ABSENT, PRESENT, UNUSABLE } =
  await import(path.join(HERE, '..', '..', 'modules', 'sync', 'engine-artifact.mjs'));
const { requestBatch } = await import(path.join(HERE, '..', 'adapter', 'client.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');

const ENGINE_PARTS = ['runtime', 'target', 'release'];
const ENGINE_FILE = process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime';

const scratch = (label) =>
  fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), `w3c-${label}-`));

/** A package root with the engine's directories present and no engine in them. */
function emptyRoot(label) {
  const root = scratch(label);
  fs.mkdirSync(path.join(root, ...ENGINE_PARTS), { recursive: true });
  return root;
}

/** A package root with a real, runnable engine at the fixed path. */
function engineRoot(label) {
  const root = emptyRoot(label);
  const at = path.join(root, ...ENGINE_PARTS, ENGINE_FILE);
  fs.copyFileSync(BIN, at);
  fs.chmodSync(at, 0o755);
  return { root, at };
}

test('w3c nothing installed, with every parent a directory, is absent', async () => {
  const answer = await resolveEngine(emptyRoot('empty'));
  assert.equal(answer.state, ABSENT);
  assert.equal(answer.artifact, null);
  assert.equal(answer.reason, null);
});

test('w3c a parent that was never created is absent too', async () => {
  // The ordinary state of a product that ships no engine: `runtime/target`
  // does not exist at all.
  const root = scratch('unbuilt');
  fs.mkdirSync(path.join(root, 'runtime'), { recursive: true });
  assert.equal((await resolveEngine(root)).state, ABSENT);
  assert.equal((await resolveEngine(scratch('bare'))).state, ABSENT);
});

test('w3c a regular file where a parent directory belongs is unusable, not absent',
  async () => {
    // The reviewer's failing input, verbatim: `lstat` on the engine path gives
    // ENOTDIR, which the old branch read as "nothing is installed".
    for (const depth of [1, 2, 3]) {
      const root = scratch(`file-parent-${depth}`);
      const parent = path.join(root, ...ENGINE_PARTS.slice(0, depth));
      fs.mkdirSync(path.dirname(parent), { recursive: true });
      fs.writeFileSync(parent, 'not a directory\n');

      const answer = await resolveEngine(root);
      assert.equal(answer.state, UNUSABLE,
        `a file at ${ENGINE_PARTS.slice(0, depth).join('/')} was read as "no engine installed"`);
      assert.equal(answer.artifact, null, 'and nothing was handed to a caller');
      assert.ok(typeof answer.reason === 'string' && answer.reason.length > 0,
        'an unusable engine says why');
    }
  });

test('w3c a symlinked parent is unusable, dangling or not', async () => {
  // A dangling symlink parent gives ENOENT on the engine path — "not there" —
  // but nothing can be concluded from it: the installation is not intact.
  const dangling = scratch('dangling');
  fs.mkdirSync(path.join(dangling, 'runtime'), { recursive: true });
  fs.symlinkSync(path.join(dangling, 'nowhere'), path.join(dangling, 'runtime', 'target'));
  assert.equal((await resolveEngine(dangling)).state, UNUSABLE,
    'a dangling symlink parent was read as "no engine installed"');

  // And one that resolves: the bytes under it are not the ones in this package.
  const linked = scratch('linked');
  const elsewhere = scratch('elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'release'), { recursive: true });
  fs.mkdirSync(path.join(linked, 'runtime'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linked, 'runtime', 'target'));
  assert.equal((await resolveEngine(linked)).state, UNUSABLE,
    'a symlinked parent was read as "no engine installed"');
});

test('w3c a parent that cannot be read is unusable: cannot-determine refuses',
  async () => {
    const root = scratch('eacces');
    const parent = path.join(root, 'runtime', 'target');
    fs.mkdirSync(parent, { recursive: true });
    fs.chmodSync(path.join(root, 'runtime'), 0o000);
    try {
      const answer = await resolveEngine(root);
      assert.equal(answer.state, UNUSABLE,
        'an unreadable parent must refuse, never answer "nothing is installed"');
    } finally {
      fs.chmodSync(path.join(root, 'runtime'), 0o700);
    }
  });

test('w3c a real engine under intact parents is still present', async () => {
  const { root } = engineRoot('present');
  const answer = await resolveEngine(root);
  assert.equal(answer.state, PRESENT, 'the ordinary installed case must not have moved');
  assert.equal(answer.artifact.sha256, await digestFile(BIN));
});

test('w3c bytes swapped after the resolve do not run under the old digest',
  async () => {
    // The reviewer's race, verbatim: resolve, swap the file, then use the
    // artifact the resolve handed back.
    const { root, at } = engineRoot('swap');
    const resolved = await resolveEngine(root);
    assert.equal(resolved.state, PRESENT);
    const declared = resolved.artifact.sha256;

    fs.writeFileSync(at, '#!/bin/sh\nprintf "{}\\n"\n');
    fs.chmodSync(at, 0o755);
    assert.notEqual(await digestFile(at), declared, 'the fixture really did swap the bytes');

    await assert.rejects(
      requestBatch({
        artifact: resolved.artifact,
        cwd: os.tmpdir(),
        requests: [{ version: 1, id: 'after-swap', op: 'echo', payload: { probe: true } }],
      }),
      (error) => {
        assert.equal(error.code, 'digest_mismatch',
          `swapped bytes ran under the old sha256 (${error.code})`);
        return true;
      },
      'a file swapped after the resolve was executed',
    );
  });

test('w3c and the swap is caught however many calls later', async () => {
  const { root, at } = engineRoot('swap-late');
  const resolved = await resolveEngine(root);
  const ask = () => requestBatch({
    artifact: resolved.artifact,
    cwd: os.tmpdir(),
    requests: [{ version: 1, id: 'again', op: 'echo', payload: { probe: true } }],
  });
  await ask();
  await ask();
  await fsp.writeFile(at, '#!/bin/sh\nexit 0\n');
  await fsp.chmod(at, 0o755);
  await assert.rejects(ask(), (error) => error.code === 'digest_mismatch');
});

/** The product entry must not proceed locally because of a broken install. */
function product(label, { parentIsFile = false } = {}) {
  const root = scratch(`product-${label}`);
  const home = path.join(root, 'package');
  fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
  for (const part of SHIPPED_PARTS) {
    fs.cpSync(path.join(ROOT, part), path.join(home, part), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'runtime', 'adapter'), path.join(home, 'runtime', 'adapter'),
    { recursive: true });
  if (parentIsFile) fs.writeFileSync(path.join(home, 'runtime', 'target'), 'not a directory\n');
  return { root, home };
}

test('w3c the product refuses a broken installation instead of working without an engine',
  async () => {
    const { home } = product('broken', { parentIsFile: true });
    const { importQueue } = await import(
      pathToFileURL(path.join(home, 'modules', 'knowledge', 'importer.mjs')).href);
    const data = path.join(path.dirname(home), 'data');
    const queue = path.join(path.dirname(home), 'queue.json');
    fs.writeFileSync(queue, JSON.stringify({ tasks: [{ id: '12', title: 'Alpha' }], completed: [] }));

    await assert.rejects(importQueue({ queue, data }),
      (error) => {
        assert.ok(/engine/.test(String(error.message)), `unexpected refusal: ${error.message}`);
        return true;
      },
      'a product whose engine path is broken wrote records as if no engine existed');
    // The store *directory* is opened before the engine is resolved, so it may
    // exist; what must not exist is a record in it.
    const store = path.join(data, 'store');
    if (fs.existsSync(store)) {
      const { openStore } = await import(
        pathToFileURL(path.join(home, 'modules', 'tasks', 'store.mjs')).href);
      const snapshot = openStore(store, { openMode: 'existing' }).snapshot();
      assert.equal(snapshot.slots, 0, 'a record was written on a broken installation');
      assert.deepEqual(snapshot.records, [], 'a record was written on a broken installation');
    }
  });
