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

const view = { sessions: [], hosts: [], devices: [], capabilities: { sessions: false } };
const slots = rows => rows.map(row => row.slot).sort((a, b) => a - b);
const prefix = 'aigentry.web.';

async function page(store) {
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
          const state = buildState(store, view);
          reads.push({ after: posts.length, state });
          return json(state);
        }
        assert.equal(method, 'POST');
        assert.equal(path, '/api/resolve');
        const payload = JSON.parse(body);
        const result = applyResolve(store, payload);
        posts.push({ payload, result });
        return json(result);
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
    return column('theirs');
  }
  return { window, click, review, find, rows, posts, reads };
}

for (const kind of ['task', 'note']) {
  for (const choice of ['mine', 'server']) {
    for (const scenario of ['stable', 'peer before click', 'peer before manual sync']) {
      test(kind + ' historical sibling / ' + choice + ' / ' + scenario, async t => {
        const dir = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-sibling-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const store = openDataStore(dir);
        const key = { source: 'current', kind, id: kind === 'task' ? '1366' : 'sibling' };
        function write(title, base, status) {
          const body = kind === 'task'
            ? { title, project: 'demo', status: 'todo', priority: 'mid', note: title }
            : { title, project: 'demo', body: title, tags: 'demo' };
          const { receipt } = applyChange(store, { ...key, changeId: title, body, base });
          assert.equal(receipt.status, status);
          return body;
        }
        const original = write('original', 0, 'applied');
        const older = write('older', 0, 'conflict');
        const newest = write('newest', 0, 'conflict');
        const p = await page(store);
        const initial = p.reads.at(-1).state.conflicts;
        assert.deepEqual(slots(initial), [2, 3]);
        assert.ok(initial.every(c => c.head === 1));
        const sibling = initial.find(c => c.slot === 2);
        const audit = () => store.store.snapshot().conflicts;
        function checkResolution(count, slot, base, body, remaining) {
          const created = audit();
          const current = buildState(store, view);
          t.diagnostic(JSON.stringify({ slot, created: created.length, open: slots(current.conflicts),
            sent: p.posts.at(-1)?.payload.base, expected: base, status: p.posts.at(-1)?.result.receipt.status }));
          assert.deepEqual(slots(created), [2, 3], 'only the two original conflicts were created');
          assert.equal(p.posts.length, count);
          const { payload, result } = p.posts.at(-1);
          assert.deepEqual(payload, { ...key, slot, base, body, changeId: payload.changeId });
          assert.equal(result.conflict, false);
          assert.equal(result.receipt.status, 'applied');
          assert.equal(result.receipt.changeId, 'r' + slot + '.' + payload.changeId);
          assert.equal(p.reads.at(-1).after, count, 'client reread after acknowledgement');
          assert.deepEqual(p.reads.at(-1).state, current);
          assert.deepEqual(current.conflicts, remaining);
          assert.deepEqual(current.records, [{ ...key, revision: base + 1, body }]);
          assert.deepEqual(p.rows('queue'), []);
        }

        await p.review(3, newest, original);
        await p.click('cf:mine');
        checkResolution(1, 3, 1, newest, [sibling]);
        let label = await p.review(2, older, newest);
        const stale = scenario !== 'stable';
        let displayed = newest;
        if (stale) {
          const queued = scenario === 'peer before manual sync';
          if (queued) {
            p.window.dispatchEvent(new Event('offline'));
            await p.click('cf:' + choice);
            assert.equal(p.posts.length, 1);
          }
          displayed = write('peer', 2, 'applied');
          await p.click(queued ? 'top:online' : 'cf:' + choice);
          const fresh = buildState(store, view);
          t.diagnostic(JSON.stringify({ stalePosts: p.posts.length - 1, created: audit().length,
            open: slots(fresh.conflicts) }));
          assert.equal(p.posts.length, 1, 'new head needs a fresh choice');
          assert.deepEqual(slots(audit()), [2, 3]);
          assert.deepEqual(fresh.conflicts, [sibling]);
          assert.deepEqual(fresh.records, [{ ...key, revision: 3, body: displayed }]);
          assert.deepEqual(p.reads.at(-1).state, fresh);
          await p.click('nav:sync');
          for (const row of p.rows('queue')) await p.click('q:cancel:' + row.seq);
          label = await p.review(2, older, displayed);
        }
        await p.click('cf:' + choice);
        checkResolution(2, 2, stale ? 3 : 2, choice === 'mine' ? older : displayed, []);
        assert.doesNotMatch(label, /head\s*1\b/i, 'server column must not label the current record as revision 1');
        await p.click('nav:sync');
        const beforeSync = p.reads.length;
        await p.click('conn');
        assert.ok(p.reads.length > beforeSync, 'manual sync rereads the closed slots');
        assert.equal(p.posts.length, 2);
        assert.equal(p.find('top:conf'), undefined);
        assert.equal(p.find('cq:2'), undefined);
        assert.equal(p.find('cq:3'), undefined);
        const reopened = openDataStore(dir);
        assert.deepEqual(buildState(reopened, view), p.reads.at(-1).state);
        assert.equal(reopened.store.snapshot().conflicts.length, 2);
        assert.equal(reopened.store.snapshot().slots, stale ? 6 : 5);
      });
    }
  }
}
