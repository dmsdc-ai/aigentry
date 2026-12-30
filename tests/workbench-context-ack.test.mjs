import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + `
  render = toast = () => {};
  return { state, openPersist, loadLocal, submitChange, refreshState, recover, localContext };
})()`;

const id = 'work-context-demo';
const body = summary => ({
  project: 'Demo', title: 'Work context', tags: 'work-context,approved',
  body: 'd0001 r1 2026-12-15 Demo plan-v2 [[decision:d0001]] - ' + summary,
});

function fixture(losses = 1) {
  const storage = new Map();
  const posts = [];
  let available = true;
  const reads = [];
  let head = { source: 'current', kind: 'note', id, revision: 1, body: body('initial') };
  const markers = () => [...storage].filter(([key]) => key.includes(':pending:'));
  async function page() {
    const ui = runInNewContext(client, {
      document: { getElementById() { return {}; }, addEventListener() {} },
      navigator: { onLine: true, locks: { request: (_, run) => run({}) } },
      crypto: { randomUUID },
      localStorage: {
        get length() { return storage.size; }, key: i => [...storage.keys()][i],
        getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v),
        removeItem: k => storage.delete(k),
      },
      async fetch(path, options) {
        const reply = data => ({ ok: true, status: 200, json: async () => structuredClone(data) });
        if (path === '/api/state' && options.method === 'GET') {
          if (!available) throw new Error('unconfirmed');
          reads.push(head.revision);
          return reply({ schemaVersion: 1, storeId: 'local', records: [head], conflicts: [] });
        }
        const change = JSON.parse(options.body);
        posts.push({ path, change, reads: reads.length, method: options.method });
        // Transport failure before commit. The UI cannot tell whether it applied.
        if (posts.length <= losses) throw new Error('lost');
        if (change.base !== head.revision) throw new Error('unexpected base');
        head = { ...head, revision: head.revision + 1, body: change.body };
        return reply({ conflict: false, receipt: 'applied' });
      },
    });
    await ui.openPersist();
    await ui.loadLocal();
    await ui.refreshState();
    return { ...ui, edit: summary => ui.submitChange('note', id, body(summary), { base: 1 }) };
  }
  return { page, posts, markers, storage, reads, connect(value) { available = value; } };
}

for (const mode of ['retry', 'merge', 'peer']) {
  test('context after lost response and ' + mode, async () => {
    const { page, posts, markers, storage, reads, connect } = fixture();
    const first = await page();
    const writer = mode === 'peer' ? await page() : first;
    assert.equal(first.localContext('Demo').revision, 1);
    await first.edit('first');
    assert.equal(first.state.online, false);
    assert.equal(first.state.queue.length, 1);
    assert.equal(first.localContext('Demo'), '');
    const lost = markers();
    assert.equal(lost.length, 1);
    assert.equal(JSON.parse(lost[0][1]), 'uncertain');
    assert.ok(lost[0][0].includes(posts[0].change.changeId));
    if (mode === 'merge') {
      await writer.edit('latest');
      assert.equal(writer.state.queue.length, 1);
      assert.equal(posts.length, 1);
      assert.deepEqual(markers(), lost);
    }
    if (mode === 'peer') {
      await writer.edit('latest');
    } else {
      connect(false);
      await writer.recover('online');
      assert.equal(posts.length, 1);
      assert.deepEqual(markers(), lost);
      assert.equal(writer.localContext('Demo'), '');
      connect(true);
      await writer.recover('online');
      assert.ok(posts[1].reads > posts[0].reads);
    }
    assert.deepEqual(posts.map(p => p.method), ['POST', 'POST']);
    assert.equal(reads[posts[1].reads], 2, 'post-ACK GET must read the applied revision');
    assert.deepEqual(posts.map(p => p.path), ['/api/change', '/api/change']);
    const expected = body(mode === 'retry' ? 'first' : 'latest');
    assert.deepEqual(posts[1].change.body, expected);
    assert.equal(writer.state.queue.length, 0);
    await writer.refreshState();
    const fresh = await page();
    assert.equal(fresh.state.records[0].revision, 2);
    assert.equal(fresh.state.records[0].body.body, expected.body);
    assert.equal(fresh.state.conflicts.length, 0);
    if (mode === 'peer') {
      assert.notEqual(posts[0].change.changeId, posts[1].change.changeId);
      assert.deepEqual(markers(), lost);
      assert.equal(writer.localContext('Demo'), '');
      assert.equal(fresh.state.queue.length, 1);
      assert.equal(fresh.state.records[0].contextHead, undefined);
      return;
    }
    assert.equal(fresh.state.queue.length, 0);
    assert.ok(![...storage.keys()].some(k => k.includes('.queue.')));
    const remaining = markers();
    if (remaining.length) assert.deepEqual(remaining, lost);
    const rotated = posts[0].change.changeId !== posts[1].change.changeId;
    assert.deepEqual({
      uncertain: remaining.length,
      eligible: Boolean(writer.localContext('Demo')),
      eligibleAfterReload: Boolean(fresh.localContext('Demo')),
    }, { uncertain: 0, eligible: true, eligibleAfterReload: true },
      'confirmed current revision after replay, change ID rotated = ' + rotated);
    for (const ui of [writer, fresh]) assert.equal(ui.localContext('Demo').body.body, expected.body);
  });
}

test('a merged replay must preserve a second writer’s independent uncertainty', async () => {
  const { page, posts, markers } = fixture(2);
  const writer = await page();
  const peer = await page();
  await peer.edit('peer');
  const foreign = markers();
  assert.equal(foreign.length, 1);
  assert.equal(JSON.parse(foreign[0][1]), 'uncertain');
  await writer.edit('first');
  assert.equal(markers().length, 2);
  assert.notEqual(posts[0].change.changeId, posts[1].change.changeId);
  await writer.edit('latest');
  await writer.recover('online');
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[2].change.body, body('latest'));
  assert.equal(writer.state.queue.length, 0);
  assert.equal(writer.state.records[0].revision, 2);
  assert.equal(writer.localContext('Demo'), '');
  const fresh = await page();
  assert.equal(fresh.state.queue.length, 1);
  assert.equal(fresh.state.queue[0].changeId, posts[0].change.changeId);
  assert.equal(fresh.state.records[0].contextHead, undefined);
  assert.ok(markers().some(([k, v]) => k === foreign[0][0] && v === foreign[0][1]));
});
