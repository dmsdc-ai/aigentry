// The two-process exchange harness, as the journey cases reach it.
//
// THIS IS A PROTOCOL SUBSTITUTE, never device evidence: two processes of one
// build on one machine. Every record carries `kind: 'protocol-substitute'` and
// `proves_device: false`, and `labelled()` below fails if either is dropped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp } from './_harness.mjs';
import { newPeer, CUT_POINTS } from '../harness/two-process/peer.mjs';

export { CUT_POINTS };

/** Two peers over one transport directory, each with its own root and home. */
export function pair(name) {
  const base = tmp(name);
  const made = (...parts) => {
    const dir = path.join(base, ...parts);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const transportDir = made('transport');
  const side = (who) => newPeer({
    root: made(who, 'root'),
    home: made(who, 'home'),
    journalRoot: made(who, 'journal'),
    transportDir,
  });
  return { sender: side('sender'), receiver: side('receiver') };
}

/** Every result the journey rows read must carry both labels. */
export function labelled(result, what) {
  assert.equal(result.kind, 'protocol-substitute', `${what}: kind`);
  assert.equal(result.proves_device, false, `${what}: proves_device`);
  return result;
}
