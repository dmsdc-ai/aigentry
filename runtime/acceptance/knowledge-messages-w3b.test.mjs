/**
 * w3b — what the knowledge command tells its user when it refuses.
 *
 * Wave20: the CLI printed `error.message` unfiltered (`cli.mjs:339`) and two
 * of the messages that reach it carry more than a code — the engine's own
 * refusal text (`records.mjs:277`, `refuse('engine_refused', settlement.error)`)
 * and an absolute engine path (`runtime.mjs:93`, `artifact ... "<abs path>"`).
 *
 * The rule measured here: the user sees a fixed code and a fixed sentence,
 * nothing else. There is no debug channel in this product, so the detail goes
 * nowhere rather than into a new one.
 *
 * Measured through the product entry — the real `modules/knowledge/cli.mjs`,
 * run as its own process over a throwaway copy of the product with an engine
 * planted at the fixed path, because that path cannot be overridden.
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

// lay1 section 3: the roots this fixture copies come from one source — the
// installer's own `REQUIRED_PACKAGE_ROOTS` — instead of a literal list restated
// in every suite. Under the re-homed entry (`bin/aigentry.js` + `lib/*.js`) a
// copy without `lib/` cannot load at all, and a list restated here is a list
// that has to be remembered. Only roots present in ROOT are copied.
const { REQUIRED_PACKAGE_ROOTS } =
  await import(path.join(ROOT, 'modules', 'installer', 'artifacts.mjs'));
const SHIPPED_PARTS = [
  ...REQUIRED_PACKAGE_ROOTS.filter((part) => fs.existsSync(path.join(ROOT, part))),
  'package.json',
];
const ENGINE = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(ENGINE, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');

const ENGINE_REL = ['runtime', 'target', 'release',
  process.platform === 'win32' ? 'aigentry-runtime.exe' : 'aigentry-runtime'];

/** Ways an engine can be at the fixed path and still not be usable. */
const PLACE = Object.freeze({
  // Present, but the bytes may not be executed: `runtime.mjs` refuses it and
  // its message quotes the absolute path.
  nonexec: (at) => { fs.writeFileSync(at, '#!/bin/sh\nexit 0\n'); fs.chmodSync(at, 0o644); },
  // Present and runnable, and what it answers is not a result.
  malformed: (at) => {
    fs.writeFileSync(at, '#!/bin/sh\nprintf "not a result\\n"\n');
    fs.chmodSync(at, 0o755);
  },
  // Present, runnable, answers the presence probe like a real engine, and then
  // refuses the write in its own words. This is the only way to reach
  // `records.mjs` `settle()`, where the engine's text becomes the message.
  refusing: (at) => {
    const fake = path.join(path.dirname(at), 'fake-engine.mjs');
    fs.writeFileSync(fake, [
      "import readline from 'node:readline';",
      'const rl = readline.createInterface({ input: process.stdin });',
      'for await (const line of rl) {',
      '  let frame = null;',
      '  try { frame = JSON.parse(line); } catch { continue; }',
      "  const reply = frame.op === 'echo'",
      "    ? { version: 1, id: frame.id, result: frame.payload ?? {} }",
      '    : { version: 1, id: frame.id,',
      "      error: 'the secret plan at /etc/aigentry/plan was rejected' };",
      "  process.stdout.write(JSON.stringify(reply) + '\\n');",
      '}',
    ].join('\n'));
    fs.writeFileSync(at, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`);
    fs.chmodSync(at, 0o755);
  },
});

/** A throwaway copy of this product with that engine at the fixed path. */
function product(label, engine) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `w3b-${label}-`));
  const home = path.join(root, 'package');
  fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
  for (const part of SHIPPED_PARTS) {
    fs.cpSync(path.join(ROOT, part), path.join(home, part), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, 'runtime', 'adapter'), path.join(home, 'runtime', 'adapter'),
    { recursive: true });
  const at = path.join(home, ...ENGINE_REL);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  PLACE[engine](at);
  return { root, home };
}

const QUEUE = JSON.stringify({ tasks: [{ id: '12', title: 'Alpha' }], completed: [] });

/** Run `knowledge import` in a copy and return exactly what the user saw. */
async function knowledgeImport(engine) {
  const { root, home } = product(engine, engine);
  const queue = path.join(root, 'queue.json');
  const data = path.join(root, 'data');
  fs.writeFileSync(queue, QUEUE);
  const entry = path.join(home, 'modules', 'knowledge', 'cli.mjs');
  try {
    const { stdout, stderr } = await run(process.execPath,
      [entry, 'import', '--queue', queue, '--data', data]);
    return { code: 0, out: stdout, err: stderr, home };
  } catch (error) {
    return { code: error.code, out: error.stdout ?? '', err: error.stderr ?? '', home };
  }
}

/** One line, `knowledge: <code>: <sentence>`, and nothing else. */
const SHAPE = /^knowledge: [a-z][a-z0-9_]{0,63}: [A-Za-z0-9 ,.'’-]+\n$/;

for (const engine of ['nonexec', 'malformed', 'refusing']) {
  test(`w3b a ${engine} engine is reported as a code and a sentence, nothing more`,
    async () => {
      const seen = await knowledgeImport(engine);
      assert.equal(seen.code, 1, 'the command must still fail closed');
      assert.match(seen.err, SHAPE, `the user was shown: ${JSON.stringify(seen.err)}`);
      assert.equal(seen.out, '', 'and nothing was printed as if it had succeeded');
    });
}

test('w3b no absolute path and no filesystem detail reaches the user', async () => {
  const seen = await knowledgeImport('nonexec');
  assert.ok(!seen.err.includes('/'), `a path reached the user: ${JSON.stringify(seen.err)}`);
  assert.ok(!seen.err.includes(seen.home), 'the engine path reached the user');
  assert.ok(!/sha256|artifact|executable file|ENOENT|EACCES/.test(seen.err),
    `a filesystem detail reached the user: ${JSON.stringify(seen.err)}`);
});

test('w3b the engine\'s own refusal text does not reach the user', async () => {
  const seen = await knowledgeImport('refusing');
  assert.ok(!seen.err.includes('secret plan'),
    `the engine's words reached the user: ${JSON.stringify(seen.err)}`);
  assert.ok(!seen.err.includes('/etc/aigentry/plan'), 'and so did a path it chose');
});

test('w3b and there is no debug channel that would carry the detail instead',
  async () => {
    // The rule allows a debug channel only if the product already has one. It
    // does not, so this records that no new one was invented: the same fixed
    // sentence is printed however the environment is set.
    const plain = await knowledgeImport('nonexec');
    const { root, home } = product('debug', 'nonexec');
    const queue = path.join(root, 'queue.json');
    fs.writeFileSync(queue, QUEUE);
    const entry = path.join(home, 'modules', 'knowledge', 'cli.mjs');
    let err = '';
    try {
      await run(process.execPath, [entry, 'import', '--queue', queue,
        '--data', path.join(root, 'data')],
      { env: { ...process.env, DEBUG: '*', AIGENTRY_DEBUG: '1', NODE_DEBUG: 'aigentry' } });
    } catch (error) {
      err = error.stderr ?? '';
    }
    assert.equal(err, plain.err, 'an environment variable changed what the user is told');
  });
