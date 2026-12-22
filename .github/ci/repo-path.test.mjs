// Cases for .github/ci/repo-path.mjs — the one place every tool of this revision
// turns a command-line argument into a path it is willing to read.
//
// WHY. A tool that reads whatever path it is handed will read anything the caller
// can name, including a path that leaves the checkout. These tools only ever need
// the repository they run in, so the rule is: resolve the argument against the
// working directory's real path, and refuse anything that lands outside it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EXIT_OUTSIDE_REPO, resolveInRepo, readInRepo } from './repo-path.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-path-'));
fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
fs.writeFileSync(path.join(root, 'sub', 'inside.txt'), 'inside\n');
fs.writeFileSync(path.join(path.dirname(root), 'outside.txt'), 'outside\n');

describe('repo-path: an argument is a path inside this checkout, or it is refused', () => {
  it('reads a path inside the root, and answers with the resolved path', () => {
    const r = resolveInRepo('sub/inside.txt', root);
    assert.equal(r.ok, true);
    assert.equal(r.path, fs.realpathSync(path.join(root, 'sub', 'inside.txt')));
    assert.equal(readInRepo('sub/inside.txt', root), 'inside\n');
  });

  it('refuses a relative path that climbs out of the root', () => {
    const r = resolveInRepo('../outside.txt', root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /outside the repository/);
    assert.match(r.reason, /\.\.\/outside\.txt/);
  });

  it('refuses an absolute path outside the root', () => {
    const r = resolveInRepo(path.join(path.dirname(root), 'outside.txt'), root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /outside the repository/);
  });

  it('refuses something that is not a regular file', () => {
    const r = resolveInRepo('sub', root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /not a regular file/);
  });

  it('refuses a path that does not exist, naming it', () => {
    const r = resolveInRepo('sub/missing.txt', root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /sub\/missing\.txt/);
  });

  it('gives a refusal its own exit code, distinct from usage and from a finding', () => {
    assert.equal(EXIT_OUTSIDE_REPO, 3);
  });

  it('readInRepo throws the refusal rather than reading anything', () => {
    assert.throws(() => readInRepo('../outside.txt', root), /outside the repository/);
  });

  // A directory argument is legitimate for the tools that walk one, so it has its
  // own answer: same rule, different kind.
  it('resolves a directory inside the root when a directory is what was asked for', () => {
    const r = resolveInRepo('sub', root, { kind: 'directory' });
    assert.equal(r.ok, true);
    assert.equal(r.path, fs.realpathSync(path.join(root, 'sub')));
  });

  it('refuses a directory outside the root', () => {
    const r = resolveInRepo(path.dirname(root), root, { kind: 'directory' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /outside the repository/);
  });

  it('refuses a file where a directory was asked for', () => {
    const r = resolveInRepo('sub/inside.txt', root, { kind: 'directory' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /not a directory/);
  });

  it('the root itself is inside the root', () => {
    assert.equal(resolveInRepo('.', root, { kind: 'directory' }).ok, true);
  });
});

// REVISION 5g, measured against the workflows rather than assumed. Two call sites do not
// fit "an argument is a repository-relative path", and both are real:
//   * ci.yml runs the rust report from `runtime/`, naming the table as ../.github/ci/...,
//     so the root is the CHECKOUT, not the working directory. GitHub names it in
//     GITHUB_WORKSPACE.
//   * the gate reads the job conclusions from a file the workflow itself writes into
//     RUNNER_TEMP — runner-owned data, never repository content.
// So: the default root is GITHUB_WORKSPACE when set, and one extra directory may be named
// explicitly per argument. Everything else is still refused.
describe('repo-path: the root the workflows actually use', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  fs.mkdirSync(path.join(ws, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.github', 'ci'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.github', 'ci', 'table.tsv'), 'x\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runnertmp-'));
  fs.writeFileSync(path.join(tmp, 'jobs.json'), '{}');

  it('takes GITHUB_WORKSPACE as the root, so a path above the working directory is fine', () => {
    const before = process.env.GITHUB_WORKSPACE;
    process.env.GITHUB_WORKSPACE = ws;
    try {
      const r = resolveInRepo(path.join('..', '.github', 'ci', 'table.tsv'), undefined, { cwd: path.join(ws, 'runtime') });
      assert.equal(r.ok, true);
    } finally {
      if (before === undefined) delete process.env.GITHUB_WORKSPACE; else process.env.GITHUB_WORKSPACE = before;
    }
  });

  it('accepts a named extra directory for runner-written data', () => {
    const r = resolveInRepo(path.join(tmp, 'jobs.json'), ws, { alsoAllow: tmp });
    assert.equal(r.ok, true);
  });

  it('still refuses a path in neither the root nor the named directory', () => {
    const r = resolveInRepo(path.join(path.dirname(ws), 'nowhere.json'), ws, { alsoAllow: tmp });
    assert.equal(r.ok, false);
    assert.match(r.reason, /outside the repository/);
  });

  it('an empty alsoAllow grants nothing', () => {
    const r = resolveInRepo(path.join(tmp, 'jobs.json'), ws, { alsoAllow: '' });
    assert.equal(r.ok, false);
  });
});
