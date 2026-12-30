// Shared harness for the journey map (Part B).
//
// Every case runs against the `out/j7qa` release binary through the highest
// surface that exists for its step: the node adapters and the CLI under
// `runtime/adapter` and `bin/`, and the engine's JSON ops where no adapter
// does. Dummy data only, in a temporary directory under `out/journeys1/.work`.
//
// Nothing here simulates a step. A step that needs a real Telepty daemon, a
// real provider or a second machine is recorded as not reachable offline and
// is never asserted as passed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// As repository content this directory is `<repo>/runtime/journeys`, so the
// tree under measure is two levels up and needs no variable, no argument and
// nothing outside the repository. `AIGENTRY_JOURNEY_TREE` stays as an absolute
// override so a sealed tree can be measured from a checkout.
export const TREE = process.env.AIGENTRY_JOURNEY_TREE
  ? path.resolve(process.env.AIGENTRY_JOURNEY_TREE)
  : path.resolve(HERE, '..', '..');
export const RUNTIME = path.join(TREE, 'runtime');
// The engine's fixed, package-local path: no flag, variable or PATH lookup
// redirects it, which is the product's own rule.
export const ENGINE = path.join(RUNTIME, 'target', 'release', 'aigentry-runtime');
export const WORK = path.join(process.env.TMPDIR ?? '/tmp', `aigentry-journeys-${process.pid}`);

fs.mkdirSync(WORK, { recursive: true, mode: 0o700 });

let seq = 0;
/** A fresh empty directory for one case. */
export function tmp(label) {
  seq += 1;
  const dir = path.join(WORK, `${label}-${process.pid}-${seq}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * One engine op, through the JSON Lines transport. Used only where no adapter
 * covers the step; the adapters are preferred and used where they exist.
 */
export function op(name, payload, id = 'journey') {
  const line = `${JSON.stringify({ version: 1, id, op: name, payload })}\n`;
  const out = execFileSync(ENGINE, [], { input: line, encoding: 'utf8' });
  const frame = JSON.parse(out.trim().split('\n').pop());
  if (frame.error !== undefined) return { error: frame.error };
  return { result: frame.result };
}

/** A product CLI verb. Never throws; reports the run. */
export function cli(args, cwd = TREE) {
  try {
    return {
      code: 0,
      stdout: execFileSync(process.execPath, [path.join(TREE, 'bin', 'aigentry.js'), ...args], {
        encoding: 'utf8',
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      stderr: '',
    };
  } catch (error) {
    return { code: error.status ?? -1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/**
 * The run of a verb the CLI has. An unknown command is a missing surface, not
 * an answer: without this, a case that checks what a verb did *not* do passes
 * because the verb does not exist.
 */
export function answered(run) {
  assert.doesNotMatch(run.stderr, /Unknown command:/, 'the CLI has no such verb');
  return run;
}

/** Import an adapter or product module from the tree. */
export const load = (rel) => import(pathToFileURL(path.join(TREE, rel)).href);

/** The artifact descriptor every engine-backed adapter requires. */
export async function artifact() {
  const { digestFile } = await load('runtime/adapter/runtime.mjs');
  return Object.freeze({
    path: ENGINE,
    platform: process.platform,
    arch: process.arch,
    sha256: await digestFile(ENGINE),
  });
}

/**
 * A synthetic store with `count` committed changes, all for **one** record, so
 * a caller can carry the base chain forward (`base: count`) without colliding.
 */
export async function store(dir, count = 1) {
  const { openStore } = await load('modules/tasks/store.mjs');
  const handle = openStore(dir, { openMode: 'create' });
  for (let i = 1; i <= count; i += 1) {
    handle.apply({
      id: 'dummy-record',
      kind: 'task',
      source: 'current',
      changeId: `change-dummy-seed-${i}`,
      base: i - 1,
      body: { title: `dummy ${i}` },
    });
  }
  return handle;
}

/** Everything a directory holds, or null when it is not there at all. */
export function listing(dir) {
  if (!fs.existsSync(dir)) return null;
  return fs.readdirSync(dir).sort();
}
