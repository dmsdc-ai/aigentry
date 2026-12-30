// Digest check and reader for npm package archives. Node built-ins only, no side effects.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;

function stop(why) {
  throw new Error(why);
}

/** The archive has to be the pinned one. Call this before anything is read from it. */
export function verify(archive, pin) {
  const got = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (got !== pin.integrity) {
    stop(`${pin.name}@${pin.version}: not the pinned archive\n  pinned ${pin.integrity}\n  got    ${got}`);
  }
}

/** An entry name without its first folder, as npm does it. A path that could leave the package is refused. */
function insidePackage(name) {
  const parts = name.split('/').slice(1);
  if (parts.length === 0 || parts.some((p) => p === '' || p === '.' || p === '..' || /[\\:\0]/.test(p))) {
    stop(`unsafe path in the archive: ${JSON.stringify(name)}`);
  }
  return parts.join('/');
}

/** The `path` of a pax header, or null. A record reads `<length> <key>=<value>\n`, its length included. */
function paxPath(body) {
  let found = null;
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(' ', at);
    const length = space === -1 ? NaN : Number(body.toString('latin1', at, space));
    if (!(length > space - at + 1) || at + length > body.length) stop('broken pax header in the archive');
    const record = body.toString('utf8', space + 1, at + length - 1);
    if (record.startsWith('path=')) found = record.slice('path='.length);
    at += length;
  }
  return found;
}

/** The files of an npm archive (.tgz) as a Map from path to bytes. Anything but files and folders is refused. */
export function unpack(archive) {
  const tar = gunzipSync(archive);
  const files = new Map();
  let longName = null;
  for (let at = 0; at + BLOCK <= tar.length;) {
    const head = tar.subarray(at, at + BLOCK);
    if (head.every((byte) => byte === 0)) return files;
    const field = (start, end) => head.toString('utf8', start, end).split('\0')[0];

    const size = parseInt(field(124, 136), 8);
    const body = tar.subarray(at + BLOCK, at + BLOCK + size);
    if (!(size >= 0) || body.length !== size) stop('broken entry in the archive');
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;

    const type = field(156, 157) || '0';
    if (type === 'g') continue; // notes about the whole archive
    if (type === 'x') { longName = paxPath(body); continue; } // belongs to the next entry
    const prefix = head.toString('latin1', 257, 263) === 'ustar\0' ? field(345, 500) : '';
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    if (type === '5') continue; // folders come with their files
    if (type !== '0') stop(`entry of type ${JSON.stringify(type)} in the archive: ${JSON.stringify(name)}`);
    files.set(insidePackage(name), body);
  }
  return stop('the archive has no end mark');
}
