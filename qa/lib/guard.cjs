'use strict';
/**
 * Network and page guard.
 *
 * Two jobs, both required by the brief:
 *   1. the run must make no external call - every request to anything other
 *      than the run's own loopback origin is aborted and recorded as a
 *      violation, so "no external requests" is an observation, not a promise;
 *   2. anything a page says about itself - dialogs, page errors, console
 *      errors, response failures - is collected for legible failure reports and
 *      for the XSS probe, which treats a dialog as a successful injection.
 */
const { LOCAL_HOSTS } = require('./api.cjs');

const INERT_SCHEMES = new Set(['data:', 'blob:', 'about:']);

function classify(url, origin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return { allowed: false, reason: `unparseable URL: ${url}` };
  }
  if (INERT_SCHEMES.has(parsed.protocol)) return { allowed: true, reason: `${parsed.protocol} (inert)` };
  if (parsed.origin === origin) return { allowed: true, reason: 'same origin' };
  if ((parsed.protocol === 'http:' || parsed.protocol === 'ws:') && LOCAL_HOSTS.has(parsed.hostname)) {
    return { allowed: true, reason: 'loopback' };
  }
  return { allowed: false, reason: `off-origin ${parsed.protocol}//${parsed.host}` };
}

function createGuard(origin) {
  /** @type {Array<{url:string, method:string, resourceType:string, reason:string, profile:string}>} */
  const violations = [];
  /** @type {Array<{url:string, method:string, resourceType:string, profile:string}>} */
  const requests = [];
  /** @type {Array<{type:string, message:string, profile:string}>} */
  const dialogs = [];
  /** @type {Array<{message:string, profile:string}>} */
  const pageErrors = [];
  /** @type {Array<{message:string, profile:string}>} */
  const consoleErrors = [];
  /** @type {Array<{url:string, status:number, profile:string}>} */
  const badResponses = [];

  /** Abort everything that is not same-origin loopback, before it leaves. */
  async function attachContext(context, profile) {
    await context.route('**/*', async route => {
      const request = route.request();
      const verdict = classify(request.url(), origin);
      const record = { url: request.url(), method: request.method(), resourceType: request.resourceType(), profile };
      requests.push(record);
      if (verdict.allowed) return route.continue();
      violations.push({ ...record, reason: verdict.reason });
      return route.abort('blockedbyclient');
    });
  }

  function attachPage(page, profile) {
    page.on('dialog', async dialog => {
      dialogs.push({ type: dialog.type(), message: dialog.message(), profile });
      await dialog.dismiss().catch(() => {});
    });
    page.on('pageerror', error => pageErrors.push({ message: String(error && error.message ? error.message : error), profile }));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push({ message: message.text(), profile });
    });
    page.on('response', response => {
      if (response.status() >= 400) badResponses.push({ url: response.url(), status: response.status(), profile });
    });
  }

  function snapshot() {
    return {
      requestCount: requests.length,
      externalAttempts: violations.length,
      violations: violations.slice(0, 20),
      dialogs: dialogs.slice(0, 20),
      pageErrors: pageErrors.slice(0, 20),
      consoleErrors: consoleErrors.slice(0, 20),
      badResponses: badResponses.slice(0, 20),
    };
  }

  return { attachContext, attachPage, snapshot, violations, requests, dialogs, pageErrors, consoleErrors, badResponses };
}

module.exports = { createGuard, classify };
