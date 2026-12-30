import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyChange, applyResolve, buildState, openDataStore } from '../apps/server/store-api.mjs';

import { backup, restore } from '../modules/recovery/backup.mjs';

// Each case builds its own store in a private folder and is its only writer, so
// it holds the offline window. It takes the pinned state itself, from a snapshot
// made when writing stopped.
const WINDOW = 'test:workbench-generation';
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

async function page(origin, beforeAccept) {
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
        try {
          post.result = applyResolve(origin.server, payload);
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
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'workbench-generation-'));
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
  const offline = scenario === 'offline divergent restore';
  if (offline) {
    assert.equal(verified(backup(journal, prefixCopy, pinned(snapshot()))).slots, 1);
  }
  const mine = write('proposal', 0, 'conflict');
  const reviewed = state();
  const original = snapshot();
  const selected = choice === 'mine' ? mine : head;
  const alternative = choice === 'mine' ? head : mine;
  let before, history, readCount;
  const p = await page(origin, (payload, reads) => {
    assert.ok(reads.length > readCount, 'fresh state read after choice');
    assert.deepEqual(reads.at(-1).state, reviewed);
    assert.deepEqual(state(), reviewed);
    assert.deepEqual(payload, { ...key, slot: 2, base: 1, body: selected, changeId: payload.changeId });
    assert.ok(payload.changeId);
    if (scenario === 'peer edit') {
      write('peer', 1, 'applied');
    } else if (scenario === 'peer closure') {
      const peer = applyResolve(origin.server, {
        ...key, slot: 2, base: 1, changeId: 'closer', body: alternative,
      });
      assert.equal(peer.receipt.status, 'applied');
      assert.deepEqual(state().conflicts, []);
    } else if (offline) {
      // Unsupported discontinuity. Quiescent synchronous stores have no
      // close API. Retire the editor and move its whole tree to a fresh name.
      origin.server = null;
      renameSync(journal, originalCopy);
      assert.equal(verified(restore(prefixCopy, journal, { window: WINDOW })).slots, 1);
      origin.server = openDataStore(root, { existing: true });
      write('replacement', 0, 'conflict');
      assert.equal(state().storeId, reviewed.storeId);
      assert.deepEqual(state().records, reviewed.records);
      assert.deepEqual(slots(state().conflicts), [2]);
      assert.notEqual(state().conflicts[0].changeId, reviewed.conflicts[0].changeId);
      // The moved tree must still hold what it held before the page was opened.
      assert.equal(verified(
        backup(originalCopy, join(dir, 'original-archive'), pinned(original))).slots, 2);
      assert.equal(verified(
        backup(journal, join(dir, 'branch-archive'), pinned(snapshot()))).slots, 2);
    }
    before = state();
    history = snapshot();
  });

  await p.review(2, mine, head);
  readCount = p.reads.length;
  await p.click('cf:' + choice);
  assert.equal(p.posts.length, 1);
  const [{ payload, result, status }] = p.posts;
  const after = state();
  const audit = snapshot();
  const appended = audit.slots - history.slots;
  const extraConflicts = audit.conflicts.length - history.conflicts.length;
  const wrongClosure = before.conflicts.some(c => c.slot === 2) &&
    !after.conflicts.some(c => c.slot === 2) && scenario !== 'stable';
  t.diagnostic(JSON.stringify({ scenario, kind, choice, status: status ?? 200,
    outcome: result?.receipt.status, appended, extraConflicts, wrongClosure,
    open: slots(after.conflicts), pending: p.rows('queue').length }));
  assert.deepEqual(p.rows('preserved').flatMap(row => row.items.map(item => item.body)), [alternative]);

  if (scenario === 'stable') {
    assert.equal(result.receipt.status, 'applied');
    assert.equal(result.receipt.changeId, 'r2.' + payload.changeId);
    assert.equal(result.receipt.duplicate, false);
    assert.equal(appended, 1);
    assert.equal(extraConflicts, 0);
    assert.deepEqual(after.conflicts, []);
    assert.deepEqual(after.records, [{ ...key, revision: 2, body: selected }]);
    assert.deepEqual(p.rows('queue'), []);
    const later = write('later', 2, 'applied');
    const saved = snapshot();
    const replay = applyResolve(origin.server, payload);
    assert.deepEqual(replay.receipt, { ...result.receipt, duplicate: true });
    assert.deepEqual(snapshot(), saved);
    assert.deepEqual(state().records, [{ ...key, revision: 3, body: later }]);
    assert.deepEqual(state().conflicts, []);
    return;
  }

  assert.deepEqual({ appended, extraConflicts, wrongClosure },
    { appended: 0, extraConflicts: 0, wrongClosure: false }, 'stale choice must leave journal untouched');
  assert.deepEqual(audit, history);
  assert.deepEqual(after, before);
  assert.deepEqual(buildState(openDataStore(root, { existing: true }), view), before);
  assert.deepEqual(p.rows('audit'), []);
  const queue = p.rows('queue');
  assert.equal(queue.length, 1, 'retain outstanding choice for deliberate review or cancellation');
  assert.equal(queue[0].proposalId, 'proposal');
  for (const field of Object.keys(payload)) assert.deepEqual(queue[0][field], payload[field]);
  if (scenario === 'peer closure') {
    assert.equal(status, 409);
    assert.deepEqual(after.records, [{ ...key, revision: 2, body: alternative }]);
    return;
  }

  await p.click('nav:sync');
  await p.click('q:cancel:' + queue[0].seq);
  await p.click('conn');
  assert.equal(p.posts.length, 1);
  assert.deepEqual(p.reads.at(-1).state, before);
  const current = offline ? head : body('peer');
  const proposal = offline ? body('replacement') : mine;
  await p.review(2, proposal, current);
  assert.deepEqual(snapshot(), history);
  await p.click('cf:' + choice);
  assert.equal(p.posts.length, 2);
  const fresh = p.posts[1];
  assert.notEqual(fresh.payload.changeId, payload.changeId);
  assert.equal(fresh.payload.base, before.records[0].revision);
  assert.equal(fresh.result.receipt.status, 'applied');
  assert.deepEqual(state().records, [{ ...key, revision: fresh.payload.base + 1,
    body: choice === 'mine' ? proposal : current }]);
  assert.deepEqual(state().conflicts, []);
  assert.equal(snapshot().slots, history.slots + 1);
  assert.deepEqual(snapshot().conflicts, history.conflicts);
  assert.deepEqual(p.rows('queue'), []);
}

for (const scenario of ['peer edit', 'peer closure', 'stable', 'offline divergent restore']) {
  for (const kind of ['task', 'note']) {
    for (const choice of ['mine', 'server']) {
      test(['generation', scenario, kind, choice].join(' / '), t => exercise(t, kind, choice, scenario));
    }
  }
}
