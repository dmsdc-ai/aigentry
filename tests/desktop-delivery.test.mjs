import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Same inline script boundary as workbench-context-ack.test.mjs.
const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('(() => {', html.indexOf('<script>'));
const end = html.indexOf('boot().catch(', start);
assert.ok(start >= 0 && end > start);
const client = html.slice(start, end) + `
  render = () => {};
  toast = capture;
  return { state, openPersist, loadLocal, refreshState, submitChange, retryOp,
    localContext, resolveConflict, manualSync, normState, applyState, pGet, recover };
})()`;

const task = { title: 'Original', project: 'Demo', status: 'todo', priority: 'mid', note: '' };
const note = { project: 'Demo', title: 'Work context', tags: 'work-context,approved',
  body: 'd0001 r1 2026-12-15 Demo plan-v2 [[decision:d0001]] - initial' };
const records = [task, note].map((body, i) => ({
  source: 'current', kind: i ? 'note' : 'task', id: i ? 'work-context-demo' : '1366', revision: 1, body,
}));
const storeId = 'demo-store';
function applied({ changeId, source, kind, id, base }, delivery = 'local', duplicate = false) {
  return { conflict: false, delivery, receipt: { changeId, source, kind, id, base, slot: 3,
    head: base, revision: base + 1, durable: true, status: 'applied', duplicate } };
}

async function browser(answer, flags = { desktopEditor: true }, conflicts = []) {
  const storage = new Map(), posts = [], messages = [], removed = [];
  const markers = () => [...storage.keys()].filter(key => key.includes(':pending:'));
  const snapshot = { schemaVersion: 1, slots: 2, storeId, records, conflicts, ...flags };
  async function page(cached = false) {
    const ui = runInNewContext(client, {
      document: { getElementById() { return {}; }, addEventListener() {} },
      navigator: { onLine: true, locks: { request: (_, run) => run({}) } },
      crypto: { randomUUID }, capture: message => messages.push(message),
      localStorage: {
        get length() { return storage.size; }, key: i => [...storage.keys()][i],
        getItem: key => storage.get(key) ?? null, setItem: (k, v) => storage.set(k, v),
        removeItem(key) { removed.push(key); storage.delete(key); },
      },
      async fetch(path, options) {
        const reply = data => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(data)) });
        if (path === '/api/state' && options.method === 'GET') return reply(snapshot);
        const op = JSON.parse(options.body);
        posts.push({ path, method: options.method, op, markers: markers() });
        return reply(await answer(op, posts.length));
      },
    });
    await ui.openPersist();
    if (cached) {
      const saved = await ui.pGet('cache', 'state:' + storeId);
      assert.equal(saved.data.desktopEditor, true);
      ui.applyState(ui.normState(saved.data, true), true);
    }
    await ui.loadLocal();
    if (!cached) await ui.refreshState();
    assert.equal(ui.state.storeId, storeId);
    return ui;
  }
  return { ui: await page(), page, posts, messages, markers, removed };
}

function edit(ui, kind) {
  const { id, body } = records.find(row => row.kind === kind);
  return ui.submitChange(kind, id, kind === 'task' ? { ...body, title: 'Edited' }
    : { ...body, body: body.body + ' edited' }, { base: 1 });
}

const invalid = {
  'legacy receipt': r => { r.receipt = 'applied'; },
  'missing receipt': r => { delete r.receipt; },
  'missing conflict': r => { delete r.conflict; },
  'conflict': r => { r.conflict = true; },
  'missing delivery': r => { delete r.delivery; },
  'unknown delivery': r => { r.delivery = 'synced'; },
  'wrong response store': r => { r.storeId = 'other'; },
};
for (const [key, value] of Object.entries({
  changeId: 'other', id: 'other', source: 'legacy', kind: 'session', slot: 0,
  base: 2, head: 0, revision: 3, durable: 1, status: 'queued', duplicate: 'false', storeId: 'other',
})) invalid['wrong ' + key] = r => { r.receipt[key] = value; };

const meaning = {
  local: /로컬|이 기기|이 장치|내 컴퓨터|기기 내/,
  pending: /대기|보류|예정/,
  uncertain: /미확인|불확실|불명|확인 필요|확인되지|알 수 없/,
};
const synced = /동기화\s*(완료|성공|됨)|전달\s*완료|전송\s*완료/;

for (const kind of ['task', 'note']) {
  for (const [label, corrupt] of Object.entries(invalid)) {
    test(kind + ' retains recoverable edit after ' + label, async () => {
      const f = await browser(op => {
        const response = applied(op);
        corrupt(response);
        return response;
      });
      if (kind === 'note') assert.equal(f.ui.localContext('Demo').revision, 1);
      const result = await edit(f.ui, kind);
      assert.equal(f.posts.length, 1);
      const [{ op, path, method, markers }] = f.posts;
      assert.deepEqual([method, path, op.kind], ['POST', '/api/change', kind]);
      assert.ok(!result.sent);
      assert.ok(!f.removed.some(key => key.endsWith(op.changeId)));
      assert.equal(f.ui.state.audit.length, 0);
      assert.doesNotMatch(f.messages.join(' '), synced);
      for (const ui of [f.ui, await f.page(true)]) {
        assert.equal(ui.state.queue.length, 1);
        const [row] = ui.state.queue;
        assert.equal(row.changeId, op.changeId);
        assert.deepEqual(structuredClone(row.body), op.body);
        assert.equal(row.inflight, false);
        if (kind === 'note') assert.equal(ui.localContext('Demo'), '');
      }
      if (kind === 'note') {
        assert.equal(markers.length, 1);
        assert.deepEqual(f.markers(), markers);
        assert.ok(!f.removed.includes(markers[0]));
      }
    });
  }

  test(kind + ' enforces desktop validation before the first fresh GET after reload', async () => {
    const f = await browser(() => ({ conflict: false, receipt: 'applied' }));
    const ui = await f.page(true);
    await edit(ui, kind);
    assert.equal(f.posts.length, 1);
    assert.equal(ui.state.queue[0]?.changeId, f.posts[0].op.changeId);
    assert.equal(ui.state.audit.length, 0);
  });

  for (const [delivery, pattern] of Object.entries(meaning)) {
    test(kind + ' retries once and audits duplicate as ' + delivery, async () => {
      const f = await browser((op, n) => {
        const response = applied(op, delivery, true);
        if (n === 1) delete response.delivery;
        else if (delivery === 'local') response.storeId = response.receipt.storeId = storeId;
        return response;
      });
      await edit(f.ui, kind);
      const ui = await f.page(true);
      const [op] = ui.state.queue;
      assert.ok(op);
      ui.state.online = false;
      await ui.submitChange('task', 'sibling', task, { base: 0 });
      const sibling = ui.state.queue[1].changeId;
      ui.state.online = true;
      f.messages.length = 0;
      await Promise.all([ui.retryOp(op), ui.retryOp(op)]);
      await ui.retryOp(op);
      assert.deepEqual(f.posts.map(p => p.op), [f.posts[0].op, f.posts[0].op]);
      assert.equal(f.markers().length, 0);
      const reopened = await f.page(true);
      for (const { state } of [ui, reopened]) {
        assert.deepEqual(Array.from(state.queue, row => row.changeId), [sibling]);
        assert.deepEqual(Array.from(state.audit, row => row.receipt), [op.changeId]);
        assert.match(state.audit[0].note, pattern);
      }
      if (delivery === 'local') {
        const expected = '로컬 저장 확인 · 기존 저장 확인';
        assert.equal(ui.state.audit[0].note, expected);
        assert.equal(reopened.state.audit[0].note, expected);
        assert.deepEqual(f.messages, [op.id + ' · ' + expected]);
      }
      assert.doesNotMatch(f.messages.concat(ui.state.audit[0].note).join(' '), synced);
    });
  }

  test(kind + ' accepts a first valid desktop save', async () => {
    const { ui, posts } = await browser(op => applied(op));
    assert.equal((await edit(ui, kind)).sent, 1);
    assert.equal(ui.state.queue.length, 0);
    assert.equal(ui.state.audit[0].receipt, posts[0].op.changeId);
    assert.match(ui.state.audit[0].note, meaning.local);
  });

  test(kind + ' keeps ordinary browser responses compatible', async () => {
    for (const flags of [{}, { desktopEditor: false }, { desktopEditor: 'true' }]) {
      const { ui, markers } = await browser(() => ({ conflict: false, receipt: 'applied' }), flags);
      assert.equal((await edit(ui, kind)).sent, 1);
      assert.equal(ui.state.queue.length, 0);
      assert.equal(markers().length, 0);
    }
  });
}

test('desktop opt-in survives cache without enabling sessions or resolution', async () => {
  const proposal = { ...records[0], changeId: 'proposal', slot: 2, head: 1, base: 0,
    body: { ...task, title: 'Proposed' } };
  for (const desktopEditor of [false, true]) {
    const f = await browser(() => ({}), { desktopEditor }, [proposal]);
    const ui = desktopEditor ? await f.page(true) : f.ui;
    assert.equal(ui.state.capabilities.sessions, false);
    assert.equal(ui.state.conflicts.length, 1);
    await ui.resolveConflict('task', '1366', 'mine', ui.state.conflicts[0], ui.state.records[0]);
    if (desktopEditor) {
      await ui.manualSync();
      assert.equal(f.posts.length, 0);
    } else {
      assert.deepEqual(f.posts.map(p => p.path), ['/api/resolve']);
    }
  }
});

for (const [heldKind, queuedKind] of [['note', 'task'], ['task', 'note']]) {
  for (const [trigger, replay] of [
    ['manual refresh', ui => ui.manualSync()],
    // The visible page's online listener calls recover('online') after setting online.
    ['automatic reconnect', ui => ui.recover('online')],
  ]) {
    test(trigger + ' sends offline ' + queuedKind + ' past held ' + heldKind, async () => {
      const f = await browser((op, n) => {
        const response = applied(op, 'local', n === 3);
        if (n === 1) response.receipt.changeId = 'mismatch';
        return response;
      });
      const { ui, posts } = f;
      await edit(ui, heldKind);
      assert.equal(posts.length, 1);
      const first = posts[0].op;
      const markers = posts[0].markers;
      assert.equal(markers.length, heldKind === 'note' ? 1 : 0);
      function checkHeld(page) {
        assert.equal(page.state.queue.length, 1);
        const [row] = page.state.queue;
        assert.equal(row.changeId, first.changeId);
        assert.deepEqual(structuredClone(row.body), first.body);
        assert.equal(row.attempted, true);
        assert.ok(row.fatal);
        assert.equal(row.inflight, false);
        assert.deepEqual(f.markers(), markers);
        if (heldKind === 'note') {
          assert.ok(markers[0].includes(first.changeId));
          assert.ok(!f.removed.includes(markers[0]));
          assert.equal(page.localContext('Demo'), '');
        }
      }
      checkHeld(ui);
      ui.state.online = false;
      assert.equal((await edit(ui, queuedKind)).queued, true);
      assert.equal(posts.length, 1);
      assert.equal(ui.state.queue.length, 2);
      const { changeId, source, kind, id, base, body } = ui.state.queue[1];
      assert.ok(changeId && changeId !== first.changeId);
      assert.equal(kind, queuedKind);
      const second = { changeId, source, kind, id, base, body: structuredClone(body) };

      ui.state.online = true;
      for (let pass = 0; pass < 2; pass++) {
        await replay(ui);
        assert.deepEqual(posts.map(p => p.op), [first, second]);
        assert.deepEqual([posts[1].method, posts[1].path], ['POST', '/api/change']);
        assert.deepEqual(Array.from(ui.state.audit, row => row.receipt), [changeId]);
        checkHeld(ui);
      }
      checkHeld(await f.page(true));

      // A third eligible row makes an accidental full drain on retry observable.
      ui.state.online = false;
      await ui.submitChange('task', 'third', task, { base: 0 });
      const third = ui.state.queue[1].changeId;
      ui.state.online = true;
      const [held] = ui.state.queue;
      await ui.retryOp(held);
      await ui.retryOp(held);
      assert.deepEqual(posts.map(p => p.op), [first, second, first]);
      assert.deepEqual(Array.from(ui.state.queue, row => row.changeId), [third]);
      assert.deepEqual(f.markers(), []);
    });
  }
}
