// The compat runner's file list.
//
// The runner globbed one directory deep, so every suite in a subdirectory
// was skipped in silence. Reaching down is the easy half. The hard half is
// that reaching down must not sweep up a fixture's own tests or a harness,
// and must not run a suite whose fixture is not staged — such a suite is
// BLOCKED, with the reason that was stated when it was found, and BLOCKED
// is never counted as a pass.
//
// Top level: every `*.test.mjs`, declared or not. A declared one that is gone
// from the directory is reported as missing, at any depth.
// One level down: only what `suites.tsv` declares, so a file that appears
// there later is reported rather than quietly executed.
//
//   path<TAB>kind<TAB>requires<TAB>note
//   kind      suite | harness
//   requires  ENV_VAR:relative/path that must exist, or `-`
//   note      why it is excluded, or the stated reason it cannot run
//
// How many cases a suite holds is not said here: evidence.mjs keeps that number apart.
//
// Reads only. Spawns nothing.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SUITE = /\.test\.mjs$/;
// A fixture is captured source: its own tests belong to the package it came
// from and are not this suite's to run.
const NEVER = new Set(['fixtures', 'node_modules', 'logs']);

export function readTable(root) {
  const at = path.join(root, 'suites.tsv');
  const rows = new Map();
  if (!fs.existsSync(at)) return rows;
  for (const line of fs.readFileSync(at, 'utf8').split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [where, kind, requires, note] = line.split('\t');
    rows.set(where.trim(), {
      kind: (kind ?? 'suite').trim(),
      requires: (requires ?? '-').trim(),
      note: (note ?? '').trim(),
    });
  }
  return rows;
}

/** Why this suite cannot run, or null if it can. */
function unmet(requires, note, env) {
  if (!requires || requires === '-') return null;
  const [variable, ...rest] = requires.split(':');
  const where = env[variable];
  const reason = note || 'no reason stated';
  if (!where) return `${variable} is not set — ${reason}`;
  const needed = path.join(where, rest.join(':'));
  if (!fs.existsSync(needed)) return `${variable} is set but ${needed} does not exist — ${reason}`;
  return null;
}

const RELATIVE = [
  /(?:^|\s)(?:import|export)\s[^;'"]*?from\s*['"](\.[^'"]*)['"]/gs,
  /(?:^|[^.\w])import\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g,
  /(?:^|[^.\w])require\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g,
];
const EXTS = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs'];

/**
 * A suite can pass here by reaching a module the branch does not ship. That
 * pass is evidence about this tree, not about the branch, so it is labelled.
 */
function offBranchReason(file, root, branchRoot) {
  const text = fs.readFileSync(file, 'utf8');
  const missing = [];
  // A compat suite reaches sideways (`../../adapter/…`), so paths are read
  // against the tree the compat directory sits in, and `branchRoot` is the
  // same directory on the branch.
  const tree = path.dirname(root);
  for (const pattern of RELATIVE) {
    pattern.lastIndex = 0;
    for (let m; (m = pattern.exec(text));) {
      const target = path.resolve(path.dirname(file), m[1]);
      const rel = path.relative(tree, target);
      if (rel.startsWith('..')) continue; // above the tree: not the branch's to ship
      if (!EXTS.some((e) => fs.existsSync(path.join(branchRoot, rel) + e))) missing.push(rel);
    }
  }
  return missing.length ? `reaches ${[...new Set(missing)].join(', ')}, which the branch does not ship` : null;
}

/** Every suite file under `root/sub`, at any depth, as a path relative to `root`. */
function below(root, sub, out = []) {
  for (const e of fs.readdirSync(path.join(root, sub), { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = `${sub}/${e.name}`;
    if (e.isDirectory()) {
      if (!NEVER.has(e.name)) below(root, rel, out);
    } else if (SUITE.test(e.name)) out.push(rel);
  }
  return out;
}

export function collect({ root, env = process.env, branchRoot = null }) {
  const table = readTable(root);
  const run = [];
  const blocked = [];
  const excluded = [];
  const undeclared = [];

  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isFile() && SUITE.test(entry.name)) {
      const row = table.get(entry.name);
      const why = row ? unmet(row.requires, row.note, env) : null;
      if (row && row.kind !== 'suite') excluded.push({ path: entry.name, why: row.note });
      else if (why) blocked.push({ path: entry.name, why });
      else run.push(path.join(root, entry.name));
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (NEVER.has(entry.name)) {
      excluded.push({ path: entry.name, why: 'a fixture or generated tree, not a suite directory' });
      continue;
    }
    // Any depth, not one level: a suite at http/deep/x.test.mjs used to be
    // neither run, blocked, excluded nor undeclared — counted nowhere, exit 0.
    for (const rel of below(root, entry.name)) {
      const row = table.get(rel);
      if (!row) { undeclared.push(rel); continue; }
      if (row.kind !== 'suite') { excluded.push({ path: rel, why: row.note }); continue; }
      const why = unmet(row.requires, row.note, env);
      if (why) blocked.push({ path: rel, why });
      else run.push(path.join(root, rel));
    }
  }
  const missing = [...table.keys()].filter((rel) => !fs.existsSync(path.join(root, rel)));
  const offBranch = [];
  if (branchRoot) {
    for (const file of run) {
      const why = offBranchReason(file, root, branchRoot);
      if (why) offBranch.push({ path: path.relative(root, file), why });
    }
  }
  return { run, blocked, excluded, undeclared, missing, offBranch };
}

/**
 * `--list` gives the shell the files to hand to `node --test`; `--print`
 * gives a reader the whole picture without opening the shell script.
 * Exit 4 when a subdirectory holds a suite nobody declared, or the table names
 * one that is gone: silence is the failure mode this unit exists to remove.
 */
function cli(argv) {
  const [root, ...flags] = argv;
  if (!root || !fs.existsSync(root)) {
    process.stderr.write('usage: node suites.mjs <compat-dir> [--list|--print] [--branch <root>]\n');
    return 2;
  }
  const at = flags.indexOf('--branch');
  const branchRoot = at === -1 ? null : path.resolve(flags[at + 1] ?? '.');
  const got = collect({ root: path.resolve(root), branchRoot });
  if (flags.includes('--list')) {
    for (const file of got.run) process.stdout.write(`${file}\n`);
  }
  if (flags.includes('--print')) {
    for (const file of got.run) process.stdout.write(`runs  ${path.relative(root, file)}\n`);
    for (const e of got.blocked) process.stdout.write(`BLOCKED  ${e.path}  ${e.why}\n`);
    for (const e of got.offBranch) process.stdout.write(`off-branch  ${e.path}  ${e.why}\n`);
    for (const e of got.excluded) process.stdout.write(`excluded  ${e.path}  ${e.why}\n`);
    for (const e of got.undeclared) {
      process.stdout.write(`undeclared  ${e}  not in suites.tsv: declare it as suite or harness\n`);
    }
    for (const e of got.missing) process.stdout.write(`missing  ${e}  in suites.tsv, not in the tree\n`);
    process.stdout.write(`\n${got.run.length} to run, ${got.blocked.length} BLOCKED `
      + `(never counted as a pass), ${got.offBranch.length} off-branch, `
      + `${got.excluded.length} excluded, ${got.undeclared.length} undeclared, `
      + `${got.missing.length} missing\n`);
  }
  return got.undeclared.length || got.missing.length ? 4 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(cli(process.argv.slice(2)));
}
