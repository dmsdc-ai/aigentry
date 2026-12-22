#!/usr/bin/env node
// Does this content set close over itself?
//
//   node qa/closure-check.mjs <set-root> [--branch <root>]
//       [--branch-list <tsv>] [--allow <tsv>] [--ignore-file <path>]
//
// `--branch` is a working checkout; `--branch-list` is the list of paths the
// branch actually carries. A checkout keeps files a push does not, so an edge
// into one of those reads as resolved when it dangles. Prefer the list.
//
// Every relative specifier of every JavaScript file in the set must resolve
// **inside the set**, or on the branch the set is pushed onto, or be declared
// in the allow table with a reason. Anything else is an import that resolves to
// nothing once the set is a commit, and this exits non-zero and names it.
//
// It also refuses a symlink whose target is absolute or leaves the set: such a
// link resolves only on the machine that made it, and it publishes that
// machine's paths. A content check that reads file bodies cannot see it.
//
// The allow table (`qa/closure-allow.tsv`, columns: path, why) is the set's own
// statement that an import is meant to resolve to nothing — an optional module
// the product guards for, a deliberate fixture subset, a withheld tree. A row
// that is no longer needed is reported too: the table may not rot.
//
// Reads only. Writes nothing, spawns nothing, needs no network.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const CODE = /\.(?:[cm]?js)$/;
const EXTS = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs'];
// Static import/export, dynamic import, require, and `new URL(rel, import.meta.url)`.
const SPECIFIERS = [
  // The clause between the keyword and `from` never contains a quote, so
  // refusing one here stops the keyword reaching into a following string.
  /(?:^|\s)(?:import|export)\s[^;'"]*?from\s*['"](\.[^'"]*)['"]/gs,
  /(?:^|[^.\w])import\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g,
  /(?:^|[^.\w])require\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g,
  /new\s+URL\s*\(\s*['"](\.[^'"]*)['"]\s*,\s*import\.meta\.url\s*\)/g,
];

function usage(message) {
  process.stderr.write(`closure-check: ${message}\n`
    + 'usage: node qa/closure-check.mjs <set-root> [--branch <root>]\n'
    + '         [--branch-list <tsv of the paths the branch carries>] [--allow <tsv>]\n'
    + '         [--ignore-file <the repository ignore file the push obeys>]\n');
  process.exit(2);
}

function walk(root, seen = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : 1))) {
    const at = path.join(root, entry.name);
    if (entry.isSymbolicLink()) seen.push({ at, link: true });
    else if (entry.isDirectory()) walk(at, seen);
    else if (entry.isFile()) seen.push({ at, link: false });
  }
  return seen;
}

/**
 * Blank every comment, and mark every position that sits inside a string or a
 * template literal. A usage example in a JSDoc header and a specifier quoted
 * inside a string are not imports; reading them as imports would make this
 * check cry wolf, and a check that cries wolf gets switched off.
 *
 * Newlines are kept so line numbers stay true.
 */
function scan(text) {
  const code = [...text];
  const inString = new Uint8Array(text.length);
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) if (code[i] !== '\n') code[i] = ' ';
  };
  for (let i = 0; i < text.length; i += 1) {
    const two = text.slice(i, i + 2);
    if (two === '//') {
      const end = text.indexOf('\n', i);
      blank(i, end === -1 ? text.length : end);
      i = end === -1 ? text.length : end;
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      blank(i, stop);
      i = stop - 1;
    } else if (text[i] === '"' || text[i] === "'" || text[i] === '`') {
      const quote = text[i];
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === '\\') { j += 1; continue; }
        if (text[j] === quote) break;
        if (quote !== '`' && text[j] === '\n') break; // unterminated: not a string
      }
      for (let k = i + 1; k < j; k += 1) inString[k] = 1;
      i = j;
    }
  }
  return { code: code.join(''), inString };
}

/** Every relative specifier in one file, with the line it sits on. */
function specifiers(text) {
  const { code, inString } = scan(text);
  const found = [];
  for (const pattern of SPECIFIERS) {
    pattern.lastIndex = 0;
    for (let m; (m = pattern.exec(code));) {
      // Where the keyword starts, not where the match does: the leading `\s`
      // of a static import can be the newline of the line before.
      const offset = m.index + Math.max(0, m[0].search(/[A-Za-z]/));
      if (inString[offset]) continue; // the whole form is quoted inside a string
      found.push({ spec: m[1], line: code.slice(0, offset).split('\n').length });
    }
  }
  return found;
}

const resolves = (base, spec) =>
  EXTS.some((ext) => fs.existsSync(path.resolve(path.dirname(base), spec) + ext));

function readAllow(file) {
  const rows = new Map();
  if (!file || !fs.existsSync(file)) return rows;
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [where, why] = line.split('\t');
    rows.set(where.trim(), (why ?? '').trim());
  }
  return rows;
}

/**
 * The branch as a list of the paths that are on it — a push manifest, not a
 * working checkout. A checkout keeps files the push does not carry, and an
 * edge into one of those looks resolved when it is not. A list that cannot be
 * read is refused: an empty branch would silently make every edge dangle.
 */
function readBranchList(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    usage(`branch list cannot be read: ${file}`);
  }
  const paths = new Set();
  for (const line of text.split('\n')) {
    const first = line.split('\t')[0].trim();
    if (!first || first === 'path') continue;
    paths.add(first.replace(/^\.\//, ''));
  }
  if (paths.size === 0) usage(`branch list names no path: ${file}`);
  return paths;
}

/**
 * A listed path the repository's ignore file matches is a path the push drops
 * unless someone adds it by hand. Found the hard way: the root ignore file
 * excludes `dist/`, and four logger fixture files had to be forced in.
 *
 * A documented subset of the ignore syntax, enough for that failure mode and
 * no more: blank lines and `#` comments; a trailing `/` matches a directory
 * and everything under it; a leading `/` anchors to the root, otherwise a
 * pattern matches at any depth; `*` and `?` glob within one segment; a leading
 * `!` re-includes. Anything else in the file is reported as not understood, so
 * a pattern is never silently treated as harmless.
 */
function readIgnore(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { usage(`ignore file cannot be read: ${file}`); }
  const rules = [];
  const unsupported = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.includes('**') || line.includes('[')) { unsupported.push(line); continue; }
    const negate = line.startsWith('!');
    let body = negate ? line.slice(1) : line;
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.slice(0, -1);
    const anchored = body.startsWith('/');
    if (anchored) body = body.slice(1);
    const glob = body.split('/').map((seg) => seg
      .replace(/[.+^${}()|\\]/g, '\\$&')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')).join('/');
    const head = anchored ? '^' : '^(?:.*/)?';
    rules.push({ negate, re: new RegExp(`${head}${glob}${dirOnly ? '/' : '(?:/|$)'}`) });
  }
  return { rules, unsupported };
}

function ignored(rel, rules) {
  let hit = false;
  for (const rule of rules) if (rule.re.test(`${rel}/`) || rule.re.test(rel)) hit = !rule.negate;
  return hit;
}

function main(argv) {
  const [root, ...rest] = argv;
  if (!root || !fs.existsSync(root)) usage('give the set root');
  const SET = fs.realpathSync(path.resolve(root));
  let branch = null;
  let branchList = null;
  let allowFile = path.join(SET, 'qa', 'closure-allow.tsv');
  let ignore = null;
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] === '--branch') branch = path.resolve(rest[i + 1] ?? usage('--branch needs a path'));
    else if (rest[i] === '--branch-list') {
      branchList = readBranchList(path.resolve(rest[i + 1] ?? usage('--branch-list needs a path')));
    } else if (rest[i] === '--allow') allowFile = path.resolve(rest[i + 1] ?? usage('--allow needs a path'));
    else if (rest[i] === '--ignore-file') {
      ignore = readIgnore(path.resolve(rest[i + 1] ?? usage('--ignore-file needs a path')));
    }
    else usage(`unknown argument ${rest[i]}`);
  }
  const allow = readAllow(allowFile);
  const used = new Set();
  const unresolved = [];
  const links = [];
  const dropped = [];

  for (const { at, link } of walk(SET)) {
    const rel = path.relative(SET, at);
    if (ignore && rel !== 'MANIFEST.md' && ignored(rel, ignore.rules)) dropped.push(rel);
    if (link) {
      const target = fs.readlinkSync(at);
      const inside = !path.isAbsolute(target)
        && path.resolve(path.dirname(at), target).startsWith(SET + path.sep);
      if (!inside) links.push([rel, target]);
      continue;
    }
    if (!CODE.test(at)) continue;
    for (const { spec, line } of specifiers(fs.readFileSync(at, 'utf8'))) {
      if (resolves(at, spec)) continue;
      const needed = path.relative(SET, path.resolve(path.dirname(at), spec));
      if (branch && EXTS.some((e) => fs.existsSync(path.join(branch, needed) + e))) continue;
      if (branchList && EXTS.some((e) => branchList.has(needed + e))) continue;
      if (allow.has(needed)) { used.add(needed); continue; }
      unresolved.push([`${rel}:${line}`, spec, needed]);
    }
  }

  const stale = [...allow.keys()].filter((where) => !used.has(where));
  for (const [where, spec, needed] of unresolved) {
    process.stdout.write(`unresolved  ${where}  ${spec}  ->  ${needed}\n`);
  }
  for (const [where, target] of links) {
    process.stdout.write(`escaping link  ${where}  ->  ${target}\n`);
  }
  for (const where of stale) {
    process.stdout.write(`stale allow row  ${where}  (nothing imports it any more)\n`);
  }
  for (const rel of dropped) {
    process.stdout.write(`ignored by the repository  ${rel}  (the push drops it unless forced)\n`);
  }
  for (const line of ignore?.unsupported ?? []) {
    process.stdout.write(`ignore pattern not understood  ${line}  (not applied)\n`);
  }
  process.stdout.write(
    `\n${unresolved.length} unresolved, ${links.length} escaping link(s), `
    + `${used.size} declared, ${stale.length} stale`
    + (ignore ? `, ${dropped.length} ignored` : '') + '\n',
  );
  return unresolved.length + links.length + stale.length + dropped.length === 0 ? 0 : 1;
}

process.exit(main(process.argv.slice(2)));
