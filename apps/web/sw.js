/*
 * Aigentry web client service worker (task #1366).
 *
 * Scope of this file, deliberately narrow:
 *   - it makes the *shell* available offline - the document, the manifest and
 *     the icon - so the installed app opens and can say it is offline instead
 *     of showing a browser error page;
 *   - it never stores API data. Every /api/ request, and every request that is
 *     not a same-origin GET, is passed straight through untouched: no cache
 *     read, no cache write, no response rewriting. Task, note, session and host
 *     state therefore only ever lives in the page, never in the Cache Storage
 *     of a shared or lost device;
 *   - it updates safely. Caches are versioned, the old version is only removed
 *     once the new worker activates, and a waiting worker never takes over on
 *     its own: it waits for the page to ask. A background swap mid-session
 *     cannot leave a half-updated app.
 *
 * No dependency, no CDN, no external resource: every URL touched here is
 * same-origin on the loopback server.
 */

'use strict';

/** Bump on every shell change: the name *is* the cache-busting mechanism. */
const VERSION = 'v10';
const CACHE_PREFIX = 'aigentry-shell-';
const SHELL_CACHE = CACHE_PREFIX + VERSION;

/** The navigation fallback. Precaching this is what makes the app open offline. */
const SHELL_DOCUMENT = '/';
/** Precached when available; a miss here degrades looks, not function. */
const SHELL_ASSETS = ['/manifest.webmanifest', '/icon.svg'];
/** Only these paths may ever enter the cache. */
const CACHEABLE_PATHS = [SHELL_DOCUMENT, ...SHELL_ASSETS];
/** Never cached, never served from cache, never inspected. */
const API_PREFIX = '/api/';
/** The page asks for a takeover; nothing else is accepted. */
const SKIP_WAITING_MESSAGE = 'aigentry:skip-waiting';
const VERSION_MESSAGE = 'aigentry:version';
/** How long a navigation waits for the network before the offline shell is shown. */
const NAVIGATION_TIMEOUT_MS = 3000;

/**
 * What this worker is allowed to do with a request.
 *   'document' - a navigation: network first, offline shell as fallback
 *   'asset'    - a precached shell file: cache first, refreshed in background
 *   'bypass'   - not ours: API data, cross-origin, non-GET, ranges, the worker
 *                script itself. Returned to the browser untouched.
 */
function classify(request, scopeOrigin) {
  if (!request || request.method !== 'GET') return 'bypass';
  let url;
  try {
    url = new URL(request.url, scopeOrigin);
  } catch {
    return 'bypass';
  }
  if (url.origin !== scopeOrigin) return 'bypass';
  // API traffic is the point of the app, and exactly what must not be stored.
  if (url.pathname === '/api' || url.pathname.startsWith(API_PREFIX)) return 'bypass';
  if (url.pathname === '/sw.js') return 'bypass';
  // A media range cannot be satisfied from a whole cached body.
  if (request.headers && typeof request.headers.has === 'function' && request.headers.has('range')) return 'bypass';
  if (request.mode === 'navigate') return 'document';
  if (CACHEABLE_PATHS.includes(url.pathname) && url.search === '') return 'asset';
  return 'bypass';
}

/**
 * A response worth storing: a complete, same-origin, 200 OK body that the
 * server did not mark no-store, and not the result of a redirect (a redirected
 * response cannot be replayed as a navigation result).
 */
function isCacheable(response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (response.type !== 'basic' && response.type !== 'default') return false;
  const control = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('cache-control')
    : null;
  return !(control && control.toLowerCase().includes('no-store'));
}

/** Caches from older versions of this worker - and nothing else - are removable. */
function staleCaches(names, current) {
  return names.filter(name => name.startsWith(CACHE_PREFIX) && name !== current);
}

/** Only an explicit, correctly shaped page request may promote a waiting worker. */
function isSkipWaitingMessage(data) {
  if (typeof data === 'string') return data === SKIP_WAITING_MESSAGE;
  return Boolean(data) && typeof data === 'object' && data.type === SKIP_WAITING_MESSAGE;
}

function isVersionMessage(data) {
  if (typeof data === 'string') return data === VERSION_MESSAGE;
  return Boolean(data) && typeof data === 'object' && data.type === VERSION_MESSAGE;
}

/* ------------------------------------------------------------------ *
 * Runtime. Each handler is small and does one thing.
 * ------------------------------------------------------------------ */

/** Precache the shell. The document is required; the extras are best effort. */
async function install(scope) {
  const cache = await scope.caches.open(SHELL_CACHE);
  // Fail fast: without the document there is no offline shell, so the install
  // must not report success.
  await cache.add(new Request(SHELL_DOCUMENT, { cache: 'reload' }));
  for (const path of SHELL_ASSETS) {
    try {
      await cache.add(new Request(path, { cache: 'reload' }));
    } catch (error) {
      // A missing icon or manifest is not worth refusing the whole install.
      console.warn('[aigentry sw] shell asset not precached:', path, error && error.message);
    }
  }
}

/** Drop previous shell versions once this worker is the active one. */
async function activate(scope) {
  if (scope.registration && scope.registration.navigationPreload) {
    try {
      await scope.registration.navigationPreload.enable();
    } catch {
      // Not supported here; the plain network path below still works.
    }
  }
  const names = await scope.caches.keys();
  await Promise.all(staleCaches(names, SHELL_CACHE).map(name => scope.caches.delete(name)));
  await scope.clients.claim();
}

/** Resolve to the network response, or to undefined when it fails or is slow. */
function withTimeout(promise, ms) {
  let timer;
  const expiry = new Promise(resolve => { timer = setTimeout(() => resolve(undefined), ms); });
  // The timer is always cleared, so a fast network leaves nothing pending.
  return Promise.race([promise.catch(() => undefined), expiry]).finally(() => clearTimeout(timer));
}

/**
 * Navigation: the live document wins when the network answers, so a deployed
 * change is picked up on the next visit; the precached shell answers when it
 * does not, so the installed app still opens offline.
 */
async function handleDocument(scope, event) {
  const cache = await scope.caches.open(SHELL_CACHE);
  const preload = event.preloadResponse ? await withTimeout(Promise.resolve(event.preloadResponse), NAVIGATION_TIMEOUT_MS) : undefined;
  const fresh = preload ?? await withTimeout(fetch(event.request), NAVIGATION_TIMEOUT_MS);
  if (fresh && fresh.ok) {
    if (isCacheable(fresh)) {
      // Keep the offline shell current, but never block the response on it.
      event.waitUntil(cache.put(SHELL_DOCUMENT, fresh.clone()).catch(() => {}));
    }
    return fresh;
  }
  const cached = await cache.match(SHELL_DOCUMENT);
  if (cached) return cached;
  if (fresh) return fresh;
  // Honest failure rather than a fabricated page.
  return new Response('Aigentry is offline and no shell is cached yet.', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Shell asset: instant from cache, refreshed in the background for next time. */
async function handleAsset(scope, event) {
  const cache = await scope.caches.open(SHELL_CACHE);
  const cached = await cache.match(event.request);
  const update = fetch(event.request)
    .then(response => {
      if (isCacheable(response)) return cache.put(event.request, response.clone()).then(() => response);
      return response;
    })
    .catch(() => undefined);
  if (cached) {
    event.waitUntil(update.catch(() => {}));
    return cached;
  }
  const fresh = await update;
  if (fresh) return fresh;
  return new Response('', { status: 504, headers: { 'cache-control': 'no-store' } });
}

function register(scope) {
  scope.addEventListener('install', event => {
    // The new worker does NOT promote itself here: it waits until a page asks,
    // so an open session is never swapped under its own feet.
    event.waitUntil(install(scope));
  });

  scope.addEventListener('activate', event => {
    event.waitUntil(activate(scope));
  });

  scope.addEventListener('fetch', event => {
    const kind = classify(event.request, scope.location.origin);
    // 'bypass' means exactly that: respondWith is not called, so the browser
    // performs the request as if no worker existed.
    if (kind === 'document') event.respondWith(handleDocument(scope, event));
    else if (kind === 'asset') event.respondWith(handleAsset(scope, event));
  });

  scope.addEventListener('message', event => {
    const data = event.data;
    if (isSkipWaitingMessage(data)) {
      scope.skipWaiting();
      return;
    }
    if (isVersionMessage(data) && event.ports && event.ports[0]) {
      event.ports[0].postMessage({ type: VERSION_MESSAGE, version: VERSION, cache: SHELL_CACHE });
    }
  });
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') register(self);

// Reachable only from the offline tests; a service worker scope has no `module`.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    VERSION,
    CACHE_PREFIX,
    SHELL_CACHE,
    SHELL_DOCUMENT,
    SHELL_ASSETS,
    CACHEABLE_PATHS,
    API_PREFIX,
    SKIP_WAITING_MESSAGE,
    VERSION_MESSAGE,
    classify,
    isCacheable,
    staleCaches,
    isSkipWaitingMessage,
    isVersionMessage,
    register,
  };
}
