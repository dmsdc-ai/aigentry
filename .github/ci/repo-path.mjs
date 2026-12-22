// Place at .github/ci/repo-path.mjs. The one place every tool of this revision turns a
// command-line argument into a path it is willing to read.
//
// THE RULE. These tools read the repository they are run in and nothing else. An argument
// is resolved against the working directory's REAL path (symlinks followed on both sides,
// so a link inside the tree cannot point out of it), and anything that lands outside that
// directory is refused — with its own exit code and a sentence saying which argument and
// where it went. The workflows pass repository-relative paths, so nothing they do changes.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

// Distinct from 2 (the caller got the usage wrong) and from 1 (the tool ran and found
// something wrong with the repository): 3 means the tool refused to look.
export const EXIT_OUTSIDE_REPO = 3;

function realRoot(root) {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function inside(root, p) {
  return p === root || p.startsWith(root + path.sep);
}

/**
 * @param {string} arg       the path as the caller wrote it, kept for the message
 * @param {string} root      the repository root (default: GITHUB_WORKSPACE, else the cwd)
 * @param {{kind?: 'file'|'directory', alsoAllow?: string, cwd?: string}} [opts]
 * @returns {{ok: true, path: string} | {ok: false, reason: string}}
 */
export function repoRoot() {
  // On a hosted runner the checkout is GITHUB_WORKSPACE, and a step may run from a
  // subdirectory of it (ci.yml runs the rust report from runtime/), so the working
  // directory is the wrong root there.
  return process.env.GITHUB_WORKSPACE || process.cwd();
}

export function resolveInRepo(arg, root = repoRoot(), opts = {}) {
  const kind = opts.kind || 'file';
  if (typeof arg !== 'string' || arg === '') {
    return { ok: false, reason: 'no path was given' };
  }
  const base = realRoot(root);
  // One extra directory may be named for data the RUNNER wrote (the job conclusions the
  // gate reads from RUNNER_TEMP). It is named by the caller, per argument, never implied.
  const extra = opts.alsoAllow ? realRoot(opts.alsoAllow) : null;
  const permitted = (p) => inside(base, p) || (extra !== null && inside(extra, p));
  // WHERE A RELATIVE ARGUMENT STARTS FROM. A command-line path is relative to the working
  // directory — ci.yml runs the rust report from runtime/ and names `cargo-test.log` there.
  // So: resolve against the working directory when the root is the one this process would
  // pick for itself, and against the root when a caller named a different one (a fixture).
  // The root is the BOUNDARY in both cases; only the starting point differs.
  const basis = opts.cwd
    ? path.resolve(opts.cwd)
    : (base === realRoot(repoRoot()) ? process.cwd() : base);
  const joined = path.resolve(basis, arg);

  // Refuse before touching it if the lexical path already leaves the root: a path that
  // does not exist must not be reported as merely missing when it also points outside.
  if (!permitted(joined)) {
    return { ok: false, reason: `${arg} resolves to ${joined}, which is outside the repository (${base}): refusing to read it` };
  }

  let real;
  try {
    real = realpathSync(joined);
  } catch {
    return { ok: false, reason: `${arg} does not exist under the repository (${base})` };
  }
  if (!permitted(real)) {
    return { ok: false, reason: `${arg} resolves to ${real}, which is outside the repository (${base}): refusing to read it` };
  }

  const st = statSync(real);
  if (kind === 'file' && !st.isFile()) {
    return { ok: false, reason: `${arg} is not a regular file` };
  }
  if (kind === 'directory' && !st.isDirectory()) {
    return { ok: false, reason: `${arg} is not a directory` };
  }
  return { ok: true, path: real };
}

/** resolveInRepo, then read — only ever the resolved path. */
export function readInRepo(arg, root = repoRoot(), encoding = 'utf8') {
  const r = resolveInRepo(arg, root);
  if (!r.ok) {
    const e = new Error(r.reason);
    e.code = 'EOUTSIDEREPO';
    e.exitCode = EXIT_OUTSIDE_REPO;
    throw e;
  }
  return readFileSync(r.path, encoding);
}

/** The shape every CLI in this revision uses: refuse with 3 and one sentence. */
export function refuse(reason, write = process.stderr) {
  write.write(reason.endsWith('\n') ? reason : reason + '\n');
  return EXIT_OUTSIDE_REPO;
}
