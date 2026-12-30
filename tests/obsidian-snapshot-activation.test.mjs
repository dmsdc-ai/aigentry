import assert from 'node:assert/strict';
import test from 'node:test';
import { activationHost, settle, ORIGIN, OTHER, SNAPSHOT } from './helpers/obsidian-activation-host.mjs';

for (const boundary of ['reveal', 'setViewState']) {
  for (const change of ['none', 'settings', 'replacement']) {
    test('snapshot activation: delayed ' + boundary + ' with ' + change, { timeout: 3000 }, async t => {
      const env = await activationHost(t, { deferReveal: boundary === 'reveal', deferSet: boundary === 'setViewState' });
      const operation = env.plugin.activateSnapshotView();
      await settle();
      assert.equal(env.requests.length, 0, 'request before deferred boundary');
      const leaf = env.leaves[0];
      if (change === 'settings') env.plugin.updateSetting('serverUrl', OTHER);
      if (change === 'replacement' && boundary === 'reveal') {
        await leaf.view.onClose();
        leaf.view = env.factories.get(SNAPSHOT)(leaf);
        await leaf.view.onOpen();
      }
      if (boundary === 'setViewState') {
        if (change === 'replacement') {
          // The old setViewState can finish after its leaf was removed from the workspace.
          await leaf.close();
        }
        env.setWaiters.shift()();
      } else env.revealWaiters.shift()();
      await operation; await settle();
      const observed = env.requests.map(request => ({ ...request }));
      t.diagnostic(JSON.stringify({ boundary, change, requests: observed }));
      await env.drain();
      if (change === 'none') {
        assert.deepEqual(observed, [{ url: ORIGIN + '/api/state', method: 'GET', throw: false }]);
      } else {
        assert.deepEqual(observed, [], 'stale snapshot activation must not issue a GET');
      }
    });
  }
}


for (const boundary of ['reveal', 'setViewState']) {
  for (const change of ['settings-away-and-back', 'unload']) {
    test('snapshot activation: delayed ' + boundary + ' cancelled by ' + change, { timeout: 3000 }, async t => {
      const env = await activationHost(t, { deferReveal: boundary === 'reveal', deferSet: boundary === 'setViewState' });
      const operation = env.plugin.activateSnapshotView(); await settle();
      assert.equal(env.requests.length, 0);
      if (change === 'unload') env.plugin.onunload();
      else {
        env.plugin.updateSetting('serverUrl', OTHER);
        env.plugin.updateSetting('serverUrl', ORIGIN);
      }
      (boundary === 'reveal' ? env.revealWaiters : env.setWaiters).shift()();
      await operation; await settle();
      const observed = env.requests.slice(); await env.drain();
      assert.deepEqual(observed, [], 'cancelled snapshot command issued a GET');
    });
  }
}

test('snapshot activation: reopening the same view invalidates its suspended command', { timeout: 3000 }, async t => {
  const env = await activationHost(t, { deferReveal: true });
  const operation = env.plugin.activateSnapshotView(); await settle();
  const view = env.leaves[0].view;
  await view.onClose(); await view.onOpen();
  env.revealWaiters.shift()(); await operation; await settle();
  const observed = env.requests.slice(); await env.drain();
  assert.deepEqual(observed, [], 'reopened view inherited an obsolete activation');
});

test('snapshot activation: only the latest overlapping explicit command may load', { timeout: 3000 }, async t => {
  const env = await activationHost(t, { deferReveal: true });
  await env.restore(SNAPSHOT);
  const first = env.plugin.activateSnapshotView(); await settle();
  const second = env.plugin.activateSnapshotView(); await settle();
  assert.equal(env.revealWaiters.length, 2);
  env.revealWaiters.shift()(); await first; await settle();
  const staleRequests = env.requests.slice(); await env.drain();
  env.revealWaiters.shift()(); await second; await settle();
  const finalRequests = env.requests.slice(); await env.drain();
  assert.deepEqual(staleRequests, [], 'superseded explicit command issued a GET');
  assert.deepEqual(finalRequests, [{ url: ORIGIN + '/api/state', method: 'GET', throw: false }]);
});

test('snapshot activation: a new explicit command after settings cancellation can load', { timeout: 3000 }, async t => {
  const env = await activationHost(t, { deferReveal: true });
  const first = env.plugin.activateSnapshotView(); await settle();
  env.plugin.updateSetting('serverUrl', OTHER);
  env.revealWaiters.shift()(); await first; await settle();
  const staleRequests = env.requests.slice(); await env.drain();
  const second = env.plugin.activateSnapshotView(); await settle();
  env.revealWaiters.shift()(); await second; await settle();
  const finalRequests = env.requests.slice(); await env.drain();
  assert.deepEqual(staleRequests, [], 'settings-cancelled command issued a GET');
  assert.deepEqual(finalRequests, [{ url: OTHER + '/api/state', method: 'GET', throw: false }]);
});
