import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyChange, applyResolve, buildState, openDataStore } from '../apps/server/store-api.mjs';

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

async function page(localStorage, fetch, crypto) {
  const root = new Element();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: id => id === 'root' ? root : new Element(),
    createElement: () => new Element(), createElementNS: () => new Element(),
    createTextNode: textContent => ({ textContent }),
  });
  await runInNewContext(client, {
    document, window: new EventTarget(), localStorage, fetch, crypto,
    navigator: { onLine: true }, location: { hostname: 'localhost' },
    setTimeout() { return 1; }, clearTimeout() {},
  });
  await turn();
  return fid => {
    const el = nodes(root).find(n => n.attrs?.['data-fid'] === fid);
    assert.ok(el && !el.disabled, 'missing or disabled control ' + fid);
    el.dispatchEvent(new Event('click'));
  };
}

const view = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };
const record = { source: 'current', kind: 'task', id: '1366' };
const head = { title: 'Original', project: 'demo', status: 'todo', priority: 'mid', note: '' };
const proposal = { ...head, title: 'Proposed', note: 'Keep this text' };

function reply(data, status = 200) {
  return { ok: status === 200, status, json: async () => JSON.parse(JSON.stringify(data)) };
}

async function restartAfterLoss(t, scenario, choice = 'mine') {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-ack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let server = openDataStore(root);
  const state = () => buildState(server, view);
  applyChange(server, { ...record, changeId: 'seed', base: 0, body: head });
  const conflict = applyChange(server, { ...record, changeId: 'proposal', base: 0, body: proposal });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.receipt.slot, 2);

  const disk = new Map();
  const prefix = 'aigentry.web.';
  const localStorage = {
    get length() { return disk.size; },
    key: index => [...disk.keys()][index] ?? null,
    getItem: key => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, String(value)),
    removeItem: key => disk.delete(key),
  };
  const rows = name => [...disk].filter(([key]) => key.startsWith(prefix + name + '.'))
    .map(([, value]) => JSON.parse(value));
  const posts = [], receipts = [], errors = [], reads = [];
  let sequence = 0;
  const crypto = { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') };
  async function fetch(path, { method, body }) {
    if (method === 'GET' && path === '/api/session-state') return reply(view);
    if (method === 'GET' && path === '/api/state') {
      const snapshot = state();
      // Model a replacement at the same slot with only its proposal ID changed.
      if (scenario === 'replaced' && posts.length) snapshot.conflicts[0].changeId = 'replacement';
      reads.push(snapshot.conflicts.map(c => c.changeId));
      return reply(snapshot);
    }
    const request = JSON.parse(body);
    posts.push({ method, path, request });
    if (method !== 'POST' || path !== '/api/resolve') return reply({ error: 'unexpected route' }, 400);
    if (posts.length === 1 && scenario !== 'committed') throw new TypeError('lost before delivery');
    let result;
    try {
      result = applyResolve(server, request);
    } catch (error) {
      errors.push(error.status);
      return reply({ error: error.message }, error.status || 500);
    }
    receipts.push(result.receipt);
    if (posts.length === 1) throw new TypeError('lost after commit');
    return reply(result);
  }

  const click = await page(localStorage, fetch, crypto);
  click('nav:sync');
  click('cq:2');
  click('cf:' + choice);
  await turn();
  assert.equal(posts.length, 1);
  const { changeId } = posts[0].request;
  assert.ok(changeId);
  const request = { ...record, changeId, slot: 2, base: 1, body: choice === 'mine' ? proposal : head };
  assert.deepEqual(posts[0], { method: 'POST', path: '/api/resolve', request });
  function pending() {
    const queue = rows('queue');
    assert.equal(queue.length, 1);
    const [row] = queue;
    assert.equal(row.storeId, server.storeId);
    assert.equal(row.proposalId, 'proposal');
    for (const key of Object.keys(request)) assert.deepEqual(row[key], request[key], key);
    assert.deepEqual(rows('audit'), []);
    return row;
  }
  assert.ok(!pending().fatal);
  assert.deepEqual(errors, []);
  if (scenario === 'committed') {
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].changeId, 'r2.' + changeId);
    assert.equal(receipts[0].status, 'applied');
    assert.equal(receipts[0].durable, true);
    assert.equal(receipts[0].duplicate, false);
    assert.equal(receipts[0].slot, 3);
  } else {
    assert.equal(state().slots, 2);
    // Identical resulting body and revision cannot establish who closed the slot.
    if (scenario === 'peer') applyResolve(server, { ...request, changeId: 'peer' });
  }

  server = openDataStore(root, { existing: true });
  const before = server.store.snapshot();
  const open = scenario === 'replaced';
  assert.equal(before.slots, open ? 2 : 3);
  assert.equal(state().records[0].revision, open ? 1 : 2);
  assert.deepEqual(state().records[0].body, open ? head : request.body);
  assert.equal(state().conflicts.length, open ? 1 : 0);
  const sync = await page(localStorage, fetch, crypto);
  assert.equal(posts.length, 1, 'boot must not automatically submit a resolution');
  pending();
  sync('nav:sync');
  const count = reads.length;
  sync(choice === 'mine' ? 'conn' : 'top:online');
  await turn();
  assert.deepEqual(reads[count], open ? ['replacement'] : [], 'fresh manual state read');
  assert.deepEqual(server.store.snapshot(), before, 'manual sync must not add a commit');
  for (const post of posts.slice(1)) assert.deepEqual(post, posts[0], 'immutable replay');
  return { rows, posts, receipts, errors, pending };
}

for (const choice of ['mine', 'server']) {
  test('manual sync recovers lost resolution ACK after restart using ' + choice, async t => {
    const { rows, posts, receipts, errors } = await restartAfterLoss(t, 'committed', choice);
    assert.deepEqual(errors, []);
    assert.equal(posts.length, 2, 'manual sync must replay the original resolution once');
    assert.deepEqual(receipts.slice(1), [{ ...receipts[0], duplicate: true }]);
    assert.deepEqual(rows('queue'), [], 'retire the acknowledged resolution');
    assert.deepEqual(rows('audit').map(r => [r.action, r.kind, r.id]), [['resolve', 'task', record.id]]);
  });
}

test('peer closure with the same body cannot acknowledge our pending resolution', async t => {
  const { posts, receipts, errors, pending } = await restartAfterLoss(t, 'peer');
  assert.deepEqual(receipts, []);
  assert.ok(posts.length <= 2);
  assert.deepEqual(errors, posts.length === 2 ? [409] : []);
  pending();
});

test('manual sync never sends a resolution for a superseded proposal', async t => {
  const { posts, pending } = await restartAfterLoss(t, 'replaced');
  assert.equal(posts.length, 1, 'no second POST for a different proposal at slot 2');
  pending();
});
