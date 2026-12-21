'use strict';
/**
 * Same-origin client for the shared v4 contract. Loopback only: the base origin
 * is validated once, so a redirect or a typo can never send a request off box.
 * No credentials are ever attached.
 */
const { randomUUID } = require('node:crypto');
const { PreflightError } = require('./errors.cjs');

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertLoopback(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || !LOCAL_HOSTS.has(url.hostname)) {
    throw new PreflightError(`Refusing a non-loopback origin: ${origin}`);
  }
  return url.origin;
}

function createClient(rawOrigin) {
  const origin = assertLoopback(rawOrigin);

  /** @returns {Promise<{status:number, ok:boolean, headers:object, body:any, text:string, url:string}>} */
  async function request(method, pathname, options) {
    const opts = options || {};
    const url = `${origin}${pathname}`;
    const headers = { accept: 'application/json' };
    const init = { method, headers, redirect: 'manual' };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      // The guard header is part of the contract; omitAigentryHeader exists only
      // so a check can prove the server refuses a request that lacks it.
      if (!opts.omitAigentryHeader) headers['x-aigentry'] = '1';
      headers.origin = origin;
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    Object.assign(headers, opts.headers || {});
    const response = await fetch(url, init);
    const text = await response.text();
    let body = null;
    try {
      body = text.length ? JSON.parse(text) : null;
    } catch (error) {
      body = null;
    }
    return {
      url,
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: Object.fromEntries(response.headers.entries()),
      body,
      text,
    };
  }

  return {
    origin,
    request,
    getState: () => request('GET', '/api/state'),
    getSessionState: () => request('GET', '/api/session-state'),
    getAsset: pathname => request('GET', pathname, { headers: { accept: '*/*' } }),
    /** POST /api/change; changeId is generated unless the caller pins one. */
    postChange: (change, options) => request('POST', '/api/change', { body: withChangeId(change), ...(options || {}) }),
    postResolve: (change, options) => request('POST', '/api/resolve', { body: withChangeId(change), ...(options || {}) }),
    /** POST /api/session; never carries a credential and never retries. */
    postSession: action => request('POST', '/api/session', { body: action }),
  };
}

function withChangeId(change) {
  return change.changeId ? change : { changeId: randomUUID(), ...change };
}

/** Find one record in a /api/state snapshot. Returns null when absent. */
function findRecord(state, key) {
  const records = state && Array.isArray(state.records) ? state.records : [];
  return records.find(record =>
    record && record.source === (key.source || 'current') && record.kind === key.kind && record.id === key.id) || null;
}

/** Current revision of a record, or 0 when it does not exist yet. */
function revisionOf(state, key) {
  const record = findRecord(state, key);
  return record && Number.isInteger(record.revision) ? record.revision : 0;
}

function findConflict(state, key) {
  const conflicts = state && Array.isArray(state.conflicts) ? state.conflicts : [];
  return conflicts.find(entry => entry && entry.kind === key.kind && entry.id === key.id) || null;
}

module.exports = { createClient, findRecord, revisionOf, findConflict, LOCAL_HOSTS };
