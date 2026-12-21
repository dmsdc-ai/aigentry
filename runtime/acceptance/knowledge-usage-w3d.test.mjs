/**
 * w3d — the residual on w3b: the *parse* path still printed `error.message`.
 *
 * Wave24Review Group 2 confirmed w3b's catch path (a fixed code and sentence,
 * never the thrown message) and named the residual: `parse()`
 * (`modules/knowledge/cli.mjs:356` in the sealed tree) still writes
 * `error.message`, and those messages echo the caller's own argv — which
 * carries whatever the caller put there, including a path and a store value.
 *
 * Same rule as the catch path: a fixed code and one fixed sentence, followed
 * by the usage text. Nothing the caller typed is echoed back.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const ENTRY = path.join(ROOT, 'modules', 'knowledge', 'cli.mjs');

/** A path and a store value a careless caller might type on the line. */
const SECRET_PATH = path.join(os.tmpdir(), 'w3d-secret-store', 'SECRET-BODY-MARKER');
const STORE_VALUE = 'SECRET-BODY-MARKER';

/** Run the knowledge CLI and return exactly what the user saw. */
async function knowledge(args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [ENTRY, ...args]);
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    return { code: error.code, out: error.stdout ?? '', err: error.stderr ?? '' };
  }
}

/** The first line must be `knowledge: <code>: <sentence>` and nothing else. */
const SHAPE = /^knowledge: [a-z][a-z0-9_]{0,63}: [A-Za-z0-9 ,.'’-]+$/;

const CASES = [
  ['an unknown verb', [SECRET_PATH]],
  ['an unknown option', ['import', '--queue', SECRET_PATH, `--${STORE_VALUE}`, 'x']],
  ['an option with no value', ['import', '--queue']],
  ['a repeated option', ['import', '--queue', SECRET_PATH, '--queue', SECRET_PATH]],
  ['a missing required option', ['import', '--dry-run']],
  ['a bad audit-exports line', ['audit-exports', SECRET_PATH]],
];

for (const [label, args] of CASES) {
  test(`w3d ${label} is reported as a code and a sentence, nothing more`, async () => {
    const seen = await knowledge(args);
    assert.notEqual(seen.code, 0, 'a usage error must still fail');
    if (args[0] === 'audit-exports') {
      // This verb answers with its exit status alone, by design, and prints
      // nothing — that is w3b's rule for it and is unchanged.
      assert.equal(seen.err, '', `audit-exports printed: ${JSON.stringify(seen.err)}`);
      return;
    }
    const [first, ...rest] = seen.err.split('\n');
    assert.match(first, SHAPE, `the user was shown: ${JSON.stringify(first)}`);
    // The usage text follows, which is what makes a fixed sentence actionable.
    assert.ok(rest.join('\n').includes('knowledge'), 'the usage text still follows');
  });
}

test('w3d nothing the caller typed is echoed back', async () => {
  for (const [, args] of CASES) {
    const seen = await knowledge(args);
    assert.ok(!seen.err.includes(SECRET_PATH),
      `a path reached the user: ${JSON.stringify(seen.err.split('\n')[0])}`);
    assert.ok(!seen.err.includes(STORE_VALUE),
      `a store value reached the user: ${JSON.stringify(seen.err.split('\n')[0])}`);
    assert.ok(!seen.err.includes(os.tmpdir()), 'a directory reached the user');
  }
});

test('w3d each kind of usage error keeps its own code', async () => {
  const codes = new Set();
  for (const [, args] of CASES) {
    if (args[0] === 'audit-exports') continue;
    const seen = await knowledge(args);
    const match = /^knowledge: ([a-z0-9_]+):/.exec(seen.err);
    assert.ok(match, `no code in ${JSON.stringify(seen.err.split('\n')[0])}`);
    codes.add(match[1]);
  }
  assert.ok(codes.size >= 4,
    `a fixed sentence must still say which mistake it was: ${[...codes].join(', ')}`);
});

test('w3d help and a sound command are unchanged', async () => {
  const help = await knowledge(['help']);
  assert.equal(help.code, 0);
  assert.ok(help.out.includes('knowledge'), 'help still prints the usage text');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3d-ok-'));
  const queue = path.join(root, 'queue.json');
  fs.writeFileSync(queue, JSON.stringify({ tasks: [{ id: '12', title: 'Alpha' }], completed: [] }));
  const ok = await knowledge(['import', '--queue', queue, '--data', path.join(root, 'data')]);
  assert.equal(ok.code, 0, `a sound import failed: ${ok.err}`);
  assert.ok(ok.out.includes('queue'), 'and still prints its report');
});
