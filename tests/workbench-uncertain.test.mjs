import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + `
  registerServiceWorker = render = toast = () => {};
  return { boot, state, submitChange, recover, localContext };
})()`;

const id = 'work-context-demo';
const body = summary => ({
  project: 'Demo', title: 'Work context', tags: 'work-context,approved',
  body: 'd0001 r1 2026-12-15 Demo plan-v2 [[decision:d0001]] - ' + summary,
});

function fixture(mode) {
  const storage = new Map();
  const posts = [];
  const conflicts = [];
  let head = { source: 'current', kind: 'note', id, revision: 1, body: body('initial') };
  let sequence = 0;
  let failedReads = 0;

  async function fetch(path, options) {
    const reply = (data, status = 200) => ({
      ok: status === 200, status, json: async () => structuredClone(data),
    });
    if (path === '/api/state' && options.method === 'GET') {
      if (mode === 'unconfirmed' && posts.length >= 2) {
        failedReads++;
        throw new Error('confirmation unavailable');
      }
      return reply({ schemaVersion: 1, storeId: 'local', records: [head], conflicts });
    }
    if (path !== '/api/change' || options.method !== 'POST') throw new Error('unexpected request');
    const change = JSON.parse(options.body);
    posts.push(change);
    if (posts.length === 1) {
      // Only the conflict case commits the original before losing its response.
      if (mode === 'conflict') head = { ...head, revision: 2, body: change.body };
      throw new Error('lost response');
    }
    if (mode === 'rejected') return reply({ error: 'invalid replacement' }, 400);
    if (change.base !== head.revision) {
      conflicts.push({ ...change, slot: 1, head: head.revision });
      return reply({ conflict: true, receipt: 'held' });
    }
    head = { ...head, revision: head.revision + 1, body: change.body };
    return reply({ conflict: false, receipt: 'applied' });
  }

  async function page() {
    const ui = runInNewContext(client, {
      document: { getElementById() { return {}; }, addEventListener() {} },
      navigator: { onLine: true, locks: { request: (_, run) => run({}) } },
      crypto: { randomUUID: () => '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') },
      localStorage: {
        get length() { return storage.size; }, key: i => [...storage.keys()][i],
        getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v),
        removeItem: k => storage.delete(k),
      },
      fetch,
    });
    await ui.boot();
    return ui;
  }
  return { page, posts, get failedReads() { return failedReads; } };
}

for (const mode of ['rejected', 'conflict', 'unconfirmed']) {
  test('work context stays hidden after lost response and edited replay: ' + mode, async () => {
    const server = fixture(mode);
    const writer = await server.page();
    assert.equal(writer.localContext('Demo').revision, 1);
    const edit = summary => writer.submitChange('note', id, body(summary), { base: 1 });
    await edit('first');
    assert.equal(writer.state.online, false);
    await edit('latest');
    assert.equal(server.posts.length, 1);
    assert.equal(writer.localContext('Demo'), '');

    await writer.recover('online');
    assert.deepEqual(server.posts.map(change => change.body), [body('first'), body('latest')]);
    assert.notEqual(server.posts[0].changeId, server.posts[1].changeId);
    if (mode === 'unconfirmed') assert.ok(server.failedReads > 0);

    function checkContext(ui) {
      assert.equal(ui.state.records[0].id, id);
      if (mode === 'rejected') {
        assert.equal(ui.state.queue[0].body.body, body('latest').body);
      } else {
        assert.equal(ui.state.queue.length, 0);
        if (mode === 'conflict') {
          assert.equal(ui.state.records[0].body.body, body('first').body);
          assert.equal(ui.state.conflicts[0].body.body, body('latest').body);
        } else {
          assert.equal(ui.state.records[0].revision, 1, 'only the stale snapshot is available');
        }
      }
      assert.equal(ui.localContext('Demo'), '');
    }
    checkContext(writer);
    checkContext(await server.page());
    assert.equal(server.posts.length, 2);
  });
}
