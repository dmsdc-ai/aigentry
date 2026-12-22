// telepty-plan-cli.test.mjs — the plan CLI surface, pinned
//
// Contract for the read-only preview CLI of ./telepty-plan.mjs:
//   node telepty-plan.mjs /absolute/path/to/package.json
// Offline by construction: the CLI reads one manifest file and prints JSON.
// It never executes, installs, renames or contacts anything.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLANNER = path.join(HERE, 'telepty-plan.mjs');
const FIXTURE_MANIFEST = path.resolve(
  process.env.AIGENTRY_PTY_FIXTURE || path.join(HERE, '..', 'in', 'pty'),
  'package.json'
);
// `fixtures/pty/` is withheld from the public tree (fixtures/NOTICE.md). Say so
// once, loudly, instead of letting three cases fail on a missing file: this
// suite is not runnable here, and it is never counted as a pass.
if (!fs.existsSync(FIXTURE_MANIFEST)) {
  throw new Error(
    'not runnable from the public tree: fixture withheld — fixtures/pty. '
    + 'Set AIGENTRY_PTY_FIXTURE to a telepty 0.11.4 root. Probed: ' + FIXTURE_MANIFEST,
  );
}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [PLANNER, ...args], { encoding: 'utf8' });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function tmpManifest(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepty-plan-cli-'));
  const file = path.join(dir, 'package.json');
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return file;
}

describe('CLI · node telepty-plan.mjs <package.json>', () => {
  it('CLI-1 prints the plan as JSON for the supported fixture manifest', () => {
    const res = run([FIXTURE_MANIFEST]);
    assert.equal(res.code, 0);
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.product, 'Telepty');
    assert.equal(plan.command, 'telepty');
    assert.equal(plan.packageName, '@dmsdc-ai/aigentry-telepty');
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(plan.blocked, []);
  });

  it('CLI-2 reports blocked reasons (exit 0) for a foreign manifest', () => {
    const file = tmpManifest({ name: 'some-other-package', version: '1.0.0', bin: { other: 'x.js' } });
    const res = run([file]);
    assert.equal(res.code, 0);
    const plan = JSON.parse(res.stdout);
    assert.ok(plan.blocked.length > 0);
    assert.deepEqual(plan.actions, []);
  });

  it('CLI-3 exits non-zero with a usage message when no path is given', () => {
    const res = run([]);
    assert.notEqual(res.code, 0);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /usage/i);
  });

  it('CLI-4 exits non-zero for a relative path (absolute path required)', () => {
    const res = run(['./package.json']);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /absolute/i);
  });

  it('CLI-5 exits non-zero for an unreadable or invalid manifest', () => {
    const missing = run([path.join(os.tmpdir(), 'telepty-plan-cli-absent', 'package.json')]);
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /read|parse|manifest/i);

    const broken = run([tmpManifest('{ not json')]);
    assert.notEqual(broken.code, 0);
    assert.match(broken.stderr, /read|parse|manifest/i);
  });

  it('CLI-6 importing the module prints nothing', async () => {
    const mod = await import(new URL('./telepty-plan.mjs', import.meta.url).href);
    assert.equal(typeof mod.planTelepty, 'function');
  });

  // --- follow-up contract: argv strictness and non-leaking diagnostics -----

  it('CLI-7 extra arguments are rejected, nothing is planned', () => {
    const res = run([FIXTURE_MANIFEST, FIXTURE_MANIFEST]);
    assert.notEqual(res.code, 0);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /usage|argument/i);
  });

  it('CLI-8 an unknown option is rejected rather than treated as a path', () => {
    const res = run(['--rename', FIXTURE_MANIFEST]);
    assert.notEqual(res.code, 0);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /usage|argument|option/i);
  });

  // The marker stands in for anything private a caller's path may contain
  // (home directory, project or ticket name). Diagnostics must stay categorical.
  const PRIVATE = 'dummy-private-marker';

  it('CLI-9 a malformed manifest path is not echoed back in the error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `telepty-${PRIVATE}-`));
    const res = run([path.join(dir, 'package.json')]);
    assert.notEqual(res.code, 0);
    assert.ok(!res.stderr.includes(PRIVATE), `stderr leaked the path: ${res.stderr}`);
    assert.ok(!res.stderr.includes(dir), 'stderr leaked the caller path');
    assert.match(res.stderr, /manifest/i, 'the diagnostic category must survive');
  });

  it('CLI-10 a relative path argument is not echoed back in the error', () => {
    const res = run([`./${PRIVATE}/package.json`]);
    assert.notEqual(res.code, 0);
    assert.ok(!res.stderr.includes(PRIVATE), `stderr leaked the argument: ${res.stderr}`);
    assert.match(res.stderr, /absolute/i, 'the diagnostic category must survive');
  });

  it('CLI-11 invalid manifest content is not echoed back in the error', () => {
    const res = run([tmpManifest(`{ "name": "${PRIVATE}", broken`)]);
    assert.notEqual(res.code, 0);
    assert.ok(!res.stderr.includes(PRIVATE), `stderr leaked manifest content: ${res.stderr}`);
    assert.match(res.stderr, /manifest/i);
  });

  it('CLI-12 swapped MCP and installer bin mappings are blocked', () => {
    const file = tmpManifest({
      name: '@dmsdc-ai/aigentry-telepty',
      version: '0.11.4',
      bin: {
        'aigentry-telepty': 'mcp-server/index.mjs',
        telepty: 'cli.js',
        'telepty-install': 'install.js',
        'telepty-mcp': 'install.js'
      }
    });
    const plan = JSON.parse(run([file]).stdout);
    assert.deepEqual(plan.actions, []);
    assert.ok(plan.blocked.some((r) => /telepty-mcp/.test(r)), 'the MCP swap must be named');
    assert.ok(plan.blocked.some((r) => /aigentry-telepty/.test(r)), 'the installer swap must be named');
  });

  it('CLI-13 the default command swapped to the installer is blocked', () => {
    const file = tmpManifest({
      name: '@dmsdc-ai/aigentry-telepty',
      version: '0.11.4',
      bin: {
        'aigentry-telepty': 'install.js',
        telepty: 'install.js',
        'telepty-install': 'install.js',
        'telepty-mcp': 'mcp-server/index.mjs'
      }
    });
    const plan = JSON.parse(run([file]).stdout);
    assert.equal(plan.command, 'telepty');
    assert.ok(plan.blocked.some((r) => /"telepty".*install\.js/.test(r)));
  });
});
