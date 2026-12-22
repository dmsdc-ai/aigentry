#!/usr/bin/env node
// Place at .github/ci/no-private-names.mjs. A committed file states the RULE and the ROLE in
// plain words — "the tester", "the entry owner", "the workflow owner". It never carries:
//
//   * a session id of the working run,
//   * the name of a review or rehearsal report, or a finding, group or item number from one,
//   * a unit number or a tracker item,
//   * a path outside the repository (a run-tree directory, or an absolute home path).
//
// Why it is a gate and not a convention: every one of those names is private to the run that
// produced it. Published in a repository they mean nothing to a reader, they cannot be
// checked, and they date the file to a process nobody outside can see. The rule the comment
// is trying to state survives without them; the label does not.
//
// The patterns below are ASSEMBLED FROM FRAGMENTS on purpose. Written out whole, this file
// would be the very thing it refuses, and the gate would have to exempt itself — an exemption
// is exactly the hole such a rule dies of.
//
// Usage: node .github/ci/no-private-names.mjs <file>...   (exit 1 if any file carries one)
import { readFileSync } from 'node:fs';
import { EXIT_OUTSIDE_REPO, repoRoot, resolveInRepo } from './repo-path.mjs';

const a = (...parts) => parts.join('');

export const SHAPES = [
  // A session id: a role tag and an attempt number.
  { what: 'a session id', re: new RegExp(a('r', '7', '5', '[a-z0-9]{2,}', '-', '\\d+'), 'g') },
  // A unit number used as an owner.
  { what: 'a unit number', re: new RegExp(a('\\b', 'U', '\\d', '\\d', '\\b'), 'g') },
  // Review and rehearsal report names, and the group or finding labels they carry.
  { what: 'a report name', re: new RegExp(a('\\b(', 'Wave', '|', 'Gates', '|', 'GhCi', '|', 'CiCd', '|', 'JoinLib', '|', 'EngineDist', ')\\d+'), 'gi') },
  { what: 'a QA report name', re: new RegExp(a('\\b', 'J', '\\d+', 'QA', '\\b'), 'g') },
  { what: 'a staged input name', re: new RegExp(a('\\b(', 'joinlib', '|', 'cand', '|', 'rehome', '|', 'pushplan', '|', 'engdist', ')\\d+'), 'g') },
  { what: 'a finding label', re: new RegExp(a('\\b(', 'finding', '|', 'item', ') \\d+\\b'), 'gi') },
  // A finding is cited by letter and number in the reports ("the third finding of the review
  // of revision 5"); a committed file says what the finding ASKED FOR instead.
  { what: 'a finding letter', re: new RegExp(a('\\b', '[A-G]', '\\d{1,2}', '\\b'), 'g') },
  { what: 'a group label', re: new RegExp(a('\\b', 'Group', ' \\d+\\b'), 'g') },
  // A tracker item.
  { what: 'a tracker item', re: new RegExp(a('#', '\\d{3,}'), 'g') },
  // A path outside the repository: the run tree beside it, or an absolute home path.
  { what: 'a path outside the repository', re: new RegExp(a('\\.\\.', '/', 'in', '/'), 'g') },
  { what: 'an absolute home path', re: new RegExp(a('/', 'Users', '/'), 'g') },
];

/** Every private name in one file's text, with its line number. */
export function findPrivateNames(text, file = '') {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    for (const { what, re } of SHAPES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) hits.push({ file, line: i + 1, what, token: m[0] });
    }
  });
  return hits;
}

/**
 * The committed list of the files this workflow revision OWNS, one repository-relative path
 * per line, `#` comments and blanks ignored. Measured on the first hosted run: walking the
 * checkout instead reported 7454 names, 2307 of them inside .git/objects and the rest in
 * trees other owners are responsible for. Their names are their gate, not this one.
 */
export function readOwnedFiles(text) {
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

// Two refusals this gate makes before it reads anything, both from the same hosted run:
// git's own storage is not a committed file, and binary data is not text — any two bytes
// of a pack file can look like a label.
const GIT_DIR = /(^|[/\\])\.git([/\\]|$)/;
const isText = (buf) => !buf.includes(0);

export function main(argv, root = repoRoot()) {
  if (!argv.length) return { code: 2, out: '', err: 'usage: no-private-names.mjs <file>...\n' };
  const hits = [];
  // REVISION 5g. Every argument is resolved against the repository root and refused if it
  // lands outside it; the scanner reads only the resolved path, never the argument.
  for (const file of argv) {
    if (GIT_DIR.test(file)) {
      return { code: EXIT_OUTSIDE_REPO, out: '', err: `no-private-names: ${file} is inside .git, which is git's own storage and not a committed file: refusing to read it\n` };
    }
    const r = resolveInRepo(file, root);
    if (!r.ok) return { code: EXIT_OUTSIDE_REPO, out: '', err: `no-private-names: ${r.reason}\n` };
    if (GIT_DIR.test(r.path)) {
      return { code: EXIT_OUTSIDE_REPO, out: '', err: `no-private-names: ${file} resolves inside .git: refusing to read it\n` };
    }
    const buf = readFileSync(r.path);
    if (!isText(buf)) {
      return { code: EXIT_OUTSIDE_REPO, out: '', err: `no-private-names: ${file} is not text (it holds a NUL byte): a shape found in binary data is not a name\n` };
    }
    hits.push(...findPrivateNames(buf.toString('utf8'), file));
  }
  const lines = hits.map((h) => `${h.file}:${h.line}: ${h.what} (${h.token})`);
  return {
    code: hits.length ? 1 : 0,
    out: hits.length
      ? `${lines.join('\n')}\n\n${hits.length} private name(s) in ${argv.length} file(s). ` +
        'Say the rule and the role instead: "the tester", "the entry owner", "the workflow owner".\n'
      : `no private names in ${argv.length} file(s)\n`,
    err: '',
  };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const r = main(process.argv.slice(2));
  if (r.out) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}
