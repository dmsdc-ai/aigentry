/**
 * HTTP plumbing for the local product server (task #1366).
 *
 * Node builtins only. Everything here is a guard or a formatter - no routing, no
 * storage, no sessions. The guards are deliberately exact-match and fail closed:
 *
 *  - Host: only the loopback authority this process is actually listening on is
 *    accepted, so a DNS-rebinding name that resolves to 127.0.0.1 cannot drive
 *    the API from a page the user did not open.
 *  - Origin: a state-changing request must carry the Origin of this very server
 *    plus the custom `X-Aigentry: 1` header. A custom header cannot be attached
 *    to a cross-origin request without a preflight, and no CORS header is ever
 *    emitted, so the preflight has nothing to succeed with.
 *  - Body: JSON only, hard byte cap, read into memory with the cap enforced
 *    while reading rather than after. An oversized body is drained and dropped,
 *    never torn off the socket, so the client reads the 413 it earned.
 *
 * Errors are HttpError instances; a response body for a non-2xx status is always
 * the JSON object { error }.
 */

const JSON_TYPE = 'application/json; charset=utf-8';

/** Request body cap. The store refuses a change body above 1 MiB anyway. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Loopback peers. A connection from anywhere else is refused outright. */
const LOOPBACK = Object.freeze(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * An error with an HTTP status. `expose` marks a message as safe and useful to
 * return verbatim; an unexpected error is reported as a generic failure instead.
 */
export class HttpError extends Error {
  constructor(status, message, { expose = true } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.expose = expose;
  }
}

export const badRequest = (message) => new HttpError(400, message);
export const forbidden = (message) => new HttpError(403, message);
export const notFound = (message) => new HttpError(404, message);
export const conflict = (message) => new HttpError(409, message);
export const unavailable = (message) => new HttpError(503, message);

/** True only for a loopback socket address. 127.0.0.0/8 is accepted as loopback. */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  if (LOOPBACK.includes(address)) return true;
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(address);
}

/**
 * Headers sent on every response. CSP keeps the product to its own origin: no
 * CDN, no remote font, no remote script, no framing. Inline script and style are
 * allowed because the static product is a single self-contained page; external
 * origins remain blocked, which is the property this server must guarantee.
 */
export function baseHeaders() {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

export function send(res, status, type, body, extra = {}) {
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, {
    ...baseHeaders(),
    ...extra,
    'Content-Type': type,
    'Content-Length': payload ? payload.byteLength : 0,
  });
  if (res.req.method === 'HEAD' || !payload) res.end();
  else res.end(payload);
}

export const sendJson = (res, status, value, extra = {}) =>
  send(res, status, JSON_TYPE, JSON.stringify(value), extra);

/** Every non-2xx response body, without exception, is { error: string }. */
export const sendError = (res, status, message, extra = {}) =>
  sendJson(res, status, { error: message }, extra);

/**
 * The authority this server answers to, derived from the listening port. Only
 * loopback names are ever valid: the socket is bound to 127.0.0.1, so any other
 * Host header means the request was aimed somewhere else.
 */
export function allowedAuthorities(port) {
  const names = ['127.0.0.1', 'localhost', '[::1]'];
  const authorities = names.map((name) => `${name}:${port}`);
  // A bare authority is only legal when the port is the scheme default.
  if (port === 80) authorities.push(...names);
  return authorities;
}

/**
 * Validate the Host header and return this server's own origin string.
 * 421 Misdirected Request: the connection reached us, the authority did not.
 */
export function requireOrigin(req, port) {
  const host = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
  if (host === '') throw new HttpError(400, 'Host header is required');
  if (!allowedAuthorities(port).includes(host)) {
    throw new HttpError(421, 'request was addressed to an unexpected host');
  }
  return `http://${host}`;
}

/**
 * Same-origin gate for a state-changing request: the browser-set Origin must be
 * this server, the custom header must be present, and a Sec-Fetch-Site hint, if
 * the browser sent one, must not say the request came from elsewhere.
 */
export function requireSameOrigin(req, origin) {
  const sent = typeof req.headers.origin === 'string' ? req.headers.origin.toLowerCase() : '';
  if (sent !== origin) throw forbidden('cross-origin request refused');
  if (req.headers['x-aigentry'] !== '1') throw forbidden('X-Aigentry: 1 header is required');
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') {
    throw forbidden('cross-site request refused');
  }
}

function requireJsonType(req) {
  const type = req.headers['content-type'];
  if (typeof type !== 'string' || !/^application\/json\s*(?:;.*)?$/i.test(type.trim())) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

/**
 * Read the request body, keeping at most `limit` bytes and discarding the rest.
 *
 * The socket is never destroyed here. A client that is still writing when the cap
 * is passed must be able to finish its write and then read the 413 answer, so the
 * stream is drained instead of torn down: dropping it mid-write makes the client
 * fail with EPIPE and never see the refusal, which looks like a crash rather than
 * a policy. Memory stays bounded because only the first `limit` bytes are kept,
 * and time stays bounded because the server sets requestTimeout for the whole
 * request. `overflow` reports that something beyond the cap arrived.
 */
async function readCapped(req, limit) {
  const chunks = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      overflow = true;
      continue;
    }
    chunks.push(chunk);
  }
  return { chunks, overflow };
}

/** Read a capped JSON object body. Rejects a non-object and anything oversized. */
export async function readJsonObject(req, limit = MAX_BODY_BYTES) {
  requireJsonType(req);
  const declared = Number(req.headers['content-length'] ?? NaN);
  // A declared length over the cap is refused on the header alone, but the body
  // is still drained so the refusal reaches the client instead of an EPIPE.
  const declaredTooLarge = Number.isFinite(declared) && declared > limit;
  const { chunks, overflow } = await readCapped(req, declaredTooLarge ? 0 : limit);
  if (declaredTooLarge || overflow) throw new HttpError(413, 'request body is too large');
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') throw badRequest('request body is empty');
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest('request body is not valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('request body must be a JSON object');
  }
  return value;
}
