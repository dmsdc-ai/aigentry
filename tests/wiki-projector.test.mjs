/**
 * Synthetic offline tests for modules/knowledge/projector.mjs. Node >=18 test
 * runner, core modules only. No network, no real vault, no real queue and no
 * installation: every store and every vault in this file is built from literal
 * changes inside a fresh mkdtemp directory and removed again afterwards.
 *
 *   node --test tests/wiki-projector.test.mjs
 *
 * The store is resolved relative to this file (`../modules/tasks/store.mjs`).
 * When the pair is run from a staging directory rather than from the service
 * tree, point AIGENTRY_STORE_URL at the store module, e.g.
 *   AIGENTRY_STORE_URL=file:///.../service/modules/tasks/store.mjs node --test tests/wiki-projector.test.mjs
 *
 * What is asserted here is the projection contract: the allowlist (only ids,
 * statuses, project slugs, priorities and verified summaries leave the store),
 * idempotence (a second run writes nothing), atomic incremental replacement,
 * the clobber guard over hand-edited and foreign files, pruning, permissions,
 * symlink and git refusal, and the 5 minute refresh. A passing run is an
 * offline check against synthetic data, not evidence of product behaviour.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  project, projectSnapshot, watch, parseArgs, main, REFRESH_MS, EXIT, SCHEMA,
} from '../modules/knowledge/projector.mjs';

const STORE_URL = process.env.AIGENTRY_STORE_URL ??
  new URL('../modules/tasks/store.mjs', import.meta.url).href;
const { openStore } = await import(STORE_URL);

/** A fresh owner-only scratch root; each test gets its own and cleans it up. */
function scratch(t) {
  const base = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'projector-test-'));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return path => join(base, path);
}

/** A data root holding a store, plus a separate 0700 vault directory. */
function workspace(t) {
  const at = scratch(t);
  fs.mkdirSync(at('data'), { mode: 0o700 });
  fs.mkdirSync(at('data/store'), { mode: 0o700 });
  fs.mkdirSync(at('vault'), { mode: 0o700 });
  return { at, data: at('data'), vault: at('vault'), store: openStore(at('data/store')) };
}

let sequence = 0;
const change = (id, base, body, kind = 'task', source = 'current') =>
  ({ changeId: 'c' + (++sequence), source, kind, id, base, body });

const task = (id, body, base = 0, source = 'current') =>
  change(id, base, { title: 'private title text', note: 'private note text', ...body }, 'task', source);

const note = (id, body, base = 0) =>
  change(id, base, { title: 'private', body: 'private raw prose', tags: 'private/tag', ...body }, 'note');

const statusFile = (vault, name) => join(vault, '70-Tasks/by-status', name + '.md');
const projectFile = (vault, slug) => join(vault, '10-Projects/by-slug', slug + '.md');
const read = path => fs.readFileSync(path, 'utf8');
const modeOf = path => fs.lstatSync(path).mode & 0o7777;
const exists = path => fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Seed three tasks across two projects and one note carrying a verified summary. */
function seed(store) {
  store.apply(task('8001', { status: 'doing', priority: 'high', project: 'aigentry-core' }));
  store.apply(task('8002', { status: 'todo', priority: 'mid', project: 'aigentry-core' }));
  store.apply(task('642.2', { status: 'done', priority: 'low', project: 'telepty' }, 0, 'legacy'));
  store.apply(note('syc-05-poc', {
    project: 'aigentry-core', summary: '보드 프로젝션은 읽기 전용이다', taskId: '8001',
  }));
}

// ── allowlist ──────────────────────────────────────────────────────────────

test('projects ids, statuses, slugs, priorities and verified summaries only', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);

  const receipt = await project({ data, vault });
  assert.equal(receipt.schema, SCHEMA);
  assert.equal(receipt.readOnlySource, true);
  assert.equal(receipt.counts.tasks, 3);
  assert.deepEqual(receipt.counts.byStatus, { todo: 1, doing: 1, review: 0, done: 1 });
  assert.equal(receipt.counts.projects, 2);
  assert.equal(receipt.counts.knowledge, 1);

  const doing = read(statusFile(vault, 'doing'));
  assert.match(doing, /\| current#8001 \| aigentry-core \| high \|/);
  const done = read(statusFile(vault, 'done'));
  // The scope is never dropped: legacy#642.2 and current#642.2 are two records.
  assert.match(done, /\| legacy#642\.2 \| telepty \| low \|/);

  const core = read(projectFile(vault, 'aigentry-core'));
  assert.match(core, /\| current#8001 \| doing \| high \|/);
  assert.match(core, /- current#8001 — 보드 프로젝션은 읽기 전용이다/);
});

test('private and raw fields never reach the vault', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  store.apply(task('1344', { status: 'review', priority: 'high', project: 'telepty' }));

  await project({ data, vault });
  const projected = [
    ...fs.readdirSync(join(vault, '70-Tasks/by-status')).map(n => statusFile(vault, n.slice(0, -3))),
    ...fs.readdirSync(join(vault, '10-Projects/by-slug')).map(n => projectFile(vault, n.slice(0, -3))),
  ].map(read).join('\n');

  for (const leak of ['private title text', 'private note text', 'private raw prose', 'private/tag']) {
    assert.ok(!projected.includes(leak), `projection leaked ${leak}`);
  }
  // The store itself still holds every one of them: this is a projection, not a move.
  const bodies = JSON.stringify(store.snapshot().records.map(r => r.body));
  for (const kept of ['private title text', 'private note text', 'private raw prose', 'private/tag']) {
    assert.ok(bodies.includes(kept), `store lost ${kept}`);
  }
});

test('unsafe statuses, priorities, projects and summaries are withheld and counted', () => {
  const projection = projectSnapshot({
    schemaVersion: 1,
    slots: 6,
    records: [
      { source: 'current', kind: 'task', id: '1', revision: 1, body: { status: 'Doing', priority: 'high', project: 'ok-slug' } },
      { source: 'current', kind: 'task', id: '2', revision: 1, body: { status: 'todo', priority: 'urgent', project: 'ok-slug' } },
      { source: 'current', kind: 'task', id: '3', revision: 1, body: { status: 'todo', priority: 'low', project: '83-Lockbox/가상' } },
      { source: 'current', kind: 'task', id: '4', revision: 1, body: { status: 'todo', priority: 'low', project: '../escape' } },
      { source: 'current', kind: 'task', id: '5', revision: 1, body: { status: 'todo', priority: 'low', project: 'nul' } },
    ],
    conflicts: [],
  });
  // Only the unrecognized status removes a task from the projection outright.
  assert.equal(projection.tasks.length, 4);
  assert.equal(projection.withheld.status, 1);
  assert.equal(projection.withheld.priority, 1);
  assert.equal(projection.withheld.project, 3);
  // A withheld project becomes no file and no guessed slug.
  assert.deepEqual([...projection.projects.keys()], ['ok-slug']);
});

test('a summary is verified, never derived from a note body', () => {
  const body = text => ({ project: 'p-one', summary: text, body: 'raw prose that is never projected' });
  const accepted = s => projectSnapshot({
    schemaVersion: 1, slots: 1, conflicts: [],
    records: [{ source: 'current', kind: 'note', id: 'n-one', revision: 1, body: body(s) }],
  });
  assert.equal(accepted('읽기 전용 프로젝션').projects.get('p-one').knowledge.length, 1);
  assert.equal(accepted('read only projection of the board').projects.get('p-one').knowledge.length, 1);

  for (const rejected of [
    '[[83-Lockbox/secrets]]',            // a wikilink into a private folder
    '| injected | table | row |',        // a table row
    '# injected heading',                // a heading
    '`dataview`',                        // a query fence
    '<img src=x>',                       // HTML
    'line one\nline two',                // a newline
    '비밀 번호 는 여기 있다',                 // a denied Hangul token, spaced out
    'the account password is stored',    // a denied ASCII token
    'http example',                      // a link-like token
    'x'.repeat(121),                     // over the length cap
    ' leading space',
    'double  space',
    '',
  ]) {
    const projection = accepted(rejected);
    assert.equal(projection.projects.size, 0, `accepted ${JSON.stringify(rejected)}`);
    assert.equal(projection.withheld.summary, 1);
  }

  // A note with no summary at all contributes nothing: prose is not truncated.
  const bare = projectSnapshot({
    schemaVersion: 1, slots: 1, conflicts: [],
    records: [{ source: 'current', kind: 'note', id: 'n-two', revision: 1, body: { project: 'p-one', body: 'long raw prose' } }],
  });
  assert.equal(bare.projects.size, 0);
  assert.equal(bare.withheld.summary, 1);
});

test('conflicts are counted, never projected', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  const conflict = store.apply(task('8001', { status: 'done', priority: 'high', project: 'aigentry-core' }, 0));
  assert.equal(conflict.status, 'conflict');

  const receipt = await project({ data, vault });
  assert.equal(receipt.counts.conflicts, 1);
  assert.match(read(statusFile(vault, 'Overview')), /\| Conflicts retained in the store \| 1 \|/);
  // The conflicting body stayed in the store; the vault still shows the head.
  assert.match(read(statusFile(vault, 'doing')), /current#8001/);
  assert.ok(!read(statusFile(vault, 'done')).includes('current#8001'));
});

// ── idempotence and incremental writes ─────────────────────────────────────

test('a second run over an unchanged store writes nothing', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);

  const first = await project({ data, vault });
  assert.equal(first.files.written, 7);   // 4 statuses + overview + 2 projects
  assert.equal(first.files.unchanged, 0);

  const before = read(statusFile(vault, 'doing'));
  const stamp = fs.statSync(statusFile(vault, 'doing')).mtimeMs;

  const second = await project({ data, vault });
  assert.equal(second.files.written, 0);
  assert.equal(second.files.unchanged, 7);
  assert.equal(read(statusFile(vault, 'doing')), before);
  assert.equal(fs.statSync(statusFile(vault, 'doing')).mtimeMs, stamp);
});

test('only the files a change touches are rewritten', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });

  store.apply(task('8001', { status: 'review', priority: 'high', project: 'aigentry-core' }, 1));
  const receipt = await project({ data, vault });
  // todo and done are unchanged; doing, review, Overview and the project view move.
  assert.equal(receipt.files.written, 4);
  assert.equal(receipt.files.unchanged, 3);
  assert.match(read(statusFile(vault, 'review')), /current#8001/);
  assert.ok(!read(statusFile(vault, 'doing')).includes('current#8001'));
});

test('a project view that leaves the projection is pruned', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });
  assert.ok(exists(projectFile(vault, 'telepty')));

  // Move the only telepty task to a project that is no longer public-safe.
  store.apply(task('642.2', { status: 'done', priority: 'low', project: '개인 작업' }, 1, 'legacy'));
  const receipt = await project({ data, vault });
  assert.equal(receipt.files.removed, 1);
  assert.equal(receipt.counts.projects, 1);
  assert.equal(exists(projectFile(vault, 'telepty')), false);
  assert.equal(receipt.withheld.project, 1);
});

// ── clobber guard ──────────────────────────────────────────────────────────

test('a hand-edited projection is never overwritten', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });

  const edited = read(projectFile(vault, 'aigentry-core')) + '\n## My own notes\n\nKeep this.\n';
  fs.writeFileSync(projectFile(vault, 'aigentry-core'), edited, { mode: 0o600 });

  store.apply(task('8002', { status: 'done', priority: 'mid', project: 'aigentry-core' }, 1));
  const receipt = await project({ data, vault });
  assert.equal(receipt.files.guarded, 1);
  assert.deepEqual(receipt.refused, [{ file: '10-Projects/by-slug/aigentry-core.md', state: 'guarded' }]);
  assert.equal(read(projectFile(vault, 'aigentry-core')), edited);
  // Everything else still advances: one guarded file does not stall the run.
  assert.match(read(statusFile(vault, 'done')), /current#8002/);
});

test('a hand-edited projection is not pruned either', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });

  const edited = read(projectFile(vault, 'telepty')) + '\nmine\n';
  fs.writeFileSync(projectFile(vault, 'telepty'), edited, { mode: 0o600 });
  store.apply(task('642.2', { status: 'done', priority: 'low', project: '개인 작업' }, 1, 'legacy'));

  const receipt = await project({ data, vault });
  assert.equal(receipt.files.removed, 0);
  assert.equal(receipt.files.guarded, 1);
  assert.equal(read(projectFile(vault, 'telepty')), edited);
});

test('a foreign file in an owned folder is left alone', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  fs.mkdirSync(join(vault, '70-Tasks'), { mode: 0o700 });
  fs.mkdirSync(join(vault, '70-Tasks/by-status'), { mode: 0o700 });
  const mine = '# My own status note\n\nNot a projection.\n';
  fs.writeFileSync(statusFile(vault, 'doing'), mine, { mode: 0o600 });
  fs.writeFileSync(statusFile(vault, 'Unrelated'), mine, { mode: 0o600 });

  const receipt = await project({ data, vault });
  assert.equal(receipt.files.foreign, 2);
  assert.equal(read(statusFile(vault, 'doing')), mine);
  assert.equal(read(statusFile(vault, 'Unrelated')), mine);
  assert.deepEqual(receipt.refused.map(entry => entry.state), ['foreign', 'foreign']);
  // The rest of the projection was still written.
  assert.ok(exists(statusFile(vault, 'todo')));
});

test('a symlink at a target is displaced, never written through', async t => {
  const { at, data, vault, store } = workspace(t);
  seed(store);
  fs.mkdirSync(join(vault, '70-Tasks'), { mode: 0o700 });
  fs.mkdirSync(join(vault, '70-Tasks/by-status'), { mode: 0o700 });
  fs.writeFileSync(at('outside.md'), 'untouched\n', { mode: 0o600 });
  fs.symlinkSync(at('outside.md'), statusFile(vault, 'todo'));

  const receipt = await project({ data, vault });
  assert.equal(receipt.files.foreign, 1);
  assert.equal(read(at('outside.md')), 'untouched\n');
  assert.equal(fs.lstatSync(statusFile(vault, 'todo')).isSymbolicLink(), true);
});

// ── filesystem contract ────────────────────────────────────────────────────

test('created folders are 0700 and files 0600', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });

  assert.equal(modeOf(join(vault, '70-Tasks')), 0o700);
  assert.equal(modeOf(join(vault, '70-Tasks/by-status')), 0o700);
  assert.equal(modeOf(join(vault, '10-Projects/by-slug')), 0o700);
  assert.equal(modeOf(statusFile(vault, 'doing')), 0o600);
  assert.equal(modeOf(projectFile(vault, 'telepty')), 0o600);
  // Nothing outside the two owned trees was created.
  assert.deepEqual(fs.readdirSync(vault).sort(), ['10-Projects', '70-Tasks']);
  assert.deepEqual(fs.readdirSync(join(vault, '70-Tasks')), ['by-status']);
});

test('no staging file survives a run', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  await project({ data, vault });
  for (const dir of ['70-Tasks/by-status', '10-Projects/by-slug']) {
    assert.deepEqual(fs.readdirSync(join(vault, dir)).filter(n => n.startsWith('.')), []);
  }
});

test('the store is opened read-only and never created', async t => {
  const { at, data, vault, store } = workspace(t);
  seed(store);
  const before = store.snapshot();

  await project({ data, vault });
  assert.deepEqual(openStore(at('data/store')).snapshot(), before);

  // A data root with no store is refused rather than having one created for it.
  fs.mkdirSync(at('empty'), { mode: 0o700 });
  await assert.rejects(() => project({ data: at('empty'), vault }), /store directory does not exist/);
  assert.equal(exists(at('empty/store')), false);
});

test('a missing, overlapping, loose or linked vault is refused', async t => {
  const { at, data, vault, store } = workspace(t);
  seed(store);

  await assert.rejects(() => project({ data, vault: at('absent') }), /--vault directory does not exist/);
  await assert.rejects(() => project({ data, vault: join(data, 'inside') }), /must not overlap/);
  await assert.rejects(() => project({ data, vault: data }), /must not overlap/);

  fs.mkdirSync(at('loose'), { mode: 0o755 });
  fs.chmodSync(at('loose'), 0o755);   // explicit: mkdir's mode is masked by umask
  await assert.rejects(() => project({ data, vault: at('loose') }), /owner-only 0700 directory/);

  fs.symlinkSync(vault, at('linked'));
  await assert.rejects(() => project({ data, vault: at('linked') }), /must not be a symlink/);

  fs.writeFileSync(at('file'), '', { mode: 0o600 });
  await assert.rejects(() => project({ data, vault: at('file') }), /is not a directory/);

  // Nothing was written into the one vault that is actually valid.
  assert.deepEqual(fs.readdirSync(vault), []);
});

test('a git working tree is refused as a vault', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  fs.mkdirSync(join(vault, '.git'), { mode: 0o700 });

  await assert.rejects(() => project({ data, vault }), /git working tree/);
  assert.deepEqual(fs.readdirSync(vault), ['.git']);
});

test('project() requires both directories explicitly', async t => {
  const { vault } = workspace(t);
  await assert.rejects(() => project({ vault }), /--data ROOT is required/);
  await assert.rejects(() => project({ data: vault }), /--vault DIR is required/);
  await assert.rejects(() => project(null), /requires an options object/);
});

// ── CLI and refresh ────────────────────────────────────────────────────────

test('the CLI accepts --data --vault --watch in both spellings', () => {
  assert.deepEqual(parseArgs(['--data', 'a', '--vault', 'b']).options,
    { data: 'a', vault: 'b', watch: false, json: false });
  assert.deepEqual(parseArgs(['--data=a', '--vault=b', '--watch', '--json']).options,
    { data: 'a', vault: 'b', watch: true, json: true });
  assert.equal(parseArgs(['--data', 'a']).error, '--vault DIR is required');
  assert.equal(parseArgs(['--vault', 'b']).error, '--data ROOT is required');
  assert.equal(parseArgs(['--data']).error, '--data requires a directory');
  assert.equal(parseArgs(['--into', 'b']).error, 'unknown option --into');
  assert.equal(parseArgs(['-h']).help, true);
});

test('the CLI reports usage, success and failure with distinct codes', async t => {
  const { at, data, vault, store } = workspace(t);
  seed(store);
  const written = [];
  const capture = stream => {
    const original = stream.write;
    stream.write = chunk => { written.push(String(chunk)); return true; };
    t.after(() => { stream.write = original; });
  };
  capture(process.stdout);
  capture(process.stderr);

  assert.equal(await main(['--data', data]), EXIT.USAGE);
  assert.equal(await main(['--data', data, '--vault', vault, '--json']), EXIT.OK);
  assert.equal(await main(['--data', data, '--vault', at('absent')]), EXIT.FAILED);

  const json = written.find(chunk => chunk.startsWith('{'));
  assert.equal(JSON.parse(json).counts.tasks, 3);
  assert.ok(written.join('').includes('--vault DIR is required'));
});

test('--watch re-projects on the refresh interval', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  assert.equal(REFRESH_MS, 5 * 60 * 1000);

  const receipts = [];
  let resume;
  const idle = new Promise(done => { resume = done; });
  const handle = watch({ data, vault }, {
    intervalMs: 5,
    onReceipt: receipt => {
      receipts.push(receipt);
      if (receipts.length === 2) resume();
    },
    onIdle: () => {},
  });
  t.after(() => handle.stop());

  await handle.started;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].files.written, 7);

  store.apply(task('8003', { status: 'todo', priority: 'low', project: 'telepty' }));
  await idle;
  handle.stop();
  assert.equal(receipts.length, 2);
  // The second cycle saw the new task and rewrote only what moved.
  assert.equal(receipts[1].counts.tasks, 4);
  assert.ok(receipts[1].files.written > 0);
  assert.ok(receipts[1].files.unchanged > 0);
  assert.match(read(statusFile(vault, 'todo')), /current#8003/);
});

test('a failing cycle is reported and the refresh continues', async t => {
  const { at, data, vault } = workspace(t);
  const errors = [];
  let resume;
  const settled = new Promise(done => { resume = done; });
  const handle = watch({ data, vault: at('absent') }, {
    intervalMs: 5,
    onError: error => {
      errors.push(error);
      if (errors.length === 2) resume();
    },
  });
  t.after(() => handle.stop());

  await settled;
  handle.stop();
  assert.ok(errors.length >= 2);
  assert.match(errors[0].message, /--vault directory does not exist/);
  assert.equal(exists(join(vault, '70-Tasks')), false);
});

test('stop() disarms the refresh', async t => {
  const { data, vault, store } = workspace(t);
  seed(store);
  const receipts = [];
  const handle = watch({ data, vault }, { intervalMs: 5, onReceipt: r => receipts.push(r) });
  await handle.started;
  handle.stop();
  const after = receipts.length;
  await new Promise(done => setTimeout(done, 50));
  assert.equal(receipts.length, after);
});
