/**
 * The four product call sites under the controller's Store31 decision.
 *
 * One rule, three answers, for every call site: with **no** engine at the fixed
 * package-local path the command behaves exactly as the base tree does — same
 * bytes, same exit status, plus one fixed warning from a successful `backup`;
 * with an engine there it asks it; with something there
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

/** The ways an engine can be at the fixed path, or not be there. */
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
  // The real engine, behind a script that notes each time it is started.
  counted: (at) => {
    fs.writeFileSync(at, `#!/bin/sh\necho started >> '${at}.log'\nexec '${ENGINE}' "$@"\n`);
    fs.chmodSync(at, 0o755);
  },
});

/**
 * The base tree, for a comparison. This build, or a copy of it, could only agree with
 * itself, so the tree named must be one whose callers do not ask an engine yet.
 */
function baseTree() {
  assert.ok(BASE, 'AIGENTRY_BASE_TREE must point at the unwired base tree');
  for (const caller of ['modules/knowledge/importer.mjs', 'modules/sync/journal.mjs']) {
    const wired = (tree) => fs.readFileSync(path.join(tree, caller), 'utf8').includes('resolveEngine');
    assert.ok(wired(ROOT), `${caller} no longer asks an engine, so this check tells no trees apart`);
    assert.ok(!wired(BASE), `AIGENTRY_BASE_TREE is not the unwired base tree: its ${caller} asks an engine`);
  }
  return BASE;
}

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
    return answered({ code: 0, out: `${stdout}${stderr}`, stdout, stderr });
  } catch (error) {
    return answered({ code: error.code, out: `${error.stdout ?? ''}${error.stderr ?? ''}`,
      stdout: error.stdout ?? '', stderr: error.stderr ?? '' });
  }
}

/** A tree without the verb refuses every call. That is no answer to what a case asks. */
function answered(got) {
  assert.doesNotMatch(got.out, /Unknown command/, 'the product does not have this verb');
  return got;
}

const journalOf = (home) =>
  import(pathToFileURL(path.join(home, 'modules', 'sync', 'journal.mjs')).href);
const importerOf = (home) =>
  import(pathToFileURL(path.join(home, 'modules', 'knowledge', 'importer.mjs')).href);
const storeOf = (home) =>
  import(pathToFileURL(path.join(home, 'modules', 'tasks', 'store.mjs')).href);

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
  const base = await runImport(product('rec-base', 'none', baseTree()).home);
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
  const base = await runCommit(product('cm-base', 'none', baseTree()).home);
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

/** The titles a caller's store holds, one change each, so what comes back can be read. */
const TITLES = ['first', 'second', 'third'];

/** What the command says when something unusable is at the engine's path. */
const UNUSABLE = /the local engine cannot be used \(/;

/**
 * What a successful backup adds on stderr, and the base does not say. It is written out here
 * and not read from the product: a changed sentence has to fail.
 */
const COUNTS_ONLY =
  '  Only slot and byte counts were compared with your record, so a same-size change could go undetected.\n';

/** A store with those changes, written by `tree`. Every write has returned when this does. */
async function seedStore(label, tree = ROOT) {
  const { root, home } = product(label, 'none', tree);
  const dir = path.join(fs.realpathSync.native(root), 'src-store');
  const { openStore } = await storeOf(home);
  const store = openStore(dir);
  TITLES.forEach((title, i) => store.apply({
    changeId: `c${i + 1}`, source: 'current', kind: 'task', id: `t${i + 1}`, base: 0, body: { title },
  }));
  return dir;
}

/** Everything under `dir`, itself included: name, time of the last write, bytes. */
const stamp = (dir) => ['', ...tree(dir)].map((rel) => {
  const at = path.join(dir, rel);
  const stat = fs.lstatSync(at, { bigint: true });
  return [rel, String(stat.mtimeNs), stat.isDirectory() ? 'directory' : fs.readFileSync(at, 'hex')];
});
const contents = (dir) => stamp(dir).map(([rel, , what]) => [rel, what]);

/** Slots and bytes counted on the disk, never asked of the command that is to copy them. */
function measured(dir) {
  const slots = fs.readdirSync(dir).filter((name) => /^change-\d+$/.test(name));
  assert.equal(slots.length, TITLES.length, 'the fixture does not hold what was written to it');
  return { slots: slots.length,
    bytes: slots.reduce((sum, name) => sum + fs.statSync(path.join(dir, name, 'entry')).size, 0) };
}

/**
 * Hold an offline window over `dir` while `work` runs with what `dir` held when it opened.
 * This process is the only writer the directory has, and it writes nothing until the window
 * closes. That is checked at the close: a write in between, by anyone, fails the case.
 */
async function duringWindow(dir, work) {
  const opened = stamp(dir);
  const result = await work(measured(dir));
  assert.deepEqual(stamp(dir), opened, 'something wrote to the store inside the window');
  return result;
}

/** The words in which a caller states the window it holds and what it recorded. */
const WINDOW = 'acceptance fixture, its only writer has finished';
const stating = ({ slots, bytes }) =>
  ['--window', WINDOW, '--source-slots', String(slots), '--source-bytes', String(bytes)];

/** Run `aigentry backup` in a copy, from `source` to a new directory beside the package. */
async function runBackup(home, source, words, { restore = false } = {}) {
  const root = fs.realpathSync.native(path.dirname(home));
  const dest = path.join(root, restore ? 'restored' : 'copy');
  const before = fs.readdirSync(root);
  const got = await cli(path.join(home, 'bin', 'aigentry.js'),
    ['backup', ...(restore ? ['--restore'] : []), source, dest, ...words], root);
  // Each copy lives in its own temp directory, and some messages name a path;
  // the comparison is about the message, not about where the fixture sat.
  return { ...got, out: got.out.split(root).join('<root>'), dest, copied: tree(dest),
    added: fs.readdirSync(root).filter((name) => !before.includes(name)) };
}

/** A refusal says why, prints no result, and leaves no copy and no half of one. */
function assertRefused(got, why) {
  assert.equal(got.code, 1, got.out);
  assert.match(got.out, why);
  assert.equal(got.stdout, '', 'a refusal printed a result');
  assert.ok(!got.stderr.includes(COUNTS_ONLY.trim()), 'a refusal spoke of a finished comparison');
  assert.deepEqual(got.added, [], 'a refusal left something behind');
}

/** The copy is the store, slot for slot and byte for byte, with only a manifest beside it. */
function assertCopied(got, store) {
  assert.match(got.stdout, /reported backup complete/);
  assert.deepEqual(got.added, ['copy']);
  assert.ok(got.copied.includes('manifest'), 'a backup without its manifest');
  assert.deepEqual(contents(got.dest).filter(([rel]) => rel !== 'manifest'), contents(store));
}

// The base takes the two paths and nothing else. This product also needs the window and the
// counts, and says on stderr what it compared. Those are the two intended differences: each
// tree gets the call it documents, and all else they print, how they exit and what they copy
// must still be the same.
test('w3 backup: with no engine it prints and exits as the base does, plus one exact warning', async () => {
  const store = await seedStore('bk-base-seed', baseTree());
  const [mine, base] = await duringWindow(store, async (held) => [
    await runBackup(product('bk-none', 'none').home, store, stating(held)),
    await runBackup(product('bk-base', 'none', baseTree()).home, store, []),
  ]);
  assert.equal(mine.stdout, base.stdout);
  assert.equal(base.stderr, '', 'the base says something besides its result');
  assert.equal(mine.stderr, base.stderr + COUNTS_ONLY, 'not exactly the one warning on stderr');
  assert.equal(mine.code, base.code);
  assert.equal(mine.code, 0, 'and the base really does succeed without an engine');
  assert.deepEqual(mine.copied, base.copied);
  assertCopied(mine, store);
  assertCopied(base, store);
});

for (const broken of ['nonexec', 'silent', 'malformed']) {
  test(`w3 backup: a ${broken} engine refuses and copies nothing`, async () => {
    const store = await seedStore(`bk-${broken}-seed`);
    const mine = await duringWindow(store, (held) =>
      runBackup(product(`bk-${broken}`, broken).home, store, stating(held)));
    assert.equal(mine.code, 1, `exit 1 for a present engine that cannot answer\n${mine.out}`);
    assert.deepEqual(mine.copied, [], 'and nothing was copied');
    assertRefused(mine, UNUSABLE);
  });
}

test('w3 backup: with the engine it asks and the copy happens', async () => {
  const store = await seedStore('bk-real-seed');
  const mine = await duringWindow(store, (held) =>
    runBackup(product('bk-real', 'real').home, store, stating(held)));
  assert.equal(mine.code, 0, mine.out);
  assert.ok(mine.copied.length > 0);
  assertCopied(mine, store);
});

test('w3 backup: the engine is asked for the decision, not only whether it is there', async () => {
  const store = await seedStore('bk-counted-seed');
  const { home } = product('bk-counted', 'counted');
  const mine = await duringWindow(store, (held) => runBackup(home, store, stating(held)));
  assert.equal(mine.code, 0, mine.out);
  assertCopied(mine, store);
  const starts = fs.readFileSync(`${path.join(home, ...ENGINE_REL)}.log`, 'utf8').trim().split('\n');
  assert.ok(starts.length > 1, 'the engine was probed and then never asked');
});

for (const [name, engine, incomplete] of [
  ['no', 'none', /backup\/source_incomplete/], ['the', 'real', /refused \(source_unverifiable\)/],
]) {
  test(`w3 backup: with ${name} engine, a copy without the whole statement is refused`, async () => {
    const store = await seedStore(`bk-gap-${engine}-seed`);
    const { home } = product(`bk-gap-${engine}`, engine);
    await duringWindow(store, async (held) => {
      const all = stating(held);
      for (const [words, missing] of [
        [[], /: --window, --source-slots, --source-bytes required/],
        [all.slice(0, 2), /: --source-slots, --source-bytes required/],
        [all.slice(2), /: --window required/],
      ]) {
        const got = await runBackup(home, store, words);
        assertRefused(got, missing);
        assert.match(got.out, /offline window/, 'the caller was not told what to do');
      }
      // What the store holds now is sound, but it is not what the caller recorded.
      const more = { slots: held.slots + 1, bytes: held.bytes };
      assertRefused(await runBackup(home, store, stating(more)), incomplete);
    });
  });

  test(`w3 restore: with ${name} engine a backup comes back whole, and only inside a window`, async () => {
    const store = await seedStore(`rs-${engine}-seed`);
    const { home } = product(`rs-${engine}`, engine);
    await duringWindow(store, async (held) => {
      const kept = await runBackup(home, store, stating(held));
      assertCopied(kept, store);
      // The counts are the ones recorded for the store, not read back from its backup.
      const back = await duringWindow(kept.dest, async () => {
        const ask = (words) => runBackup(home, kept.dest, words, { restore: true });
        assertRefused(await ask([]), /: --window, --source-slots, --source-bytes required/);
        assertRefused(await ask(stating({ slots: held.slots, bytes: held.bytes + 1 })),
          /manifest in SOURCE does not state/);
        return ask(stating(held));
      });
      assert.equal(back.code, 0, back.out);
      assert.match(back.stdout, /reported restore complete/);
      assert.deepEqual(back.added, ['restored']);
      assert.deepEqual(contents(back.dest), contents(store));
      const { openStore } = await storeOf(home);
      const { records } = openStore(back.dest, { openMode: 'existing' }).snapshot();
      assert.deepEqual(records.map((record) => record.body.title), TITLES);
    });
  });
}

// The command takes no stop signal. The adapter it calls does, and is asked here as it asks it.
test('w3 backup: a caller that stopped first is told so and nothing is copied', async () => {
  const store = await seedStore('bk-stop-seed');
  const { root, home } = product('bk-stop', 'real');
  const load = (...parts) => import(pathToFileURL(path.join(home, ...parts)).href);
  const { backupStore } = await load('runtime', 'adapter', 'backup.mjs');
  const { engineArtifact } = await load('modules', 'sync', 'engine-artifact.mjs');
  const artifact = await engineArtifact();
  const before = fs.readdirSync(root);
  const answer = await duringWindow(store, (sourceState) => backupStore({
    source: store, destination: path.join(fs.realpathSync.native(root), 'copy'), intent: 'fresh',
    artifact, signal: AbortSignal.abort(), window: WINDOW, sourceState,
  }));
  assert.equal(answer.state, 'cancelled');
  assert.equal(answer.verified, false);
  assert.deepEqual(fs.readdirSync(root), before, 'a cancelled copy left something behind');
});

/** Run a read-only journal summary verb in a copy over a seeded journal. */
async function runSummary(home, verb, seed) {
  const root = path.dirname(home);
  const dir = path.join(root, `journal-${verb}`);
  await fs.promises.cp(seed, dir, { recursive: true });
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
    const base = await runSummary(product(`${verb}-base`, 'none', baseTree()).home, verb, seed);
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
      assert.match(mine.out, UNUSABLE);
    });
  }

  test(`w3 ${verb}: with the engine the summary is what it always was`, async () => {
    const seed = await seedJournal(`seed-${verb}-real`);
    const mine = await runSummary(product(`${verb}-real`, 'real').home, verb, seed);
    const base = await runSummary(product(`${verb}-base2`, 'none', baseTree()).home, verb, seed);
    assert.equal(mine.code, 0, mine.out);
    assert.equal(mine.out, base.out, 'byte for byte the base output');
  });
}
