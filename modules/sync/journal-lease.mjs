import * as fs from 'node:fs';
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const { O_RDONLY, O_NONBLOCK, O_DIRECTORY, O_NOFOLLOW, O_RDWR, O_CREAT, O_EXCL } = fs.constants;
const bigint = { bigint: true };

function requireLease(condition) {
  if (!condition) throw new Error('journal lease: unsafe path or lost ownership');
}

function sameEntry(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function privateRoot(root, uid) {
  requireLease(typeof root === 'string' && root !== '/' && resolve(root) === root
    && fs.realpathSync.native(root) === root && BigInt(process.geteuid()) === uid);
  const dir = fs.lstatSync(root, bigint);
  requireLease(dir.isDirectory() && dir.uid === uid && (dir.mode & 0o7777n) === 0o700n);

  // A sticky shared ancestor (e.g. /private/tmp) protects each trusted child.
  for (let path = dirname(root); ; path = dirname(path)) {
    const parent = fs.lstatSync(path, bigint);
    requireLease(parent.isDirectory() && (parent.uid === uid || parent.uid === 0n)
      && ((parent.mode & 0o022n) === 0n || (parent.mode & 0o1000n) !== 0n));
    if (path === dirname(path)) return dir;
  }
}

/**
 * One cooperating owner per existing private service root. Keep both inodes
 * pinned until release. Never reclaim a marker, even after partial creation.
 */
export function acquireJournalLease(root, directoryId, onInitialSyncError) {
  requireLease(typeof process.geteuid === 'function' && O_DIRECTORY && O_NOFOLLOW);
  const uid = BigInt(process.geteuid());
  const directory = privateRoot(root, uid);
  requireLease(directoryId === undefined || directoryId === `${directory.dev}:${directory.ino}`);
  const path = join(root, '.device-sync.lease');
  const token = randomBytes(32);
  const dirFd = fs.openSync(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let fd;
  let closed = false;

  function verifyRoot() {
    requireLease(sameEntry(directory, fs.fstatSync(dirFd, bigint))
      && sameEntry(directory, privateRoot(root, uid)));
  }

  function verifyMarker(size) {
    verifyRoot();
    const marker = fs.fstatSync(fd, bigint);
    requireLease(marker.isFile() && marker.nlink === 1n && marker.uid === uid
      && (marker.mode & 0o7777n) === 0o600n && marker.size === BigInt(size)
      && sameEntry(marker, fs.lstatSync(path, bigint)));
  }

  function verifyOwnership() {
    verifyMarker(token.length);
    const bytes = Buffer.alloc(token.length + 1);
    requireLease(fs.readSync(fd, bytes, 0, bytes.length, 0) === token.length
      && token.equals(bytes.subarray(0, token.length)));
    verifyMarker(token.length);
  }

  function dispose() {
    closed = true;
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } finally {
      fs.closeSync(dirFd);
    }
  }

  function assertOwned() {
    if (closed) throw new Error('journal lease: closed');
    try {
      verifyOwnership();
    } catch (error) {
      dispose();
      throw error;
    }
  }

  // Preserve the synced marker across repeated cleanup. The path may
  // already name a successor, so retention only closes our descriptors.
  function retain() {
    if (!closed) dispose();
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      verifyOwnership();
      fs.unlinkSync(path);
      fs.fsyncSync(dirFd);
    } finally {
      dispose();
    }
  }

  try {
    verifyRoot();
    fd = fs.openSync(path, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    verifyMarker(0);
    requireLease(fs.writeSync(fd, token, 0, token.length, 0) === token.length);
    try {
      fs.fsyncSync(fd);
      fs.fsyncSync(dirFd);
    } catch (error) {
      // Only this still-open creator may release its own complete token.
      // Every uncertain or non-bootstrap failure keeps the original fence.
      if (error.code === 'EIO' && onInitialSyncError) {
        verifyOwnership();
        onInitialSyncError(assertOwned);
        close();
      }
      throw error;
    }
    verifyOwnership();
    return Object.freeze({ assertOwned, close, retain });
  } catch (error) {
    if (!closed) dispose();
    throw error;
  }
}

export const serverMarker = '.device-sync.initialized';
export const enrollmentMarker = '.device-sync.enrolling';
export const receiptName = '.peer-init';
function id(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function inspect(stat, directory) {
  requireLease(stat.uid === BigInt(process.geteuid()) &&
    (directory ? stat.isDirectory() && (stat.mode & 0o7777n) === 0o700n :
      stat.isFile() && stat.nlink === 1n && (stat.mode & 0o7777n) === 0o600n));
  return id(stat);
}

// Callers supply only fixed names or validated slot numbers. Bind the actual
// files as well as the logical replay, including the empty journal directory.
export function evidence(path, directory = false) {
  const pin = inspect(fs.lstatSync(path, bigint), directory);
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (directory ? O_DIRECTORY : 0));
  try {
    const file = fs.fstatSync(fd, bigint);
    requireLease(inspect(file, directory) === pin && (directory || file.size <= 1048576n));
    const bytes = directory ? null : Buffer.alloc(Number(file.size) + 1);
    if (bytes) requireLease(fs.readSync(fd, bytes, 0, bytes.length, 0) === Number(file.size));
    const hash = bytes && createHash('sha256').update(bytes.subarray(0, -1)).digest('hex');
    requireLease(inspect(fs.lstatSync(path, bigint), directory) === pin);
    return [pin, hash];
  } finally { fs.closeSync(fd); }
}

// A receipt exists only for a handled failure. The signature is over the
// independently reconstructed transcript, never over fields supplied by disk.
export function initialization(root, owned, key, scope, marker = receiptName) {
  requireLease([receiptName, enrollmentMarker, serverMarker].includes(marker));
  const path = join(root, marker);
  const publicKey = createPublicKey(key);
  requireLease(publicKey.asymmetricKeyType === 'ed25519');
  const authority = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  function message(pin, prefix) {
    return Buffer.from('peer.initialization.v1\0' + JSON.stringify([root, id(fs.lstatSync(root, bigint)),
      authority, scope, pin, prefix]));
  }
  function flush() {
    owned();
    const fd = fs.openSync(root, O_RDONLY | O_NOFOLLOW | O_DIRECTORY);
    try {
      requireLease(id(fs.fstatSync(fd, bigint)) === id(fs.lstatSync(root, bigint)));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    owned();
  }
  function verifyReceipt(prefix) {
    owned();
    const pin = inspect(fs.lstatSync(path, bigint), false);
    const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const file = fs.fstatSync(fd, bigint);
      requireLease(inspect(file, false) === pin && file.size === 64n &&
        verify(null, message(pin, prefix), publicKey, fs.readFileSync(fd)));
    } finally { fs.closeSync(fd); }
    owned();
    return pin;
  }
  function record(prefix) {
    owned();
    const fd = fs.openSync(path, 'wx', 0o600);
    try {
      const pin = inspect(fs.fstatSync(fd, bigint), false);
      fs.writeFileSync(fd, sign(null, message(pin, prefix), key));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    flush();
    verifyReceipt(prefix);
  }
  // Consume only the exact receipt verified at the start of this retry.
  function resume(prefix) {
    const pin = verifyReceipt(prefix);
    return () => {
      requireLease(verifyReceipt(prefix) === pin && inspect(fs.lstatSync(path, bigint), false) === pin);
      fs.unlinkSync(path);
      flush();
    };
  }
  return marker === serverMarker ? { record, verify: verifyReceipt } : { record, resume, flush };
}
