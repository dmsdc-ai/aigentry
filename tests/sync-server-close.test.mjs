import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

const entry = new URL('../apps/server/main.mjs', import.meta.url);
const serverSource = readFileSync(entry, 'utf8');
let serial = 0;

function moduleUrl(source) {
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

// Scope in-memory dependencies to one import. No sockets, stores or OS signals.
async function fixture(t, fail) {
  const key = '__syncFixture' + ++serial;
  const events = [];
  const pending = [];
  const process = Object.assign(new EventEmitter(), {
    argv: [], stdout: { write() {} }, stderr: { write() {} },
    exit: code => events.push('exit ' + code),
  });
  const server = Object.assign(new EventEmitter(), {
    listen(options, ready) {
      events.push('listen');
      assert.equal(options.host, '127.0.0.1');
      if (fail === 'listen') throw Error(fail);
      if (fail === 'bind') return queueMicrotask(() => this.emit('error', Error(fail)));
      this.listening = true;
      ready();
    },
    address() {
      if (fail === 'address') throw Error(fail);
      return { port: 1234 };
    },
    close(callback) {
      events.push('stop');
      this.listening = false;
      if (callback) this.once('close', callback);
      queueMicrotask(() => this.emit('close'));
      return this;
    },
  });
  globalThis[key] = {
    process, events,
    createServer(handler) {
      if (fail === 'setup') throw Error(fail);
      server.request = () => handler({
        socket: { remoteAddress: '127.0.0.1' }, url: '/api/sync', method: 'POST',
      }, {});
      return server;
    },
    createDeviceSync(root, config) {
      assert.deepEqual([root, config], ['/fake', '/config']);
      if (fail === 'config') throw Error(fail);
      events.push('acquire');
      return Object.assign(() => new Promise((resolve, reject) => pending.push({ resolve, reject })), {
        close() { events.push('release'); },
      });
    },
  };
  const modules = new Map([
    ['node:http', 'export const createServer = state.createServer'],
    ['node:fs', 'export const existsSync = () => false'],
    ['./device-sync.mjs', "state.events.push('import'); export const createDeviceSync = state.createDeviceSync"],
    ['./store-api.mjs', `export const openDataStore = root => ({ root }), applyChange = null,
      applyResolve = null, buildState = null`],
    ['./session-bridge.mjs', 'export const loadSessionBridge = async () => ({})'],
    ['./static.mjs', 'export const isStaticPath = () => false, serveStatic = null'],
    ['./log.mjs', 'export const logEvent = () => {}, describeError = String'],
    ['./http.mjs', `export class HttpError extends Error {}
      export const badRequest = Error, notFound = Error, isLoopbackAddress = () => true,
      requireOrigin = () => 'http://127.0.0.1:1234', requireSameOrigin = () => {},
      readJsonObject = async () => ({}), sendJson = () => {}, sendError = () => {}`],
  ]);
  t.after(() => { delete globalThis[key]; });

  // Data URLs have no directory. Keep the server's file URL for its web path
  // and substitute only specifiers, leaving dynamic imports lazy.
  let source = serverSource;
  function substitute(label, patterns, value, expected) {
    let count = 0;
    for (const pattern of patterns) {
      source = source.replaceAll(pattern, () => {
        count++;
        return JSON.stringify(value);
      });
    }
    assert.equal(count, expected, `Fixture substitutions for ${label}: expected ${expected}, found ${count}`);
  }

  substitute('import.meta.url', ['import.meta.url'], entry.href, 2);
  for (const [specifier, body] of modules) {
    const url = moduleUrl(`const state = globalThis.${key}; ${body}`);
    const expected = specifier === './store-api.mjs' ? 3 : 1;
    substitute(specifier, [`'${specifier}'`, `"${specifier}"`], url, expected);
  }
  const { startServer, main } = await import(moduleUrl(
    `const process = globalThis.${key}.process;\n${source}\nexport { main };`,
  ));
  return { server, events, pending, process, main, start: sync => startServer({ data: '/fake', sync }) };
}

for (const failure of ['config', 'setup', 'listen', 'bind', 'address']) {
  test('rollback on ' + failure, async t => {
    const { start, events, server } = await fixture(t, failure);
    await assert.rejects(start('/config'), new RegExp(failure));
    assert.equal(events.includes('listen'), !['config', 'setup'].includes(failure));
    assert.equal(events.filter(e => e === 'release').length, failure === 'config' ? 0 : 1);
    assert.ok(!server.listening);
  });
}

test('disabled sync stays unloaded and the route stays inactive', async t => {
  const { start, events } = await fixture(t);
  const server = await start();
  await server.request();
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(events, ['listen', 'stop']);
});

test('idle close without a callback releases before other close listeners', async t => {
  const { start, events } = await fixture(t);
  const server = await start('/config');
  server.once('close', () => events.push('observed'));
  server.close();
  await turn();
  assert.deepEqual(events.slice(-3), ['stop', 'release', 'observed']);
});

test('close drains concurrent success and rejection after socket closure', async t => {
  const { start, events, pending } = await fixture(t);
  const server = await start('/config');
  const requests = [server.request(), server.request()];
  await turn();
  assert.equal(pending.length, 2);
  assert.equal(server.close(function () {
    assert.equal(this, server);
    events.push('callback');
  }), server);
  await turn();
  assert.equal(events.at(-1), 'stop');
  pending[0].resolve({});
  await requests[0];
  assert.equal(events.at(-1), 'stop');
  pending[1].reject(Error('offline'));
  await requests[1];
  await turn();
  assert.deepEqual(events.slice(-2), ['release', 'callback']);
  server.close();
  await turn();
  assert.equal(events.filter(e => e === 'release').length, 1);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(signal + ' waits for sync and ignores repeated shutdown', async t => {
    const { main, process, server, pending, events } = await fixture(t);
    await main(['--data', '/fake', '--sync-config', '/config']);
    const request = server.request();
    await turn();
    process.emit(signal, signal);
    process.emit(signal === 'SIGINT' ? 'SIGTERM' : 'SIGINT');
    await turn();
    assert.deepEqual(events.slice(2), ['listen', 'stop']);
    pending[0].resolve({});
    await request;
    await turn();
    assert.deepEqual(events.slice(2), ['listen', 'stop', 'release', 'exit 0']);
  });
}
