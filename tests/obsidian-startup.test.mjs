import assert from 'node:assert/strict';
import test from 'node:test';
import { activationHost, settle, healthy, ORIGIN, OTHER, SNAPSHOT } from './helpers/obsidian-activation-host.mjs';
const command = env => env.commands.get('open-aigentry-workbench').callback();
const counts = env => [env.requests.length, env.transport.requests.length];

test('startup: restored, split and multiple leaves are passive and isolated', { timeout: 3000 }, async t => {
  const env = await activationHost(t);
  const first = await env.restore(), split = await env.restore(), third = await env.restore();
  const snapshot = await env.restore(SNAPSHOT);
  assert.deepEqual(counts(env), [0, 0]);
  command(env); await settle(); await env.answer();
  assert.deepEqual(counts(env), [1, 1]);
  assert.ok(first.view.frame);
  for (const leaf of [split, third, snapshot]) assert.equal(leaf.view.allowedOrigin, null);
  assert.deepEqual(env.revealed, [first]);
  await first.close(); command(env); await settle(); await env.answer();
  assert.deepEqual(counts(env), [2, 2]);
  assert.ok(split.view.frame); assert.equal(third.view.frame, null);
});

for (const mode of ['command', 'ribbon', 'Reconnect']) {
  test('startup: explicit ' + mode + ' after restore sends one state/root GET', { timeout: 3000 }, async t => {
    const env = await activationHost(t), leaf = await env.restore();
    if (mode === 'command') command(env);
    if (mode === 'ribbon') { assert.equal(env.ribbons.length, 1); env.ribbons[0](); }
    if (mode === 'Reconnect') env.reconnect(leaf);
    await settle(); assert.deepEqual(counts(env), [1, 0]);
    await env.answer(); assert.deepEqual(counts(env), [1, 1]);
    assert.equal(env.requests[0].url, ORIGIN + '/api/state');
    assert.ok(leaf.view.frame);
    await env.timers.advance(6000); assert.deepEqual(counts(env), [1, 1]);
  });
}

test('startup: command on an already mounted or pending leaf adds no GET', { timeout: 3000 }, async t => {
  const env = await activationHost(t), leaf = await env.restore();
  command(env); command(env); await settle();
  assert.deepEqual(counts(env), [1, 0]);
  command(env); await settle(); assert.deepEqual(counts(env), [1, 0]);
  await env.answer(); const frame = leaf.view.frame;
  command(env); env.ribbons[0](); await settle();
  assert.deepEqual(counts(env), [1, 1]);
  assert.ok(leaf.view.frame === frame);
});

test('startup: delayed layout readiness gates command and deduplicates callbacks', { timeout: 3000 }, async t => {
  const env = await activationHost(t, { ready: false }), leaf = await env.restore();
  command(env); command(env); await settle();
  const observed = counts(env); await env.drain();
  assert.deepEqual(observed, [0, 0], 'command must await layout readiness');
  assert.equal(env.layout.pending, 1);
  env.layout.complete(); await settle(); await env.answer();
  assert.deepEqual(counts(env), [1, 1]); assert.ok(leaf.view.frame);
  env.layout.complete(); await settle(); assert.deepEqual(counts(env), [1, 1]);
});

for (const cancel of ['settings', 'unload']) {
  test('startup: delayed layout callback is cancelled by ' + cancel, { timeout: 3000 }, async t => {
    const env = await activationHost(t, { ready: false });
    command(env); await settle();
    if (cancel === 'settings') env.plugin.updateSetting('serverUrl', OTHER);
    else env.plugin.onunload();
    env.layout.complete(); await settle();
    const observed = env.requests.slice(); await env.drain();
    assert.deepEqual(observed, [], 'cancelled layout activation issued a request');
    assert.equal(env.leaves.length, 0);
    assert.equal(env.transport.requests.length, 0);
  });
}

for (const cancel of ['settings', 'close', 'unload', 'replacement']) {
  test('startup: deferred legacy reveal is cancelled by ' + cancel, { timeout: 3000 }, async t => {
    const env = await activationHost(t, { deferReveal: true }), leaf = await env.restore();
    command(env); await settle();
    assert.equal(env.revealWaiters.length, 1); assert.deepEqual(counts(env), [0, 0]);
    if (cancel === 'settings') env.plugin.updateSetting('serverUrl', OTHER);
    if (cancel === 'close') await leaf.close();
    if (cancel === 'unload') env.plugin.onunload();
    if (cancel === 'replacement') {
      await leaf.view.onClose();
      leaf.view = env.factories.get('aigentry-workbench')(leaf);
      await leaf.view.onOpen();
    }
    env.revealWaiters.shift()(); await settle();
    const observed = env.requests.slice(); await env.drain();
    assert.deepEqual(observed, [], 'stale reveal issued a request');
    assert.equal(env.transport.requests.length, 0);
  });
}

for (const cancel of ['close', 'unload']) {
  test('startup: pending state response cannot mount after ' + cancel, { timeout: 3000 }, async t => {
    const env = await activationHost(t), leaf = await env.restore();
    command(env); await settle(); assert.deepEqual(counts(env), [1, 0]);
    if (cancel === 'close') await leaf.close(); else env.plugin.onunload();
    await env.answer(); assert.deepEqual(counts(env), [1, 0]);
    assert.equal(leaf.view.frame, null);
  });
}

test('startup: old response cannot replace a later explicitly opened leaf', { timeout: 3000 }, async t => {
  const env = await activationHost(t), old = await env.restore();
  command(env); await settle(); const oldReply = env.pending.shift();
  await old.close();
  const leaf = await env.restore();
  command(env); await settle(); await env.answer();
  const frame = leaf.view.frame;
  oldReply({ status: 200, json: healthy }); await settle();
  assert.ok(leaf.view.frame === frame);
  assert.equal(old.view.frame, null);
  assert.deepEqual(counts(env), [2, 1]);
});

