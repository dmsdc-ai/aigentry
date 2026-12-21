/**
 * Static product files (task #1366).
 *
 * The product is four files in apps/web, served under an exact allowlist:
 *
 *   /  and  /index.html   ->  index.html
 *   /sw.js                ->  sw.js
 *   /manifest.webmanifest ->  manifest.webmanifest
 *   /icon.svg             ->  icon.svg
 *
 * There is no path arithmetic anywhere: the request path is compared as received
 * against the table below, so `..`, an encoded separator, a backslash, a double
 * slash or a case variant simply does not match and is a 404 - it is never
 * repaired into a file name. The file itself must additionally be a regular file
 * inside apps/web whose realpath is still inside apps/web, so a symlink planted
 * in the web directory cannot publish anything from outside it.
 */
import * as fs from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { notFound, send, HttpError } from './http.mjs';

const HTML = 'text/html; charset=utf-8';

/** The complete set of files this server will ever read from disk for the web UI. */
export const STATIC_ROUTES = Object.freeze({
  '/': { file: 'index.html', type: HTML },
  '/index.html': { file: 'index.html', type: HTML },
  '/sw.js': { file: 'sw.js', type: 'text/javascript; charset=utf-8' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8' },
});

export const isStaticPath = (pathname) => Object.hasOwn(STATIC_ROUTES, pathname);

/** Read one allowlisted file, refusing anything that is not a plain file in webDir. */
function readStatic(webDir, name) {
  const root = resolve(webDir);
  const path = join(root, name);
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw notFound(`${name} is not present in apps/web`);
  if (!stat.isFile()) throw new HttpError(404, `${name} is not a regular file`);
  const real = fs.realpathSync.native(path);
  if (real !== path && !real.startsWith(root + sep)) {
    throw new HttpError(404, `${name} resolves outside apps/web`);
  }
  return fs.readFileSync(path);
}

/**
 * Serve an allowlisted path. GET and HEAD only; the caller has already decided
 * that `pathname` is in the table.
 */
export function serveStatic(res, webDir, pathname) {
  const route = STATIC_ROUTES[pathname];
  const body = readStatic(webDir, route.file);
  // A service worker must be allowed to claim the root scope it is served from.
  const extra = route.file === 'sw.js' ? { 'Service-Worker-Allowed': '/' } : {};
  send(res, 200, route.type, body, extra);
}
