import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceClient } from '../modules/sync/device-client.mjs';

const edit = (changeId, id = 1, base = 0) =>
  ({ changeId, id, base, kind: 'task', body: { text: changeId } });
const rejection = { status: 'rejected', reason: 'invalid-body', ack: null };

function fixture(source = 'current') {
  let saved = null;
  const state = { read: () => structuredClone(saved), write: doc => { saved = structuredClone(doc); } };
  const pushes = [], cursors = [], consumed = [];
  function open(push, overrides = {}) {
    return createDeviceClient({
      deviceId: 'a', source, state, sign: () => 'proof',
      consume: side => { consumed.push(side.changeId); },
      transport({ op, delivery, query }) {
        if (op === 'push') {
          pushes.push(delivery.changeId);
          return push(delivery);
        }
        cursors.push(query.since);
        return { status: 'ok', deviceId: 'a', cursor: 4, changes: query.since ? [] : [
          { ...edit('remote', 9), source, key: source + '/task/n:9', seq: 3, revision: 1 },
        ] };
      },
      ...overrides,
    });
  }
  return { open, state, pushes, cursors, consumed };
}

function commit({ source, kind, id, changeId, base }) {
  const key = source + '/' + kind + '/' + (typeof id === 'number' ? 'n:' : 's:') + id;
  return { status: 'committed', key, revision: base + 1, ack: { changeId, seq: 2, commit: 'receipt' } };
}

for (const source of ['current', 'legacy']) {
  test(source + ' retains rejection, advances unrelated work and resumes at saved cursor', async () => {
    const f = fixture(source);
    const push = d => d.changeId === 'first' ? rejection : commit(d);
    const client = f.open(push);
    await client.enqueue(edit('first'));
    await client.enqueue(edit('dependent', 1, 1));
    await client.enqueue(edit('independent', '1'));
    assert.equal(await client.reconnect(), 'rejected');
    const reopened = f.open(push);
    assert.equal(await reopened.enqueue(edit('first')), 'rejected');
    await reopened.enqueue(edit('later', 1, 2));
    await reopened.reconnect();
    const doc = f.state.read();
    assert.deepEqual(f.pushes, ['first', 'independent']);
    assert.deepEqual(f.cursors, [0, 4]);
    assert.deepEqual(f.consumed, ['remote']);
    assert.equal(doc.since, 4);
    assert.deepEqual(doc.edits[0].delivery.body, edit('first').body);
    assert.deepEqual(doc.edits.map(row => row.status), ['rejected', 'pending', 'committed', 'pending']);
  });
}

test('outage, queued response and stale rejection leave the original edit retryable', async () => {
  const f = fixture();
  const client = f.open(() => { throw new Error('offline'); });
  await client.enqueue(edit('one'));
  assert.equal(await client.reconnect(), 'retry');
  assert.equal(await f.open(() => ({ status: 'queued' })).reconnect(), 'queued');
  assert.equal(await f.open(() => ({ ...rejection, changeId: 'other' })).reconnect(), 'retry');
  assert.equal(f.state.read().edits[0].status, 'pending');
  assert.equal(await f.open(commit).reconnect(), 'ok');
  assert.equal(f.state.read().edits[0].status, 'committed');
});

test('new invalid edits fail privately before storage or signing', async () => {
  const f = fixture();
  let signed = false;
  const client = f.open(commit, { sign() { signed = true; return 'proof'; } });
  let deep = {};
  for (let i = 0; i < 29; i++) deep = { child: deep };
  for (const body of [deep, { items: [{ Access_Token: 'synthetic' }] }, { text: '한'.repeat(350000) }]) {
    await assert.rejects(client.enqueue({ ...edit('invalid'), body }), { message: 'Invalid sync data' });
  }
  assert.equal(f.state.read(), null);
  assert.equal(signed, false);
});

test('old unsafe entries remain local and failed consumption does not advance the cursor', async () => {
  const f = fixture();
  const client = f.open(commit, { consume: () => false });
  await client.enqueue(edit('old'));
  await client.enqueue(edit('next', 2));
  const doc = f.state.read();
  doc.edits[0].delivery.body = { items: [{ 'Private-Key': 'synthetic' }] };
  f.state.write(doc);
  assert.equal(await client.reconnect(), 'retry');
  assert.equal(f.state.read().since, 0);
  assert.deepEqual(f.pushes, ['next']);
  assert.deepEqual(f.state.read().edits[0].delivery, doc.edits[0].delivery);
  assert.equal(f.state.read().edits[0].status, 'rejected');
  await f.open(commit).reconnect();
  assert.equal(f.state.read().since, 4);
});

test('stop during push prevents a late denial from changing state', async () => {
  const f = fixture();
  const client = f.open(() => { client.stop(); return rejection; });
  await client.enqueue(edit('one'));
  assert.equal(await client.reconnect(), 'stopped');
  assert.equal(f.state.read().edits[0].status, 'pending');
  assert.deepEqual(f.cursors, []);
});
