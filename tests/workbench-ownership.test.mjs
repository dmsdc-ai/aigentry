import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

// Use the same inline client boundary as workbench-history.test.mjs.
const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + 'return boot(); })()';

class Element extends EventTarget {
  attrs = {};
  children = [];
  setAttribute(key, value) { this.attrs[key] = value; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  appendChild(child) { this.children.push(child); }
  replaceChildren(...children) { this.children = children; }
  querySelectorAll() { return []; } // Focus and scrolling are outside this fixture.
  remove() {}
  get textContent() { return this.children.map(child => child.textContent).join(''); }
  set textContent(textContent) { this.replaceChildren({ textContent }); }
}

function nodes(node) {
  return [node, ...(node.children || []).flatMap(nodes)];
}

const taskId = '1366';
const sources = ['current', 'legacy'];
function record(kind, source = 'current', linked = false) {
  const title = source + '-' + kind;
  const common = { title, project: 'demo' };
  const body = kind === 'task'
    ? { ...common, status: 'todo', priority: 'mid', note: 'task text' }
    : { ...common, body: 'note text', tags: 'demo', ...(linked ? { taskId } : {}) };
  return { kind, source, id: kind === 'task' ? taskId : 'route', revision: 1, body };
}
const session = { id: 'sample', role: 'tester', cli: 'none', taskId,
  host: 'local', state: 'running', log: [] };
const prefix = 'aigentry.web.';

async function page(records, { conflicts = [], history = [], sessions = [] } = {}) {
  const root = new Element();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: id => id === 'root' ? root : new Element(),
    createElement: () => new Element(), createElementNS: () => new Element(),
    createTextNode: textContent => ({ textContent }),
  });
  const disk = new Map();
  for (const row of history) {
    const key = row.source === 'legacy' ? JSON.stringify(['A', 'legacy', row.kind, row.id])
      : 'A|' + row.kind + '|' + row.id;
    disk.set(prefix + 'preserved.' + key, JSON.stringify(row));
  }
  const localStorage = {
    get length() { return disk.size; },
    key: index => [...disk.keys()][index] ?? null,
    getItem: key => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, String(value)),
    removeItem: key => disk.delete(key),
  };
  const rows = name => [...disk].filter(([key]) => key.startsWith(prefix + name + '.'))
    .map(([, value]) => JSON.parse(value));
  const posts = [];
  let sequence = 0;
  await runInNewContext(client, {
    document, window: new EventTarget(), localStorage,
    navigator: { onLine: true }, location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    setTimeout() { return 1; }, clearTimeout() {},
    async fetch(path, { method, body }) {
      if (method === 'GET' && ['/api/state', '/api/session-state'].includes(path)) {
        return { ok: true, json: async () => structuredClone({
          ...(path === '/api/state' ? { schemaVersion: 1, storeId: 'A',
            slots: records.length + conflicts.length, records, conflicts, devices: [] } : {}),
          sessions, capabilities: { sessions: !!sessions.length },
          hosts: sessions.length
            ? [{ id: 'local', name: 'Local', state: 'online', capabilities: [] }] : [],
        }) };
      }
      if (method === 'POST') posts.push({ path, payload: JSON.parse(body) });
      // Stop at dispatch. No invented acknowledgement or live network.
      throw new TypeError('synthetic transport closed');
    },
  });
  await turn();
  const controls = () => nodes(root).filter(n => n.attrs?.['data-fid']);
  const find = fid => controls().find(n => n.attrs['data-fid'] === fid);
  function click(target) {
    const el = typeof target === 'string' ? find(target) : target;
    assert.ok(el && !el.disabled, 'missing or disabled control ' + target);
    el.dispatchEvent(new Event('click'));
  }
  function select(rec) {
    click(rec.kind === 'task' ? 'nav:bench' : 'nav:know');
    const row = controls().find(el => el.attrs['data-fid'].endsWith(rec.kind + ':' + rec.id)
      && el.textContent.includes(rec.body.title));
    click(row);
    assert.equal(find('detail-head')?.textContent, rec.body.title);
  }
  const restores = () => controls().filter(el => el.attrs['data-fid'].startsWith('keep:') && !el.disabled);
  function noWrites() {
    assert.deepEqual(posts, []);
    assert.deepEqual(rows('queue'), []);
  }
  return { root, posts, rows, find, click, select, restores, noWrites };
}

function preserved(rec, title, tagged = true) {
  const { kind, id, source } = rec;
  return { storeId: 'A', kind, id, ...(tagged ? { source } : {}),
    items: [{ label: '내 버전 · 충돌 정리 시점', at: 1700000000000, body: { ...rec.body, title } }] };
}

function assertPost(p, path, rec, body, slot) {
  assert.equal(p.posts.length, 1);
  const { changeId, ...payload } = p.posts[0].payload;
  assert.match(changeId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  assert.equal(p.posts[0].path, path);
  assert.deepEqual(payload, { kind: rec.kind, id: rec.id, source: rec.source,
    base: rec.revision, body, ...(slot == null ? {} : { slot }) });
}

for (const kind of ['task', 'note']) {
  const current = record(kind);
  const legacy = record(kind, 'legacy');
  test(kind + ' untagged conflict history remains safe with two possible owners', async () => {
    const row = preserved(current, 'unknown-owner', false);
    const p = await page([current, legacy], { history: [row] });
    for (const rec of [current, legacy]) {
      p.select(rec);
      const actions = p.restores();
      if (actions.length) p.click(actions[0]);
      await turn();
      p.noWrites();
      assert.equal(actions.length, 0, 'ambiguous history offered for direct restore');
    }
    assert.ok(p.rows('preserved').some(r => r.items.some(i => i.body.title === 'unknown-owner')
      && !sources.includes(r.source)), 'retain the unassigned version');
  });

  for (const paired of [false, true]) {
    test(kind + (paired ? ' tagged histories stay separate' : ' unique current history restores'), async () => {
      const row = preserved(current, 'previous-current', paired);
      if (!paired) row.items[0].label = '되돌리기 전 버전';
      const other = preserved(legacy, 'previous-legacy');
      const p = await page(paired ? [legacy, current] : [current],
        { history: paired ? [row, other] : [row] });
      if (paired) {
        p.select(legacy);
        assert.equal(p.restores().length, 0);
      }
      p.select(current);
      assert.equal(p.restores().length, 1);
      p.click(p.restores()[0]);
      await turn();
      assertPost(p, '/api/change', current, row.items[0].body);
      const saved = p.rows('preserved');
      assert.ok(saved.some(r => r.source === 'current' && r.kind === kind && r.id === current.id
        && r.items.some(i => i.body.title === current.body.title)), 'tag the restore preimage');
      if (paired) assert.deepEqual(saved.find(r => r.source === 'legacy')?.items.map(i => i.body),
        other.items.map(i => i.body));
    });
  }

  test(kind + ' a new current resolution cannot claim or erase older ambiguous history', async () => {
    const older = preserved(current, 'unknown-owner', false);
    const conflict = { slot: 3, changeId: 'new-proposal', source: 'current', kind,
      id: current.id, base: 0, head: 1, body: { ...current.body, title: 'new-version' } };
    const p = await page([current, legacy], { history: [older], conflicts: [conflict] });
    p.click('nav:sync');
    p.click('cq:3');
    p.click('cf:server');
    await turn();
    assertPost(p, '/api/resolve', current, current.body, 3);
    const rows = p.rows('preserved');
    const owners = title => rows.flatMap(row => row.items
      .filter(item => item.body.title === title)
      .map(item => Object.hasOwn(item, 'source') ? item.source : row.source));
    assert.deepEqual(owners('new-version'), ['current']);
    const unknown = owners('unknown-owner');
    assert.ok(unknown.length && unknown.every(source => !sources.includes(source)));
  });

  for (const count of [1, 2]) {
    for (const choice of ['mine', 'server']) {
      test(kind + ' resolve slot ' + (count + 1) + ' of ' + count + ' open conflicts using ' + choice, async () => {
        const conflicts = Array.from({ length: count }, (_, i) => ({
          slot: i + 2, changeId: 'edit-' + i, source: current.source, kind, id: current.id,
          base: 0, head: current.revision, body: { ...current.body, title: 'proposal-' + i },
        }));
        const target = conflicts.at(-1);
        const p = await page([current], { conflicts });
        p.click('nav:sync');
        for (const c of conflicts) assert.ok(p.find('cq:' + c.slot));
        p.click('cq:' + target.slot);
        const detail = p.root.textContent;
        p.click('cf:' + choice);
        await turn();
        const mine = choice === 'mine';
        assertPost(p, '/api/resolve', current, mine ? target.body : current.body, target.slot);
        assert.ok(detail.includes(target.body.title), 'show the selected proposal');
        assert.match(detail, new RegExp('(?:슬롯|slot|#)\\s*#?' + target.slot + '\\b', 'i'));
        const kept = mine ? current.body : target.body;
        assert.ok(p.rows('preserved').some(r => r.kind === kind && r.id === current.id
          && r.items.some(i => i.body.title === kept.title)), 'retain the other side');
      });
    }
  }
}

const twins = sources.map(source => record('task', source));
const linked = record('note', 'current', true);
const available = el => !!el && !el.disabled;

for (const source of sources) {
  test(source + ' note cannot infer task ownership from its own source', async () => {
    const note = record('note', source, true);
    const p = await page([...twins, note]);
    p.select(note);
    assert.equal(available(p.find('lt:' + taskId)), false);
    assert.ok(p.root.textContent.includes(taskId), 'keep the unresolved reference visible');
    for (const task of twins) {
      p.select(task);
      assert.equal(available(p.find('kn:' + note.id)), false);
      assert.ok(!p.find('att:' + note.id)?.checked);
    }
    p.noWrites();
  });

  for (const via of ['task', 'note']) {
    test(source + ' duplicate task cannot claim a note via ' + via, async () => {
      const note = record('note');
      const task = record('task', source);
      const p = await page([task, ...twins.filter(t => t.source !== source), note]);
      p.select(task);
      if (via === 'note') p.select(note);
      const action = p.find(via === 'task' ? 'att:' + note.id : 'attach-current');
      if (available(action)) {
        if (via === 'task') {
          action.checked = true;
          action.dispatchEvent(new Event('change'));
        } else p.click(action);
      }
      await turn();
      p.noWrites();
    });
  }

  test('unique ' + source + ' task and note navigate in both directions', async () => {
    const task = record('task', source);
    const p = await page([task, linked]);
    p.select(task);
    p.click('kn:' + linked.id);
    assert.equal(p.find('detail-head')?.textContent, linked.body.title);
    p.click('lt:' + taskId);
    assert.equal(p.find('detail-head')?.textContent, task.body.title);
    p.noWrites();
  });

  test('attach a current note to the unique ' + source + ' task', async () => {
    const task = record('task', source);
    const note = record('note');
    const p = await page([task, note]);
    p.select(task);
    p.select(note);
    p.click('attach-current');
    await turn();
    assertPost(p, '/api/change', note, linked.body);
  });

  test('session opens the unique ' + source + ' task', async () => {
    const task = record('task', source);
    const p = await page([task], { sessions: [session] });
    p.select(task);
    p.click('opensess');
    await turn();
    p.click('opentask');
    assert.equal(p.find('detail-head')?.textContent, task.body.title);
    p.noWrites();
  });
}

test('a session with only a task ID cannot identify one of two heads', async () => {
  const p = await page(twins, { sessions: [session] });
  p.click('nav:sess');
  await turn();
  p.click('sess:' + session.id);
  assert.equal(available(p.find('opentask')), false);
  for (const task of twins) {
    assert.ok(!p.find('detail-head').textContent.includes(task.body.title));
  }
  for (const task of twins) {
    p.select(task);
    assert.equal(available(p.find('opensess')), false);
  }
  p.noWrites();
});
