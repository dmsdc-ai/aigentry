import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyChange, applyResolve, buildState, openDataStore } from '../apps/server/store-api.mjs';

import { backup, restore } from '../modules/recovery/backup.mjs';

// Each case builds its own store in a private folder and is its only writer, so
// it holds the offline window. It takes the pinned state itself, from a snapshot
// made when writing stopped.
const WINDOW = 'test:workbench-branch';
const pinned = ({ slots, bytes }) => ({ window: WINDOW, sourceState: { slots, bytes } });

// A copy can return without being verified, so one that must succeed says so.
function verified(receipt) {
  assert.equal(receipt.verified, true, receipt.reason ?? '');
  return receipt;
}

// Standalone inline-client harness adapted from the sibling fixture.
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

const view = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };
const slots = rows => rows.map(row => row.slot).sort((a, b) => a - b);
const prefix = 'aigentry.web.';

async function page(origin, beforeAccept, scenario) {
  const window = new EventTarget();
  const root = new Element();
  const document = Object.assign(new EventTarget(), {
    hidden: false, visibilityState: 'visible',
    getElementById: id => id === 'root' ? root : new Element(),
    createElement: () => new Element(), createElementNS: () => new Element(),
    createTextNode: textContent => ({ textContent }),
  });
  const disk = new Map();
  const localStorage = {
    get length() { return disk.size; },
    key: index => [...disk.keys()][index] ?? null,
    getItem: key => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, String(value)),
    removeItem: key => disk.delete(key),
  };
  const rows = name => [...disk].filter(([key]) => key.startsWith(prefix + name + '.'))
    .map(([, value]) => JSON.parse(value));
  const posts = [], reads = [], errors = [];
  let sequence = 0;
  await runInNewContext(client, {
    document, window, localStorage,
    navigator: { onLine: true }, location: { hostname: 'localhost' },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
    setTimeout() { return 1; }, clearTimeout() {},
    async fetch(path, { method, body }) {
      const json = data => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(data)) });
      try {
        if (method === 'GET' && path === '/api/session-state') return json(view);
        if (method === 'GET' && path === '/api/state') {
          const state = buildState(origin.server, view);
          reads.push({ after: posts.length, state });
          return json(state);
        }
        assert.equal(method, 'POST');
        assert.equal(path, '/api/resolve');
        const payload = JSON.parse(body);
        // The client has serialized its actual choice. No other GET can
        // intervene between this synchronous barrier and server acceptance.
        if (!posts.length) beforeAccept(payload, reads);
        const post = { payload };
        posts.push(post);
        if (posts.length === 1 && scenario === 'lost request') {
          return Promise.reject(new Error('synthetic request loss'));
        }
        try {
          post.result = applyResolve(origin.server, payload);
          if (posts.length === 1 && scenario === 'lost reply') {
            return Promise.reject(new Error('synthetic reply loss'));
          }
          return json(post.result);
        } catch (error) {
          if (![409, 412].includes(error.status)) throw error;
          post.status = error.status;
          return { ok: false, status: error.status, json: async () => ({ error: error.message }) };
        }
      } catch (error) {
        errors.push(error);
        throw error;
      }
    },
  });
  await turn();
  const find = fid => nodes(root).find(n => n.attrs?.['data-fid'] === fid);
  async function click(fid) {
    const el = find(fid);
    assert.ok(el && !el.disabled, 'available control ' + fid);
    el.dispatchEvent(new Event('click'));
    await turn();
    if (errors.length) throw errors[0];
  }
  async function review(slot, mine, server) {
    await click('nav:sync');
    await click('cq:' + slot);
    const panel = nodes(root).find(n => n.className === 'conflict');
    assert.ok(panel, 'visible comparison');
    const column = side => nodes(panel).find(n => n.className === 'ver ' + side)?.textContent;
    assert.ok(column('mine')?.includes(mine.title), 'selected proposal');
    assert.ok(column('theirs')?.includes(server.title), 'current record');
    assert.ok(column('mine').includes(mine.note ?? mine.body));
    assert.ok(column('theirs').includes(server.note ?? server.body));
  }
  return { click, review, rows, posts, reads };
}

async function exercise(t, kind, choice, scenario) {
  let ready = false;
  t.after(() => {
    if (!ready) t.diagnostic(JSON.stringify({ scenario, kind, choice,
      preconditions: false, wrongClosure: null, appended: null }));
  });
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-branch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'origin');
  const journal = join(root, 'store');
  const prefixCopy = join(dir, 'prefix');
  const originalCopy = join(dir, 'reviewed');
  const origin = { server: openDataStore(root) };
  const state = () => buildState(origin.server, view);
  const snapshot = () => origin.server.store.snapshot();
  const key = { source: 'current', kind, id: kind === 'task' ? '1366' : 'generation' };
  const body = title => kind === 'task'
    ? { title, project: 'demo', status: 'todo', priority: 'mid', note: title + ' detail' }
    : { title, project: 'demo', body: title + ' detail', tags: 'demo' };
  function write(title, base, status) {
    const change = { ...key, changeId: title, base, body: body(title) };
    const { receipt } = applyChange(origin.server, change);
    assert.equal(receipt.status, status);
    return change.body;
  }

  const head = write('original', 0, 'applied');
  const branch = scenario === 'restore' || scenario === 'lost request';
  if (branch) {
    assert.equal(verified(backup(journal, prefixCopy, pinned(snapshot()))).slots, 1);
  }
  const mine = write('proposal', 0, 'conflict');
  const replacement = { ...mine, [kind === 'task' ? 'note' : 'body']: 'other detail' };
  const reviewed = state();
  const original = snapshot();
  assert.deepEqual(reviewed.conflicts, [
    { ...key, slot: 2, changeId: 'proposal', base: 0, head: 1, body: mine },
  ]);
  const selected = choice === 'mine' ? mine : head;
  const alternative = choice === 'mine' ? head : mine;
  let before, history, readCount;
  const p = await page(origin, (payload, reads) => {
    assert.ok(reads.length > readCount, 'fresh read after choice');
    assert.deepEqual(reads.at(-1).state, reviewed);
    assert.deepEqual(state(), reviewed);
    assert.ok(payload.changeId);
    for (const [field, value] of Object.entries({ ...key, slot: 2, base: 1, body: selected })) {
      assert.deepEqual(payload[field], value);
    }
    if (branch) {
      // All store operations are synchronous. Retire the only handle before moving the tree.
      origin.server = null;
      renameSync(journal, originalCopy);
      assert.equal(existsSync(journal), false);
      assert.equal(verified(restore(prefixCopy, journal, { window: WINDOW })).slots, 1);
      origin.server = openDataStore(root, { existing: true });
      assert.deepEqual(snapshot().history, original.history.slice(0, 1));
      const { receipt } = applyChange(origin.server, {
        ...key, changeId: 'proposal', base: 0, body: replacement,
      });
      assert.equal(receipt.status, 'conflict');
      assert.equal(state().storeId, reviewed.storeId);
      assert.deepEqual(state().records, reviewed.records);
      assert.deepEqual(state().conflicts, [{ ...reviewed.conflicts[0], body: replacement }]);
      assert.notDeepEqual(replacement, mine);
      // The moved tree must still hold what it held before the page was opened.
      assert.equal(verified(backup(originalCopy, join(dir, 'archive'), pinned(original))).slots, 2);
    } else if (scenario === 'peer closure') {
      const peer = applyResolve(origin.server, {
        ...key, slot: 2, base: 1, changeId: 'closer', body: alternative,
      });
      assert.equal(peer.receipt.status, 'applied');
      assert.deepEqual(state().records, [{ ...key, revision: 2, body: alternative }]);
      assert.deepEqual(state().conflicts, []);
      assert.deepEqual(snapshot().conflicts, original.conflicts);
    }
    before = state();
    history = snapshot();
  }, scenario);

  await p.review(2, mine, head);
  readCount = p.reads.length;
  await p.click('cf:' + choice);
  assert.equal(p.posts.length, 1, 'first dispatch');
  const [{ payload, result }] = p.posts;
  const preserved = () => p.rows('preserved').flatMap(row => row.items.map(item => item.body));
  const sync = async () => {
    await p.click('nav:sync');
    await p.click('conn');
  };
  const retained = () => {
    const queue = p.rows('queue');
    assert.equal(queue.length, 1);
    for (const field of ['changeId', 'slot', 'base', 'body', ...Object.keys(key)]) {
      assert.deepEqual(queue[0][field], payload[field]);
    }
    assert.deepEqual(p.rows('audit'), []);
    assert.deepEqual(preserved(), [alternative]);
  };

  if (branch || scenario === 'peer closure') {
    if (scenario === 'lost request') {
      assert.deepEqual(snapshot(), history);
      retained();
      const reads = p.reads.length;
      await sync();
      assert.ok(p.reads.slice(reads).some(row =>
        row.state.conflicts.some(c => c.slot === 2 && (c.body.note ?? c.body.body) === 'other detail')),
      'manual sync observed replacement');
    }
    ready = true;
    const checkHeld = () => {
      const after = state();
      const appended = snapshot().slots - history.slots;
      const wrongClosure = branch && !slots(after.conflicts).includes(2);
      t.diagnostic(JSON.stringify({ scenario, kind, choice, preconditions: true,
        appended, wrongClosure, open: slots(after.conflicts), pending: p.rows('queue').length }));
      assert.deepEqual({ appended, wrongClosure }, { appended: 0, wrongClosure: false });
      assert.deepEqual(snapshot(), history);
      assert.deepEqual(after, before);
      retained();
    };
    checkHeld();
    await sync();
    checkHeld();
    assert.deepEqual(openDataStore(root, { existing: true }).store.snapshot(), history);
    return;
  }

  ready = scenario === 'stable';
  assert.equal(result.receipt.status, 'applied');
  assert.equal(result.receipt.duplicate, false);
  assert.equal(snapshot().slots, 3);
  assert.deepEqual(snapshot().history.slice(0, 2), original.history);
  assert.deepEqual(snapshot().conflicts, original.conflicts);
  assert.deepEqual(state().records, [{ ...key, revision: 2, body: selected }]);
  assert.deepEqual(state().conflicts, []);
  assert.deepEqual(preserved(), [alternative]);
  if (scenario === 'stable') {
    assert.deepEqual(p.rows('queue'), []);
    return;
  }

  retained();
  const later = write('later', 2, 'applied');
  const prior = snapshot();
  assert.ok(origin.server.store.compact().checkpoint >= result.receipt.slot);
  origin.server = openDataStore(root, { existing: true });
  const saved = snapshot();
  assert.deepEqual(saved.history, prior.history);
  assert.deepEqual(saved.conflicts, original.conflicts);
  assert.deepEqual(state().records, [{ ...key, revision: 3, body: later }]);
  assert.deepEqual(state().conflicts, []);
  ready = true;
  await sync();
  assert.equal(p.posts.length, 2);
  assert.deepEqual(p.posts[1].payload, payload);
  assert.deepEqual(p.posts[1].result.receipt, { ...result.receipt, duplicate: true });
  assert.deepEqual(p.rows('queue'), []);
  assert.deepEqual(snapshot(), saved);
  await sync();
  assert.equal(p.posts.length, 2);
  assert.deepEqual(snapshot(), saved);
  assert.deepEqual(preserved(), [alternative]);
}

for (const scenario of ['restore', 'lost request', 'lost reply', 'peer closure', 'stable']) {
  for (const kind of ['task', 'note']) {
    for (const choice of ['mine', 'server']) {
      test(['branch', scenario, kind, choice].join(' / '), async t => {
        await exercise(t, kind, choice, scenario);
      });
    }
  }
}
