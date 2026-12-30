import test from 'node:test';
import assert from 'node:assert/strict';
import {createDeviceClient} from '../modules/sync/device-client.mjs';
import {createCoordinator, __internals} from '../modules/sync/replica.mjs';
import {generateKeyPairSync, sign, verify} from 'node:crypto';
const deviceId = 'phone', source = 'current';
const device = generateKeyPairSync('ed25519');
const proof = bytes => sign(null, bytes, device.privateKey).toString('base64');
const edit = {kind:'note', id:1, base:0, changeId:'edit-1', body:{title:'synthetic-private'}};
const receipt = {status:'committed', key:'current/note/n:1', revision:1,
  ack:{changeId:edit.changeId, commit:'synthetic-token', seq:1}};
const page = {status:'ok', deviceId, cursor:91, changes:[]};
async function observe(transport) {
  let saved = null;
  const client = createDeviceClient({deviceId, source, sign:proof, transport, consume:()=>{},
    state:{read:()=>structuredClone(saved), write:value=>{ saved = structuredClone(value); }}});
  await client.enqueue(edit);
  await client.reconnect();
  const {edits, blocked, since} = await client.snapshot();
  return [edits[0].status, blocked, since];
}

const pull = {op:'pull', query:{device:deviceId, since:0, proof:proof(Buffer.from(
  __internals.canonical(__internals.pullPayload(deviceId,0))))}};
const delivery = {device:deviceId, source, ...edit};
const push = {op:'push', delivery:{...delivery,
  proof:proof(Buffer.from(__internals.canonical(delivery)))}};
const reply = request => request.op === 'push' ? receipt : page;
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// Opt in only on the pre-channel snapshot. These are observations of unsafe behavior.
if (process.env.PEER_AUTH_BASELINE === '1') {
  test('baseline only | unsigned receipt, cursor and quarantine affect saved state', async () => {
    assert.deepEqual(await observe(reply), ['committed', false, 91]);
    assert.deepEqual(await observe(()=>({status:'quarantined'})), ['quarantined', true, 0]);
  });
  test('baseline only | the coordinator admits the same signed pull twice', () => {
    let doc;
    const coordinator = createCoordinator({
      store:{read:()=>doc, commit:value=>{doc=structuredClone(value); return 'token';}},
      identities:[{deviceId, source, verify:(payload, signature)=>verify(null,
        Buffer.from(__internals.canonical(payload)), device.publicKey, Buffer.from(signature,'base64'))}]
    });
    assert.equal(coordinator.pull(copy(pull.query)).status, 'ok');
    assert.equal(coordinator.pull(copy(pull.query)).status, 'ok');
  });
} else {
  const {createPeerServer, createPeerClient} = await import('../modules/sync/peer-channel.mjs');
  const server = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const scope = {serverId:'desktop', storeId:'journal-1', generation:1};

  function fixture() {
    const handled = [];
    const exchange = createPeerServer({...scope, privateKey:server.privateKey,
      devices:new Map([[deviceId, device.publicKey], ['tablet', other.publicKey]]),
      handle:async request => {
        handled.push(copy(request));
        return copy(reply(request));
      }});
    const client = (wire = exchange, options = {}) => createPeerClient({...scope, deviceId,
      privateKey:device.privateKey, serverKey:server.publicKey, ...options,
      exchange:async frame => copy(await wire(copy(frame)))});
    return {handled, exchange, client};
  }

  test('pinned peers preserve push and pull through a JSON round trip', async () => {
    const {client, handled} = fixture();
    const transport = client();
    assert.deepEqual(await transport(copy(push)), receipt);
    assert.deepEqual(await transport(copy(pull)), page);
    assert.deepEqual(handled, [push, pull]);
    assert.deepEqual(await observe(transport), ['committed', false, 91]);
  });

  for (const [name, options] of Object.entries({
    'wrong server pin':{serverKey:other.publicKey}, 'server ID':{serverId:'another'},
    'store ID':{storeId:'journal-2'}, 'generation':{generation:2}
  })) {
    test(name + ' mismatch stops before request disclosure', async () => {
      const {client, exchange, handled} = fixture();
      const frames = [];
      const transport = client(frame => {
        frames.push(copy(frame));
        return exchange(frame);
      }, options);
      await assert.rejects(transport(copy(push)));
      assert.ok(frames.length > 0);
      for (const field of [edit.body.title, edit.changeId, push.delivery.proof]) {
        assert.ok(!JSON.stringify(frames).includes(field));
      }
      assert.deepEqual(handled, []);
    });
  }

  for (const [name, options, request] of [
    ['wrong device key', {privateKey:other.privateKey}, push],
    ['unknown device', {deviceId:'unknown'}, pull],
    ['substituted push owner', {}, {op:'push', delivery:{...push.delivery, device:'tablet'}}],
    ['substituted pull owner', {}, {op:'pull', query:{...pull.query, device:'tablet'}}]
  ]) {
    test(name + ' never reaches the handler', async () => {
      const {client, handled} = fixture();
      await assert.rejects(client(undefined, options)(copy(request)));
      assert.deepEqual(handled, []);
    });
  }

  // For each unsigned result, retain a pending edit and an unchanged cursor.
  for (const [name, fake] of [['receipt', receipt], ['quarantine', {status:'quarantined'}]]) {
    test('unsigned ' + name + ' cannot change the queue', async () => {
      const {client, exchange, handled} = fixture();
      const transport = client(async frame => {
        const response = await exchange(frame);
        return handled.length ? fake : response;
      });
      assert.deepEqual(await observe(transport), ['pending', false, 0]);
      assert.deepEqual(handled, [push]);
    });
  }

  test('unsigned cursor cannot advance after an authenticated push', async () => {
    const {client, exchange, handled} = fixture();
    const transport = client(async frame => {
      const response = await exchange(frame);
      return handled.length === 2 ? page : response;
    });
    assert.deepEqual(await observe(transport), ['committed', false, 0]);
    assert.deepEqual(handled, [push, pull]);
  });

  for (const request of [push, pull]) {
    test(request.op + ' replay after completion cannot reach the handler again', async () => {
      const {client, exchange, handled} = fixture();
      let last;
      const transport = client(frame => {
        last = copy(frame);
        return exchange(frame);
      });
      assert.deepEqual(await transport(copy(request)), reply(request));
      await Promise.allSettled([exchange(last)]);
      assert.deepEqual(handled, [request]);
    });

    test(request.op + ' challenge is single use even for simultaneous submissions', async () => {
      const {client, exchange, handled} = fixture();
      let rounds = 0;
      const transport = client(async frame => {
        if (++rounds === 1) return exchange(frame);
        const results = await Promise.allSettled([exchange(copy(frame)), exchange(copy(frame))]);
        return results.find(result => result.status === 'fulfilled')?.value;
      });
      await Promise.allSettled([transport(copy(request))]);
      assert.equal(rounds, 2);
      assert.deepEqual(handled, [request]);
    });
  }

  test('expired challenge cannot dispatch', async t => {
    t.mock.timers.enable({apis:['Date'], now:Date.now()});
    const {client, exchange, handled} = fixture();
    let rounds = 0;
    const transport = client(frame => {
      if (++rounds === 2) t.mock.timers.tick(3_600_000);
      return exchange(frame);
    });
    await assert.rejects(transport(copy(push)));
    assert.equal(rounds, 2);
    assert.deepEqual(handled, []);
  });

  for (const [name, request, before, after] of [
    ['edit', push, edit.body.title, 'changed-title'],
    ['cursor', pull, '"since":0', '"since":7']
  ]) {
    test('changing the signed ' + name + ' blocks dispatch', async () => {
      const {client, exchange, handled} = fixture();
      let changed = false;
      const transport = client(frame => {
        const raw = JSON.stringify(frame);
        const modified = raw.replace(before, after);
        changed ||= raw !== modified;
        return exchange(JSON.parse(modified));
      });
      await assert.rejects(transport(copy(request)));
      assert.ok(changed);
      assert.deepEqual(handled, []);
    });
  }

  test('a modified signed receipt is rejected', async () => {
    const {client, exchange, handled} = fixture();
    let changed = false;
    const transport = client(async frame => {
      const raw = JSON.stringify(await exchange(frame));
      const modified = raw.replace(receipt.ack.commit, 'different-token');
      changed ||= raw !== modified;
      return JSON.parse(modified);
    });
    await assert.rejects(transport(copy(push)));
    assert.ok(changed);
    assert.deepEqual(handled, [push]);
  });

  test('a recorded server challenge cannot solicit another edit', async () => {
    const {client, exchange, handled} = fixture();
    let challenge;
    const first = client(async frame => {
      const response = await exchange(frame);
      challenge ??= copy(response);
      return response;
    });
    assert.deepEqual(await first(copy(pull)), page);
    const frames = [];
    const replay = client(frame => {
      frames.push(frame);
      if (frames.length > 1) throw new Error('unexpected second frame');
      return challenge;
    });
    await assert.rejects(replay(copy(push)));
    assert.equal(frames.length, 1);
    assert.ok(!JSON.stringify(frames).includes(edit.body.title));
    assert.deepEqual(handled, [pull]);
  });

  for (const second of [pull, push]) {
    test('old signed pull response rejected on fresh ' + second.op, async () => {
      const {client, exchange, handled} = fixture();
      let saved;
      const transport = client(async frame => {
        const response = await exchange(frame);
        if (handled.length === 1 && !saved) saved = copy(response);
        return handled.length === 2 ? saved : response;
      });
      assert.deepEqual(await transport(copy(pull)), page);
      await assert.rejects(transport(copy(second)));
      assert.deepEqual(handled, [pull, second]);
    });
  }
}
