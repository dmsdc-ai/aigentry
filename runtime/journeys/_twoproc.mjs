// The two-process exchange harness, as the journey map reaches it (J14).
//
// U8 asked for five `cases.tsv` rows whose runner is
// `runtime/harness/two-process/peer.mjs`. The journey table only records a row
// a journey case produces, so the four JS rows are driven from here, with the
// same calls as `tests/two-process-exchange.test.mjs` cases 1-3 and 6.
//
// THIS IS A PROTOCOL SUBSTITUTE, never device evidence: two processes of one
// build on one machine. Every record carries `kind: 'protocol-substitute'` and
// `proves_device: false`, and `labelled()` below fails if either is dropped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, '..', '..');
const HARNESS = path.join(PKG, 'runtime', 'harness', 'two-process');

export const { newPeer, CUT_POINTS, report, PROVISIONAL } =
  await import(path.join(HARNESS, 'peer.mjs'));

let seq = 0;

/** One fresh owner-only scratch root per case, outside the tree when asked. */
function scratch(name) {
  seq += 1;
  const root = path.join(
    process.env.AIGENTRY_SAFE_SCRATCH || path.join(PKG, '.harness-scratch'),
    `j14-${process.pid}-${seq}-${name}`,
  );
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** Two peers over one transport directory, each with its own root and home. */
export function pair(name) {
  const base = scratch(name);
  const transportDir = path.join(base, 'transport');
  const side = (who) => {
    const own = path.join(base, who);
    for (const sub of ['root', 'home', 'journal']) {
      fs.mkdirSync(path.join(own, sub), { recursive: true, mode: 0o700 });
    }
    return newPeer({
      root: path.join(own, 'root'),
      home: path.join(own, 'home'),
      journalRoot: path.join(own, 'journal'),
      transportDir,
      name: who,
    });
  };
  fs.mkdirSync(transportDir, { recursive: true, mode: 0o700 });
  return { base, transportDir, sender: side('sender'), receiver: side('receiver') };
}

/** Every result the journey rows read must carry both labels. */
export function labelled(result, what) {
  assert.equal(result.kind, 'protocol-substitute', `${what}: kind`);
  assert.equal(result.proves_device, false, `${what}: proves_device`);
  return result;
}
