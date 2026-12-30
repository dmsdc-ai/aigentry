import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRow } from '../modules/knowledge/mapping.mjs';
import { importQueue, openKnowledgeStore } from '../modules/knowledge/importer.mjs';
import { project } from '../modules/knowledge/projector.mjs';
import { openStore } from '../modules/tasks/store.mjs';

const conflict = { id: 20, status: 'done', state: 'pending' };
const queueRows = {
  tasks: [{ id: 10, project: 'atlas' }, { id: 11, status: 'done' }],
  completed: [
    { id: 10, project: 'atlas' },
    { id: 19, title: 'HiddenLabel@example.com', project: '../HiddenProject', note: 'HiddenNote' },
    { id: 11, status: 'pending' }, { id: 12, state: 'in_progress' },
    { id: 13, status: 'failed' }, { id: 14, status: ' QA ', state: 'qa' },
    { id: 15, status: null }, { id: 16, state: null },
    { id: 17, status: ' ' }, { id: 18, state: 'unmapped' },
    { id: 21, state: 'done' }, { id: 22, status: 0 }, conflict,
  ],
};

const groups = {
  todo: ['current#10', 'legacy#11', 'legacy#15', 'legacy#16', 'legacy#17', 'legacy#18', 'legacy#22'],
  doing: ['legacy#12'],
  review: ['legacy#13', 'legacy#14'],
  done: ['current#11', 'legacy#10', 'legacy#19', 'legacy#21'],
};
const privateText = /HiddenLabel|HiddenProject|HiddenNote/i;

test('only legacy rows default to done when both keys are absent', () => {
  for (const source of ['current', 'legacy']) {
    const result = projectRow({ id: 10 }, source);
    assert.equal(result.record.fields.status, source === 'legacy' ? 'done' : 'todo');
  }
});

test('present aliases preserve existing mapping, fallback and disagreement rules', () => {
  for (const source of ['current', 'legacy']) {
    for (const key of ['status', 'state']) {
      for (const value of [null, undefined, '', '  ', 0, false, {}, [], 'unmapped', 'pending']) {
        assert.equal(projectRow({ id: 10, [key]: value }, source).record.fields.status, 'todo',
          source + ' ' + key + '=' + JSON.stringify(value));
      }
      for (const [value, expected] of [['done', 'done'], ['failed', 'review'], ['active', 'doing']]) {
        assert.equal(projectRow({ id: 10, [key]: value }, source).record.fields.status, expected);
      }
    }
    assert.equal(projectRow({ id: 10, status: null, state: 'qa' }, source).record.fields.status, 'review');
    assert.deepEqual(projectRow(conflict, source), { ok: false, reason: 'status-aliases-disagree' });
  }
});

function workspace(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'legacy-completion-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const queue = join(root, 'queue.json');
  const data = join(root, 'data');
  const vault = join(root, 'vault');
  fs.mkdirSync(vault, { mode: 0o700 });
  const load = rows => {
    fs.writeFileSync(queue, JSON.stringify(rows), { mode: 0o600 });
    return importQueue({ queue, data });
  };
  return { load, data, vault, snapshot: () => openKnowledgeStore(data).snapshot() };
}

test('committed scopes, redaction and unchanged reimport', async t => {
  const { load, snapshot } = workspace(t);
  const first = await load(queueRows);
  assert.equal(first.counts.created, 14);
  assert.deepEqual(first.skipped, [{ source: 'legacy', reason: 'status-aliases-disagree' }]);
  assert.deepEqual(first.withheld, [{ source: 'legacy', id: '19', fields: ['title', 'project'] }]);
  const before = snapshot();
  const hidden = before.records.find(r => r.source === 'legacy' && r.id === '19');
  assert.equal(hidden.body.title, '#19');
  assert.equal(hidden.body.project, '');
  const again = await load(queueRows);
  assert.equal(again.counts.unchanged, 14);
  assert.deepEqual(snapshot(), before);
  assert.doesNotMatch(JSON.stringify([first, again, before]), privateText);
  const actual = before.records.map(r => r.source + '#' + r.id + ' ' + r.body.status);
  const expected = Object.entries(groups).flatMap(([status, ids]) => ids.map(id => id + ' ' + status));
  assert.deepEqual(actual.sort(), expected.sort());
});

test('wiki tables list each scoped task exactly once in its group', async t => {
  const { load, data, vault } = workspace(t);
  await load(queueRows);
  const receipt = await project({ data, vault, openStore });
  assert.deepEqual(receipt.refused, []);
  assert.doesNotMatch(JSON.stringify(receipt), privateText);
  const read = file => {
    const page = fs.readFileSync(join(vault, file + '.md'), 'utf8');
    assert.doesNotMatch(page, privateText);
    return page.split('\n---\n')[1].split('\n');
  };
  const rows = file => read(file).filter(line => /^\| (current|legacy)#/.test(line)).sort();
  const rendered = {};
  const expected = {};
  for (const [status, ids] of Object.entries(groups)) {
    rendered[status] = rows('70-Tasks/by-status/' + status);
    expected[status] = ids.map(id => '| ' + id + ' | ' + (id.endsWith('#10') ? 'atlas' : '—') + ' | mid |').sort();
  }
  assert.deepEqual(rendered, expected);
  assert.deepEqual(rows('10-Projects/by-slug/atlas'), [
    '| current#10 | todo | mid |', '| legacy#10 | done | mid |',
  ]);
  assert.equal(receipt.counts.projects, 1);
  assert.deepEqual(receipt.counts.byStatus, { todo: 7, doing: 1, review: 2, done: 4 });
  const overview = read('70-Tasks/by-status/Overview');
  for (const row of ['| To do | 7 |', '| Doing | 1 |', '| In review | 2 |', '| Done | 4 |']) {
    assert.ok(overview.includes(row), row);
  }
});

test('reimport upgrades an owned todo once and preserves edited and foreign heads', async t => {
  const { load, data, snapshot } = workspace(t);
  // Explicit todo creates the same importer-owned body as the old missing-key default.
  const completed = [{ id: 10 }, { id: 19 }];
  await load({ tasks: [], completed: completed.map(row => ({ ...row, status: 'todo' })) });
  const store = openKnowledgeStore(data);
  const head = id => snapshot().records.find(r => r.source === 'legacy' && r.id === id);
  const edited = head('19');
  store.apply({ changeId: 'manual-edit', source: 'legacy', kind: 'task', id: '19',
    base: edited.revision, body: { ...edited.body, title: 'Local edit', status: 'review' } });
  store.apply({ changeId: 'foreign-create', source: 'legacy', kind: 'task', id: '30', base: 0,
    body: { title: 'Independent', project: '', status: 'doing', priority: 'mid', note: '' } });
  const local = head('19');
  const foreign = head('30');
  assert.equal(local.body.title, 'Local edit');
  assert.equal(foreign.body.status, 'doing');
  const rows = { tasks: [], completed: [...completed, { id: 30 }] };
  const { counts } = await load(rows);
  assert.equal(counts['protected-local-edit'], 1);
  assert.equal(counts['protected-foreign'], 1);
  assert.deepEqual(head('19'), local);
  assert.deepEqual(head('30'), foreign);
  assert.equal(counts.updated, 1);
  assert.equal(head('10').revision, 2);
  assert.equal(head('10').body.status, 'done');
  const upgraded = snapshot();
  assert.equal((await load(rows)).counts.unchanged, 1);
  assert.deepEqual(snapshot(), upgraded);
});
