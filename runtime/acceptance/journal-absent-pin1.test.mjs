/**
 * pin1 — what happens when `modules/sync/journal.mjs` is not there at all.
 *
 * Wave22Review Group 1 names it as a hazard: the static import at
 * `sync-state.mjs:29` gives a load-time `ERR_MODULE_NOT_FOUND`, which is
 * fail-closed "but it takes every importer with it".
 *
 * **Decided: that is the intended fail-closed, and it is pinned here.** The
 * adapter's whole subject is the journal's durable state. With the module gone
 * the product is incomplete, and the alternatives are worse than a loud load
 * error: a lazy import would let a command start, pass its gates and fail at
 * the moment it was about to write, and a tolerated absence would let a caller
 * that happens not to touch the journal proceed inside a product whose durable
 * state cannot be read. Failing at load leaves no window in which something
 * half-present looks whole.
 *
 * Pinned, so nobody "fixes" it into a lazy import by accident:
 *   1. importing the adapter fails at load, with that code, and
 *   2. nothing is performed — no store, no journal, no record is created, and
 *   3. with the module present the same import succeeds.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const run = promisify(execFile);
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

/** A throwaway copy of this product, optionally missing one module. */
function product(label, { remove = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pin1-${label}-`));
  const home = path.join(root, 'package');
  fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
  for (const part of SHIPPED_PARTS) {
    fs.cpSync(path.join(ROOT, part), path.join(home, part), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'runtime', 'adapter'), path.join(home, 'runtime', 'adapter'),
    { recursive: true });
  if (remove) fs.rmSync(path.join(home, remove), { force: true });
  return { root, home };
}

/** Import one module of a copy in a child process, and report what happened. */
async function importIn(home, relative) {
  const target = pathToFileURL(path.join(home, relative)).href;
  const script = `import(${JSON.stringify(target)})`
    + `.then(() => { process.stdout.write('loaded'); })`
    + `.catch((error) => { process.stdout.write('failed:' + (error.code ?? error.name)); });`;
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script]);
  return stdout;
}

/** Every path under `dir`, relative and sorted. */
const tree = (dir) => (fs.existsSync(dir)
  ? fs.readdirSync(dir, { recursive: true }).map(String).sort()
  : []);

test('pin1 with the journal module absent the sync-state adapter fails at load',
  async () => {
    const { home } = product('absent', { remove: 'modules/sync/journal.mjs' });
    const before = tree(home);
    assert.equal(
      await importIn(home, 'runtime/adapter/sync-state.mjs'),
      'failed:ERR_MODULE_NOT_FOUND',
      'the absence of the journal module must stop the adapter at load',
    );
    assert.deepEqual(tree(home), before,
      'and a failed load performed nothing at all');
  });

test('pin1 the blast radius is the journal module\'s importers, and measured',
  async () => {
    // The review says the absence "takes every importer with it". Measured:
    // it takes the modules that import it, and no others — in particular the
    // product entry `bin/aigentry.js` loads, because it reads the scoped
    // journal through `modules/tasks/store.mjs` with its own reader and never
    // imports this module at all. Both halves are pinned, so a later change to
    // either is visible.
    const { home } = product('importers', { remove: 'modules/sync/journal.mjs' });
    const down = ['runtime/adapter/sync-state.mjs'];
    const up = ['bin/aigentry.js', 'runtime/adapter/records.mjs'];
    for (const module of down) {
      assert.equal(await importIn(home, module), 'failed:ERR_MODULE_NOT_FOUND',
        `${module} loaded inside a product whose journal module is gone`);
    }
    for (const module of up) {
      assert.equal(await importIn(home, module), 'loaded',
        `${module} stopped loading: the fail-closed radius grew`);
    }
  });

test('pin1 with the module present the adapter loads', async () => {
  const { home } = product('present');
  assert.equal(await importIn(home, 'runtime/adapter/sync-state.mjs'), 'loaded');
});

test('pin1 and the records adapter refuses to write rather than guess',
  async () => {
    // rec5 reads the journal's record key from `journal.mjs` lazily, so with
    // the module gone this adapter cannot tell whether a directory is the
    // journal's. It fails closed on the same rule: no write happens.
    const { root, home } = product('records', { remove: 'modules/sync/journal.mjs' });
    const store = path.join(root, 'store');
    const engine = process.env.AIGENTRY_RUNTIME_BIN;
    assert.ok(engine, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
    const script = `
      const { openStore } = await import(${JSON.stringify(pathToFileURL(path.join(home, 'modules/tasks/store.mjs')).href)});
      const { putRecord } = await import(${JSON.stringify(pathToFileURL(path.join(home, 'runtime/adapter/records.mjs')).href)});
      openStore(${JSON.stringify(store)}).snapshot();
      try {
        await putRecord({
          directory: ${JSON.stringify(store)},
          artifact: { path: ${JSON.stringify(engine)}, platform: process.platform, arch: process.arch },
          intent: 'fresh',
          change: { changeId: 'ordinary', source: 'current', kind: 'task', id: '9', base: 0,
            body: { title: 'x', state: 'open' } },
        });
        process.stdout.write('wrote');
      } catch (error) {
        process.stdout.write('refused:' + (error.code ?? error.name));
      }
    `;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script]);
    assert.notEqual(stdout, 'wrote',
      'a record was written by a product that cannot read its own journal');
    assert.match(stdout, /^refused:/, `unexpected answer: ${stdout}`);
  });
