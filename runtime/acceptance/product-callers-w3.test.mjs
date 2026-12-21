/**
 * The four product call sites under the controller's Store31 decision.
 *
 * One rule, three answers, for every call site: with **no** engine at the fixed
 * package-local path the command behaves exactly as the base tree does — same
 * bytes, same exit status; with an engine there it asks it; with something there
 * that is not a usable engine, or an engine that never answers or answers
 * malformed, it refuses and performs nothing.
 *
 * Each case runs against a throwaway copy of the product so that the engine's
 * presence can be arranged per case: the path is fixed and cannot be overridden
 * (`runtime/adapter/cli.mjs:153`), so a copy is the only way to vary it.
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

// lay1 section 3: the roots a fixture copies come from one source — the
// installer's own `REQUIRED_PACKAGE_ROOTS` — instead of a literal list restated
// in every suite. Under the re-homed entry (`bin/aigentry.js` + `lib/*.js`) a
// copy without `lib/` cannot load at all. This suite copies from two trees — this
// product and the base it is compared against — and the base predates `lib/`, so
// the list is taken per tree: a root that tree does not have is not copied from it.
const { REQUIRED_PACKAGE_ROOTS } =
  await import(path.join(ROOT, 'modules', 'installer', 'artifacts.mjs'));
const shippedParts = (tree) => [
  ...REQUIRED_PACKAGE_ROOTS.filter((part) => fs.existsSync(path.join(tree, part))),
  'package.json',
];
const ENGINE = process.env.AIGENTRY_RUNTIME_BIN;
const BASE = process.env.AIGENTRY_BASE_TREE;

const ENGINE_REL = ['runtime', 'target', 'release',
  process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime'];

/** The four ways an engine can be at the fixed path, or not be there. */
const PLACE = Object.freeze({
  none: null,
  real: (at) => { fs.copyFileSync(ENGINE, at); fs.chmodSync(at, 0o755); },
  // Present, but the bytes cannot be executed at all.
  nonexec: (at) => { fs.writeFileSync(at, '#!/bin/sh\nexit 0\n'); fs.chmodSync(at, 0o644); },
  // Present and runnable, but it exits without answering anything.
  silent: (at) => { fs.writeFileSync(at, '#!/bin/sh\nexit 0\n'); fs.chmodSync(at, 0o755); },
  // Present, runnable, and what it answers is not a result.
  malformed: (at) => {
    fs.writeFileSync(at, '#!/bin/sh\nprintf "not a result\\n"\n');
    fs.chmodSync(at, 0o755);
  },
});

/** A throwaway copy of `tree` (this product, or the base) with that engine. */
function product(label, engine, tree = ROOT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `s31-${label}-`));
  const home = path.join(root, 'package');
  fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
  for (const part of shippedParts(tree)) {
    fs.cpSync(path.join(tree, part), path.join(home, part), { recursive: true });
  }
  fs.cpSync(path.join(tree, 'runtime', 'adapter'), path.join(home, 'runtime', 'adapter'),
    { recursive: true });
  const place = PLACE[engine];
  if (place) {
    const at = path.join(home, ...ENGINE_REL);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    place(at);
  }
  return { root, home, cli: path.join(home, 'bin', 'aigentry.js') };
}

async function cli(entry, args, cwd) {
  try {
    const { stdout, stderr } = await run(process.execPath, [entry, ...args], { cwd });
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (error) {
    return { code: error.code, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

const journalOf = (home) =>
  import(pathToFileURL(path.join(home, 'modules', 'sync', 'journal.mjs')).href);
const importerOf = (home) =>
  import(pathToFileURL(path.join(home, 'modules', 'knowledge', 'importer.mjs')).href);

/** The coordinator-shaped document the CLI's journal reader accepts. */
const summaryDoc = (seq = 1) => ({
  version: 2, seq, entities: {}, changes: {}, conflicts: [], quarantine: [],
  refusalsDropped: 0, devices: {}, pending: [], held: [], recoveries: [],
});

const document = (seq) => ({
  seq, since: 0, edits: [{ id: `e${seq}` }], blocked: [], devices: {},
});

const QUEUE = JSON.stringify({
  tasks: [{ id: '12', title: 'Alpha' }, { id: '13', title: 'Beta' }],
  completed: [],
});

/** Every path under `dir`, relative and sorted: the store's shape on disk. */
const tree = (dir) => fs.existsSync(dir)
  ? fs.readdirSync(dir, { recursive: true }).map(String).sort()
  : [];

/** Run the knowledge import in a copy, and report what it did. */
async function runImport(home) {
  const data = path.join(path.dirname(home), 'data');
  const queue = path.join(path.dirname(home), 'queue.json');
  fs.writeFileSync(queue, QUEUE);
  const { importQueue } = await importerOf(home);
  let report = null;
  let refusal = null;
  try {
    report = await importQueue({ queue, data });
  } catch (error) {
    refusal = String((error && error.code) || (error && error.message));
  }
  return { refusal, counts: report && report.counts, store: tree(path.join(data, 'store')) };
}

test('w3 records: with no engine the import is exactly the base import', async () => {
  assert.ok(BASE, 'AIGENTRY_BASE_TREE must point at the unwired base tree');
  const mine = await runImport(product('rec-none', 'none').home);
  const base = await runImport(product('rec-base', 'none', BASE).home);
  assert.equal(mine.refusal, null, 'the base writes without an engine, so this must too');
  assert.deepEqual(mine.counts, base.counts);
  assert.deepEqual(mine.store, base.store);
  assert.ok(mine.store.length > 0, 'and the records really were written');
});

for (const broken of ['nonexec', 'silent', 'malformed']) {
  test(`w3 records: a ${broken} engine refuses and writes nothing`, async () => {
    const mine = await runImport(product(`rec-${broken}`, broken).home);
    assert.notEqual(mine.refusal, null, 'an engine that is there must be obeyed, not bypassed');
    assert.deepEqual(mine.store, [], 'and no record was written');
  });
}

test('w3 records: with the engine the import goes through it', async () => {
  const mine = await runImport(product('rec-real', 'real').home);
  assert.equal(mine.refusal, null);
  assert.equal(mine.counts.mapped, 2);
  assert.ok(mine.store.length > 0);
});

/** Commit one document into a fresh journal in a copy, and report what it did. */
async function runCommit(home) {
  const dir = path.join(path.dirname(home), 'journal');
  const { openJournal } = await journalOf(home);
  const journal = openJournal(dir, undefined, 'create');
  journal.read();
  let token = null;
  let refusal = null;
  try {
    token = await journal.commit(document(1));
  } catch (error) {
    refusal = String((error && error.code) || (error && error.message));
  }
  return { refusal, shaped: typeof token === 'string' && /^receipt:[1-9]\d*:[a-f0-9]{16}$/.test(token),
    slots: fs.readdirSync(dir).filter((n) => n.startsWith('change-')).length };
}

test('w3 commit: with no engine the commit is exactly the base commit', async () => {
  const mine = await runCommit(product('cm-none', 'none').home);
  const base = await runCommit(product('cm-base', 'none', BASE).home);
  assert.equal(mine.refusal, base.refusal);
  assert.equal(mine.shaped, base.shaped);
  assert.equal(mine.slots, base.slots);
  assert.equal(mine.slots, 1, 'and the base really does append a slot');
});

for (const broken of ['nonexec', 'silent', 'malformed']) {
  test(`w3 commit: a ${broken} engine refuses and appends nothing`, async () => {
    const mine = await runCommit(product(`cm-${broken}`, broken).home);
    assert.notEqual(mine.refusal, null);
    assert.equal(mine.slots, 0);
  });
}

test('w3 commit: with the engine the commit happens and the token is unchanged', async () => {
  const mine = await runCommit(product('cm-real', 'real').home);
  assert.equal(mine.refusal, null);
  assert.ok(mine.shaped, 'the durability token keeps its shape');
  assert.equal(mine.slots, 1);
});

/** Run `aigentry backup` in a copy over a seeded journal directory. */
async function runBackup(home) {
  const root = path.dirname(home);
  const source = path.join(root, 'src-store');
  fs.mkdirSync(source, { recursive: true, mode: 0o700 });
  fs.chmodSync(source, 0o700);
  fs.writeFileSync(path.join(source, 'note.txt'), 'dummy\n', { mode: 0o600 });
  const dest = path.join(root, 'copy');
  const got = await cli(path.join(home, 'bin', 'aigentry.js'), ['backup', source, dest], root);
  // Each copy lives in its own temp directory, and some messages name a path;
  // the comparison is about the message, not about where the fixture sat.
  return { ...got, out: got.out.split(root).join('<root>'), copied: tree(dest) };
}

test('w3 backup: with no engine it prints and exits exactly as the base does', async () => {
  const mine = await runBackup(product('bk-none', 'none').home);
  const base = await runBackup(product('bk-base', 'none', BASE).home);
  assert.equal(mine.out, base.out);
  assert.equal(mine.code, base.code);
  assert.equal(mine.code, 0, 'and the base really does succeed without an engine');
  assert.deepEqual(mine.copied, base.copied);
});

for (const broken of ['nonexec', 'silent', 'malformed']) {
  test(`w3 backup: a ${broken} engine refuses and copies nothing`, async () => {
    const mine = await runBackup(product(`bk-${broken}`, broken).home);
    assert.equal(mine.code, 1, `exit 1 for a present engine that cannot answer\n${mine.out}`);
    assert.deepEqual(mine.copied, [], 'and nothing was copied');
  });
}

test('w3 backup: with the engine it asks and the copy happens', async () => {
  const mine = await runBackup(product('bk-real', 'real').home);
  assert.equal(mine.code, 0, mine.out);
  assert.ok(mine.copied.length > 0);
});

/** Run a read-only journal summary verb in a copy over a seeded journal. */
async function runSummary(home, verb, seed) {
  const root = path.dirname(home);
  const dir = path.join(root, `journal-${verb}`);
  fs.cpSync(seed, dir, { recursive: true });
  return cli(path.join(home, 'bin', 'aigentry.js'), [verb, '--store', dir], root);
}

/** A journal directory with one committed document, made without any engine. */
async function seedJournal(label) {
  const { home } = product(label, 'none', BASE);
  const dir = path.join(path.dirname(home), 'seed');
  const { openJournal } = await journalOf(home);
  const journal = openJournal(dir, undefined, 'create');
  journal.read();
  await journal.commit(summaryDoc());
  return dir;
}

for (const verb of ['sync', 'devices']) {
  test(`w3 ${verb}: with no engine it prints and exits exactly as the base does`, async () => {
    const seed = await seedJournal(`seed-${verb}`);
    const mine = await runSummary(product(`${verb}-none`, 'none').home, verb, seed);
    const base = await runSummary(product(`${verb}-base`, 'none', BASE).home, verb, seed);
    assert.equal(mine.out, base.out);
    assert.equal(mine.code, base.code);
    assert.equal(mine.code, 0, 'and the base really does print the summary without an engine');
    assert.match(mine.out, new RegExp(`aigentry ${verb} — journal summary`));
  });

  for (const broken of ['nonexec', 'silent', 'malformed']) {
    test(`w3 ${verb}: a ${broken} engine refuses to open the journal`, async () => {
      const seed = await seedJournal(`seed-${verb}-${broken}`);
      const mine = await runSummary(product(`${verb}-${broken}`, broken).home, verb, seed);
      assert.equal(mine.code, 1, `exit 1, not a summary read by nobody\n${mine.out}`);
      assert.doesNotMatch(mine.out, /journal layout/, 'and no summary was printed');
    });
  }

  test(`w3 ${verb}: with the engine the summary is what it always was`, async () => {
    const seed = await seedJournal(`seed-${verb}-real`);
    const mine = await runSummary(product(`${verb}-real`, 'real').home, verb, seed);
    const base = await runSummary(product(`${verb}-base2`, 'none', BASE).home, verb, seed);
    assert.equal(mine.code, 0, mine.out);
    assert.equal(mine.out, base.out, 'byte for byte the base output');
  });
}
