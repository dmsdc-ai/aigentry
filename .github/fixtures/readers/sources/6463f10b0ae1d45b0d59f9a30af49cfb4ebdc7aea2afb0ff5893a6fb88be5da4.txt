/**
 * modules/knowledge/queue-read.mjs — read one task queue snapshot, read-only and
 * fail closed. The queue file is source data: it is opened O_RDONLY|O_NOFOLLOW,
 * never written, never renamed, never locked and never moved, so running the
 * importer cannot change what the queue holds.
 *
 * Refused rather than repaired:
 *   - a symlink, fifo, device, directory or hard-linked file (nlink !== 1);
 *   - a file owned by another user, or group/other writable (mode & 0o022);
 *   - an empty file or one larger than MAX_QUEUE_BYTES;
 *   - a file whose size, mtime or ctime changed while it was being read - a
 *     torn snapshot is not imported, the run is reported and may be repeated;
 *   - invalid UTF-8, a BOM, or JSON containing a duplicate member name anywhere.
 *
 * The duplicate-name scan matters because JSON.parse silently keeps the last of
 * `{"id": 12, "id": 13}`: without the scan a row could be imported under an id
 * that is not the one a reader of the file would see.
 */
import * as fs from 'node:fs';

export const MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const MAX_DEPTH = 64;

/** JSON scalars, matched in place so a large file is scanned in one pass. */
const SCALAR = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;

function fail(message) {
  throw new Error('knowledge queue: ' + message);
}

/**
 * Walk the JSON text once and reject any object that names the same member
 * twice. Structural validation only - JSON.parse still has the last word on
 * escapes and numeric ranges.
 */
export function assertUniqueKeys(text) {
  let pos = 0;
  const end = text.length;

  const space = () => {
    while (pos < end && (text[pos] === ' ' || text[pos] === '\n' || text[pos] === '\r' || text[pos] === '\t')) pos++;
  };

  const string = () => {
    const start = pos++;
    while (pos < end) {
      const char = text[pos++];
      if (char === '"') return text.slice(start, pos);
      if (char === '\\') pos++;
    }
    return fail('unterminated string');
  };

  const value = depth => {
    if (depth > MAX_DEPTH) fail('nested too deeply');
    space();
    const char = text[pos];
    if (char === '{') {
      pos++;
      space();
      if (text[pos] === '}') { pos++; return; }
      const keys = new Set();
      for (;;) {
        space();
        if (text[pos] !== '"') fail('expected a member name');
        let key;
        try {
          key = JSON.parse(string());
        } catch {
          return fail('invalid member name');
        }
        if (keys.has(key)) fail('duplicate member name in the queue snapshot');
        keys.add(key);
        space();
        if (text[pos++] !== ':') fail('expected a colon');
        value(depth + 1);
        space();
        const separator = text[pos++];
        if (separator === '}') return;
        if (separator !== ',') fail('expected a comma or closing brace');
      }
    }
    if (char === '[') {
      pos++;
      space();
      if (text[pos] === ']') { pos++; return; }
      for (;;) {
        value(depth + 1);
        space();
        const separator = text[pos++];
        if (separator === ']') return;
        if (separator !== ',') fail('expected a comma or closing bracket');
      }
    }
    if (char === '"') { string(); return; }
    SCALAR.lastIndex = pos;
    const scalar = SCALAR.exec(text);
    if (!scalar) fail('invalid JSON value');
    pos = SCALAR.lastIndex;
  };

  value(0);
  space();
  if (pos !== end) fail('trailing content after the JSON document');
}

/** The queue bytes, with every identity and permission check applied. */
export function readQueueBytes(path) {
  if (typeof path !== 'string' || path.length === 0) fail('a queue path is required');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) fail('the queue path is not a regular file');
    if (before.nlink !== 1) fail('the queue file is hard linked');
    if (before.uid !== process.getuid()) fail('the queue file has a foreign owner');
    if (before.mode & 0o022) fail('the queue file is group or world writable');
    if (before.size === 0) fail('the queue file is empty');
    if (before.size > MAX_QUEUE_BYTES) fail('the queue file exceeds the byte limit');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count <= 0) fail('the queue file ended early');
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs || after.nlink !== 1) {
      fail('the queue file changed while it was being read');
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/** Parse queue bytes into `{ tasks, completed }`, both arrays. */
export function parseQueue(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return fail('the queue file is not valid UTF-8');
  }
  if (text.charCodeAt(0) === 0xfeff) fail('the queue file starts with a byte order mark');
  assertUniqueKeys(text);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return fail('the queue file is not valid JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('the queue document must be a JSON object');
  for (const field of ['tasks', 'completed']) {
    if (!Object.hasOwn(doc, field) || !Array.isArray(doc[field])) {
      fail(`the queue document must carry an array "${field}"`);
    }
  }
  return { tasks: doc.tasks, completed: doc.completed };
}

/** Read and parse one queue snapshot. */
export function readQueue(path) {
  return parseQueue(readQueueBytes(path));
}
