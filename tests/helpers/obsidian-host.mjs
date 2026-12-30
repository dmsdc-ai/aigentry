import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// Offline Node HTTP-shaped transport. Responses are explicit test data; no sockets.
export function documentTransport(defaultReply = { headers: { 'content-type': 'text/html' }, body: '<html><body><main>Dynamic fixture</main></body></html>' }) {
  const requests = [], waiting = [];
  let automatic = true;
  function respond(entry, reply = defaultReply) {
    const response = new EventEmitter();
    Object.assign(response, { statusCode: 200, headers: { 'content-type': 'text/html' }, complete: true,
      destroy() { this.destroyed = true; } }, reply);
    entry.callback(response);
    if (!response.destroyed) {
      response.emit('data', Buffer.from(reply.body ?? ''));
      response.emit('end');
    }
  }
  const http = { request(options, callback) {
    assert.equal(options.method, 'GET');
    assert.equal(options.path, '/');
    assert.ok(['127.0.0.1', '::1'].includes(options.hostname));
    assert.equal(options.agent, false);
    assert.equal(options.headers['Accept-Encoding'], 'identity');
    const request = new EventEmitter();
    const entry = { options: JSON.parse(JSON.stringify(options)), callback, request };
    requests.push(entry);
    request.destroy = () => { request.destroyed = true; };
    request.end = () => {
      if (automatic) queueMicrotask(() => respond(entry));
      else waiting.push(entry);
    };
    return request;
  } };
  return { http, requests, waiting, respond, manual() { automatic = false; } };
}

// RAFs run on successive virtual 16 ms frames; timers honor their deadlines.
// Cancellation is checked at dispatch, including callbacks canceled in the same turn.
export function clock() {
  let now = 0, sequence = 0;
  const jobs = new Map();
  const add = (fn, delay) => { const id = ++sequence; jobs.set(id, { fn, due: now + delay }); return id; };
  const api = {
    setTimeout: (fn, ms = 0) => add(fn, Math.max(0, Number(ms))),
    clearTimeout: id => jobs.delete(id),
    requestAnimationFrame: fn => add(fn, 16 - now % 16),
    cancelAnimationFrame: id => jobs.delete(id),
  };
  async function advance(ms, checkpoint = () => {}) {
    const end = now + ms;
    await new Promise(resolve => setImmediate(resolve));
    checkpoint();
    let turns = 0;
    while (true) {
      const due = [...jobs.values()].map(j => j.due).filter(n => n <= end);
      if (!due.length) break;
      assert.ok(++turns < 1000, 'unbounded virtual scheduling');
      now = Math.min(...due);
      const batch = [...jobs].filter(([,j]) => j.due === now);
      for (const [id,j] of batch) if (jobs.delete(id)) j.fn(now);
      await new Promise(resolve => setImmediate(resolve));
      checkpoint();
    }
    now = end;
    checkpoint();
  }
  return { ...api, advance, jobs, get now() { return now; } };
}


// Obsidian calls immediately once ready, otherwise once when layout becomes ready.
export function layoutReady(initiallyReady = true) {
  let ready = initiallyReady;
  const callbacks = [];
  return {
    onLayoutReady(callback) { if (ready) callback(); else callbacks.push(callback); },
    complete() { ready = true; for (const callback of callbacks.splice(0)) callback(); },
    get pending() { return callbacks.length; },
  };
}
