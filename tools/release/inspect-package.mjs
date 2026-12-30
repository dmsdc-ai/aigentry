#!/usr/bin/env node
// Reads the packed tarball back and refuses anything that may not be published.
//
//   inspect <dir> <root> <rehearsal|publish>   the one .tgz in <dir>, against its tree
//   digest <file> <sha256>                     a later job: these bytes were inspected
//
// `npm pack` succeeds on a package with a missing module, a stray test or no engine at all,
// so every rule here is asked of the tarball itself and never of the `files` list. What it
// may hold is package-files.tsv: exact names, compared in both directions.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, unzipSync } from 'node:zlib';
import { findPrivateNames } from '../../.github/ci/no-private-names.mjs';
import { repoRoot, resolveInRepo } from '../../.github/ci/repo-path.mjs';
import { HOME_DIRECTORY, TARGETS, engineProblems, loadReader, sha256 } from './assemble-engines.mjs';

export const FILE_LIST = 'tools/release/package-files.tsv';
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

// The files 0.2.0 published. Callers may load any of them by path, so they stay.
const RELEASED_SURFACE = [
  'bin/aigentry.js', 'lib/commands.js', 'lib/context.js', 'lib/orchestrator.js',
  'lib/registry.js', 'lib/resolve.js', 'lib/telepty.js',
];
// Runs only for `npm publish` of a directory: never on install, never for a tarball.
const ALLOWED_SCRIPTS = { prepublishOnly: 'node scripts/gen-readme.mjs' };
// Four of these run an install script on a user's computer; README.md in this directory says
// which. A new dependency or range needs that question answered again.
export const DEPENDENCIES = {
  '@dmsdc-ai/aterm': '^0.2.14',
  '@dmsdc-ai/aigentry-telepty': '^0.8.5',
  '@dmsdc-ai/aigentry-devkit': '^0.1.14',
  '@dmsdc-ai/aigentry-brain': '^0.3.1',
  '@dmsdc-ai/aigentry-deliberation': '^0.0.47',
};

// These never ship, whatever the list says.
const FORBIDDEN_PATHS = [
  /(^|\/)(tests?|__tests__|fixtures?|mocks?|harness|simulations?|node_modules)(\/|$)/i,
  /\.(test|spec)\./i,
  /(^|\/)\.[^/]+/,
  /\.(pem|key|p12|pfx|map|log)$/i,
  /(^|\/)binding\.gyp$/,
];
const CREDENTIALS = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an npm token', /\bnpm_[A-Za-z0-9]{36}\b|_authToken\s*=/],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36}|\bgithub_pat_[A-Za-z0-9_]{40}/],
  ['a cloud or chat key', /\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{35}\b|\bxox[baprs]-[\w-]{10}/],
];
const PRIVATE_CONTENT = [...CREDENTIALS, ['a home directory', HOME_DIRECTORY]];
// Three shapes the shared search does not know: a work label (w, digit, letter), a review note
// and a task number in plain words.
const MORE_NAMES = [
  { what: 'a work label', re: /\bw\d[a-z]\b/g },
  { what: 'a review note', re: /\([Rr]eview(?: [`A-Z0-9-]+)?\)/g },
  { what: 'a task number', re: /\btask \d{3,}/gi },
];

// Lines that are public and hold a value with the form of an internal name. A row allows its
// whole line (without the indentation), in its own file, exactly `count` times. It never allows
// the word or the file. `values` are what the search stops at, each in full.
const LETTER = 'a finding letter';
const NUMBER = 'a tracker item';
// Part of two answers: the contract section a path report answers under, and the step that
// confirms a restore whose answer was lost.
export const PUBLIC_VALUES = [
  { file: 'modules/path/report.mjs', line: "section: 'A04',", count: 1, what: LETTER, values: ['A04'] },
  { file: 'modules/recovery/backup.mjs', line: "confirmation: 'G06',", count: 1, what: LETTER, values: ['G06'] },
];
// Colours that begin with three digits or more.
const INK = '--ink:#0d1017; --ink-2:#171c27; --ink-3:#252c3b; --ink-line:#333b4d;';
const MUTE = '--mute:#585e6c; --blue:#1f44ff; --blue-ink:#1532c4; --blue-soft:#e3e8ff;';
const FRAME = "svg.appendChild(s('rect', { x, y, width: w, height, rx: 6, fill: '#171c27', stroke: accent ? '#5f7bff' : '#333b4d', 'stroke-width': accent ? 1.5 : 1 }));";
const PENDING = ".aigentry-status[data-state='pending'] { color: var(--text-muted, #666); }";
export const COLOURS = [
  { file: 'apps/obsidian-plugin/main.js', line: FRAME, count: 1, what: NUMBER, values: ['#171c27', '#333b4d'] },
  { file: 'apps/obsidian-plugin/styles.css', line: 'color: var(--text-normal, #222);', count: 3, what: NUMBER, values: ['#222'] },
  { file: 'apps/obsidian-plugin/styles.css', line: 'color: var(--text-muted, #666);', count: 2, what: NUMBER, values: ['#666'] },
  { file: 'apps/obsidian-plugin/styles.css', line: PENDING, count: 1, what: NUMBER, values: ['#666'] },
  { file: 'apps/obsidian-plugin/styles.css', line: INK, count: 1, what: NUMBER, values: ['#171c27', '#252c3b', '#333b4d'] },
  { file: 'apps/obsidian-plugin/styles.css', line: MUTE, count: 1, what: NUMBER, values: ['#585e6c', '#1532c4'] },
  { file: 'apps/web/index.html', line: INK, count: 1, what: NUMBER, values: ['#171c27', '#252c3b', '#333b4d'] },
  { file: 'apps/web/index.html', line: MUTE, count: 1, what: NUMBER, values: ['#585e6c', '#1532c4'] },
  { file: 'apps/web/index.html', line: FRAME, count: 1, what: NUMBER, values: ['#171c27', '#333b4d'] },
];
export const ALLOWED_LINES = [...PUBLIC_VALUES, ...COLOURS];
// Where such a value may stand: alone behind the key of an answer, or as a whole colour in a
// style variable, in the default of a var() or in the quotes of a drawing.
const PLACES = {
  [LETTER]: /^[a-z]\w*: '([A-G]\d{2})',$/g,
  [NUMBER]: /(?:--[\w-]+:|\bvar\(--[\w-]+, |')(#(?:[0-9a-f]{3}|[0-9a-f]{6}))(?=[;)'])/g,
};

// The one page that is reviewed by hash, because nobody may correct its bytes. Each use of a token
// that only looks like a name was read, and it is counted here for exactly these bytes: colours,
// of which the search stops at the first digits, and a condition in its program code.
const NOTE = 'a review note';
const counted = (what, count, tokens) => tokens.trim().split(/\s+/).map((token) => ({ what, count, token }));
export const REVIEWED_PAGE = {
  file: 'examples/one-ui/Aigentry-One-UI-306.html',
  sha256: 'd63dbd178061c73f6d3ce9c8b8304fd56aeb1388e7f0055fa6e019b9a62ba1a4',
  uses: [
    ...counted(NUMBER, 1, `
      #064 #074 #090 #093 #115 #123 #124 #131 #134 #142 #161 #165 #171 #173 #174 #193 #203 #224
      #225 #232 #235 #253 #274 #275 #283 #295 #385 #394 #407 #465 #477 #497 #566 #586 #639 #688
      #728 #738 #799 #813 #1056 #1456 #1459 #1554 #1555 #1558 #1574 #1656 #1758 #1949 #1957 #2158
      #2356 #2371 #2453 #2457 #2554 #2655 #2968 #3268 #4672 #4976 #5472 #6350 #7088 #7096 #7183
      #7286 #7785 #7797 #07614 #08765 #14574 #17479 #19437 #22466 #25426 #28549 #28598 #29394
      #30558 #41597 #43516 #46566 #51637 #52647 #55627 #55667 #60748 #61718 #65728 #65768 #70470
      #85540 #006549 #096750 #105846 #106052 #112238 #142539 #163978 #182749 #192438 #194377
      #203653 #203951 #234064 #245189 #265596 #294878 #314878 #334359 #344868 #405881 #405982
      #425576 #425675 #428371 #435776 #445269 #455570 #465975 #475467 #506784 #526277 #526781
      #536276 #536779 #536782 #566682 #566882 #576782 #895007 #995131 #0017362 #1220430 #3757860
      #12204316 #12345308 #14244219 #14347633 #19244018 #19325306 #24375217
    `),
    ...counted(NUMBER, 2, `
      #105 #151 #183 #204 #205 #214 #346 #606 #647 #1457 #2455 #4376 #7992 #14274 #17386 #52617
      #354865 #526078 #526278 #566273 #17274026
    `),
    ...counted(NUMBER, 3, '#263 #265 #447'),
    ...counted(NUMBER, 5, '#245 #254'),
    ...counted(NOTE, 2, '(review)'),
  ],
};
// The only two forms a page may hold. A label, a folder or a key has no place in the review.
const PAGE_FORMS = { [NUMBER]: /^#\d{3,8}$/, [NOTE]: /^\(review\)$/ };

/** The committed list: Map of path → {content}. A row it cannot read is refused. */
export function readFileList(text) {
  const [header, ...lines] = text.split('\n').filter((line) => line && !line.startsWith('#'));
  if (header !== 'path\tcontent\tcolours') throw new Error(`${FILE_LIST}: the header is not path, content, colours`);
  const list = new Map();
  for (const line of lines) {
    const [name, content, colours, ...rest] = line.split('\t');
    if (!name || !/^(tree|built|[0-9a-f]{64})$/.test(content ?? '') || !colours || rest.length) {
      throw new Error(`${FILE_LIST}: unreadable row "${line}"`);
    }
    // A word allowed here would be allowed on every line of its file, and a hash asks less of a
    // file's text. What is harmless is allowed in this script, by line or by count.
    if (colours !== '-') throw new Error(`${FILE_LIST}: no row may allow a word: "${line}"`);
    if (!/^(tree|built)$/.test(content) && (name !== REVIEWED_PAGE.file || content !== REVIEWED_PAGE.sha256)) {
      throw new Error(`${FILE_LIST}: only ${REVIEWED_PAGE.file} may have a hash, and only the reviewed one: "${line}"`);
    }
    if (list.has(name)) throw new Error(`${FILE_LIST}: ${name} is listed twice`);
    list.set(name, { content });
  }
  return list;
}

function readPax(body) {
  const out = {};
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.subarray(at, space).toString('latin1'));
    if (space === -1 || !Number.isSafeInteger(length) || length <= space - at) throw new Error('malformed pax header');
    const record = body.subarray(space + 1, at + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    out[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return out;
}

/** Map of package-relative path → {mode, bytes}. Links, devices and escaping names are refused. */
export function readTarball(tgz) {
  const tar = gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = new Map();
  let pax = {};
  for (let at = 0; at + 512 <= tar.length;) {
    const head = tar.subarray(at, at + 512);
    if (head.every((byte) => byte === 0)) break;
    const text = (from, length) => head.subarray(from, from + length).toString('utf8').split('\0')[0];
    const size = pax.size === undefined ? parseInt(text(124, 12), 8) : Number(pax.size);
    const body = tar.subarray(at + 512, at + 512 + size);
    if (!Number.isSafeInteger(size) || size < 0 || body.length !== size) throw new Error('truncated tarball');
    at += 512 + Math.ceil(size / 512) * 512;

    const type = String.fromCharCode(head[156] || 0x30);
    if (type === 'x') { pax = readPax(body); continue; }
    const full = pax.path ?? [text(345, 155), text(0, 100)].filter(Boolean).join('/');
    pax = {};
    if (type === '5') continue;
    if (type !== '0') throw new Error(`${full} is not a regular file`);
    const name = full.replace(/^package\//, '');
    if (name === full || /\\|(^|\/)\.{0,2}(\/|$)/.test(name)) throw new Error(`unsafe path in the tarball: ${full}`);
    if (files.has(name)) throw new Error(`${name} is in the tarball twice`);
    files.set(name, { mode: parseInt(text(100, 8), 8), bytes: body });
  }
  return files;
}

function internalNames(text, file) {
  const more = text.split('\n').flatMap((line, i) => MORE_NAMES.flatMap(({ what, re }) =>
    [...line.matchAll(re)].map(([token]) => ({ file, line: i + 1, what, token }))));
  return [...findPrivateNames(text, file), ...more];
}

// In a page these only look like labels: a drawing's coordinates, and embedded data.
const PATH_DATA = /\bd\s*[=:]\s*(["'`])[Mm][\sMmLlHhVvCcSsQqTtAaZz0-9.,eE+-]*\1/g;
// The length is asked in code: {64,} runs out of stack on a run of several million characters.
const BASE64 = /[A-Za-z0-9+/]+={0,2}/g;
const DATA_LENGTH = 64;

function decoded(run) {
  const bytes = Buffer.from(run, 'base64');
  try {
    return unzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES }).toString('latin1');
  } catch {
    return bytes.toString('latin1'); // neither gzip nor zlib: the data itself
  }
}

/** Why this review of a page may allow nothing, whatever the page says. */
function reviewProblem({ file, sha256: digest, uses }, list) {
  if (!/^[0-9a-f]{64}$/.test(digest) || list.get(file)?.content !== digest) return `${FILE_LIST} has no row with its file and hash`;
  if (new Set(uses.map(({ token }) => token)).size !== uses.length) return 'a token is in it twice';
  const bad = uses.find(({ what, count, token }) => !Number.isInteger(count) || count < 1
    || !Object.hasOwn(PAGE_FORMS, what) || !PAGE_FORMS[what].test(token));
  return bad ? `${bad.what} (${bad.token}), ${bad.count} time(s), is nothing a page may hold` : null;
}

/**
 * A page reviewed by hash. Nobody may correct its bytes, so a key in it is always a problem.
 * A label or a home directory is a name to look at, once per token. `review` is the count made
 * for exactly these bytes: what is found has to be what it counted, or it allows nothing.
 */
function pageFindings(name, bytes, review) {
  const text = bytes.toString('utf8');
  const parts = [text];
  const prose = text.replace(PATH_DATA, ' ').replace(BASE64, (run) => {
    if (run.length < DATA_LENGTH) return run;
    parts.push(decoded(run));
    return ' ';
  });
  const homes = parts.flatMap((part) => [...part.matchAll(new RegExp(HOME_DIRECTORY, 'g'))]
    .map(([token]) => ({ what: 'a home directory', token })));
  const counts = new Map();
  for (const { what, token } of [...internalNames(prose, name), ...homes]) {
    const hit = `${what} (${token})`;
    counts.set(hit, (counts.get(hit) ?? 0) + 1);
  }
  const reviewed = new Map((review?.uses ?? []).map(({ what, count, token }) => [`${what} (${token})`, count]));
  const misfits = !review ? [] : [...new Set([...reviewed.keys(), ...counts.keys()])]
    .filter((hit) => counts.get(hit) !== reviewed.get(hit))
    .map((hit) => `${name}: ${hit} is there ${counts.get(hit) ?? 0} time(s), and its review counted ${reviewed.get(hit) ?? 0}`);
  const allowed = review && !misfits.length;
  const keys = CREDENTIALS.filter(([, re]) => parts.some((part) => re.test(part))).map(([what]) => `${name} contains ${what}`);
  return {
    problems: [...keys, ...misfits],
    names: allowed ? [] : [...counts].map(([hit, count]) => `${name}: ${hit}, ${count} time(s)`),
    shown: !allowed ? [] : [...new Set(review.uses.map(({ what }) => what))].map((kind) => {
      const uses = review.uses.filter(({ what }) => what === kind);
      return `${name}: like ${kind}, ${uses.length} token(s), ${uses.reduce((sum, { count }) => sum + count, 0)} time(s)`;
    }),
  };
}

const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
// One that never ends goes to the end of the page, as in a browser.
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** Why this row of the table may allow nothing, whatever is in the package. */
function rowProblem({ file, line = '', count, what, values = [] }, list, rows) {
  if (list.get(file)?.content !== 'tree') return `its file is no tree row of ${FILE_LIST}`;
  if (rows.filter((row) => row.file === file && row.line === line).length > 1) return 'the line is in the table twice';
  if (!Number.isInteger(count) || count < 1) return 'its count is not a whole number above 0';
  if (!Object.hasOwn(PLACES, what)) return 'it names no kind this table may hold';
  const hits = internalNames(line, file);
  const inPlace = [...line.matchAll(PLACES[what])].map(([, value]) => value);
  const exact = hits.length > 0 && hits.length === values.length && hits.every((hit, i) =>
    hit.what === what && values[i].startsWith(hit.token) && inPlace.includes(values[i]));
  return exact ? null : 'its values are not exactly the ones the search finds on its line';
}

/**
 * What the rows of one file allow. A line that is missing, too frequent or in a comment, or one
 * of its tokens on any other line, and none of the rows of this file allows anything.
 */
function allowedLines(name, text, hits, rows) {
  const unindented = (source) => source.split('\n').map((line) => line.replace(/^[ \t]+/, ''));
  const lines = unindented(text);
  const live = [withoutComments(text), name.endsWith('.html') ? text.replace(HTML_COMMENT, '') : text].map(unindented);
  const times = (where, row) => where.filter((line) => line === row.line).length;
  const outside = (row) => live.map((where) => times(where, row)).find((n) => n !== row.count) ?? row.count;
  const tokens = new Set(rows.flatMap((row) => internalNames(row.line, name).map((hit) => hit.token)));
  const allowed = hits.filter((hit) => rows.some((row) => row.line === lines[hit.line - 1]));
  const misfits = [
    ...rows.filter((row) => times(lines, row) !== row.count || outside(row) !== row.count).map((row) =>
      `${name}: the allowed line "${row.line}" is there ${times(lines, row)} time(s), ${outside(row)} outside a comment, and should be there ${row.count}`),
    ...hits.filter((hit) => tokens.has(hit.token) && !allowed.includes(hit)).map((hit) =>
      `${name}:${hit.line}: ${hit.token} stands outside its allowed line`),
  ];
  if (misfits.length) return { misfits, allowed: [], shown: [] };
  return { misfits, allowed, shown: [...new Set(allowed.map((hit) => `${name}:${hit.line}: ${lines[hit.line - 1]}`))] };
}
const SPECIFIERS = [
  /\bfrom\s*['"]([^'"\n]+)['"]/g,
  /^\s*import\s*['"]([^'"\n]+)['"]/gm,
  /\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g,
];

/** Packed code that names a module the package does not carry. */
export function loadProblems(files, dependencies, treeAdapters) {
  const problems = [];
  const unpacked = treeAdapters.filter((name) => !files.has(`runtime/adapter/${name}`));
  for (const [name, { bytes }] of files) {
    if (!/\.[cm]?js$/.test(name)) continue;
    const source = withoutComments(bytes.toString('utf8'));
    for (const [, spec] of SPECIFIERS.flatMap((re) => [...source.matchAll(re)])) {
      if (spec.startsWith('.')) {
        const base = path.posix.join(path.posix.dirname(name), spec);
        if (![base, `${base}.js`, `${base}.json`, `${base}/index.js`].some((file) => files.has(file))) {
          problems.push(`${name} loads ${spec}, which is not packed`);
        }
        continue;
      }
      const owner = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
      const hostProvided = spec === 'obsidian' && name.startsWith('apps/obsidian-plugin/');
      if (!isBuiltin(spec) && !Object.hasOwn(dependencies, owner) && !hostProvided) {
        problems.push(`${name} loads ${spec}, which is no declared dependency`);
      }
    }
    // A path built with join() is invisible to the patterns above; the adapter's name is not.
    for (const adapter of unpacked) {
      if (new RegExp(`adapter['"\`]?\\s*[,/]\\s*['"\`]?${adapter.replace('.', '\\.')}`).test(source)) {
        problems.push(`${name} names runtime/adapter/${adapter}, which is not packed: add it to package.json "files"`);
      }
    }
  }
  return problems;
}

function manifestProblems(pkg) {
  const problems = [];
  if (pkg.name !== '@dmsdc-ai/aigentry') problems.push(`the package is called ${pkg.name}`);
  if (pkg.bin?.aigentry !== 'bin/aigentry.js') problems.push('bin.aigentry is not bin/aigentry.js');
  if (pkg.publishConfig?.tag !== 'next') problems.push('publishConfig.tag is not next, so a publish by hand could move latest');
  const ranges = (deps) => JSON.stringify(Object.entries(deps ?? {}).sort());
  if (ranges(pkg.dependencies) !== ranges(DEPENDENCIES)) problems.push('the dependencies are not the five reviewed ranges');
  for (const field of ['optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
    if (pkg[field]) problems.push(`${field} is not allowed`);
  }
  for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
    if (ALLOWED_SCRIPTS[name] !== command) problems.push(`script "${name}" is not on the list of scripts that may ship`);
  }
  return problems;
}

function engineSetProblems(files, reader) {
  const manifestPath = `runtime/engines/${reader.MANIFEST_FILE}`;
  const missing = [manifestPath, reader.PACKAGED_MARKER].filter((name) => !files.has(name));
  if (missing.length) return missing.map((name) => `${name} is not packed`);
  const text = files.get(manifestPath).bytes.toString('utf8');
  const parsed = reader.parseEnginesManifest(text);
  if (parsed?.status !== 'ok') return [`the shipped reader refuses the packed manifest: ${parsed?.reason ?? parsed?.status}`];
  const declared = new Map(JSON.parse(text).engines.map((e) => [e.path, e.sha256]));
  return TARGETS.flatMap(({ host, file }) => {
    const packed = files.get(`runtime/engines/${host}/${file}`);
    if (!packed) return [`the ${host} engine is not packed`];
    const problems = engineProblems(host, packed.bytes);
    if (sha256(packed.bytes) !== declared.get(`${host}/${file}`)) problems.push('its bytes are not the ones the manifest declares');
    if ((packed.mode & 0o111) === 0) problems.push('it is not executable');
    return problems.map((problem) => `${host} engine: ${problem}`);
  });
}

/**
 * `problems`: every reason this package may not be published.
 * `names`: internal labels in the packed text. They stop a publish; a rehearsal lists them.
 * `known`: what `table` and the review of `page` allowed. Without either there is no `known`.
 */
export async function inspect(files, root, list, table, page) {
  const reader = await loadReader(root);
  const engines = new Set(TARGETS.map((t) => `runtime/engines/${t.host}/${t.file}`));
  const problems = [];
  const names = [];
  const known = [];
  const refused = (table ?? []).flatMap((row, i, rows) => {
    const why = rowProblem(row, list, rows);
    return why ? [`the table of allowed lines is refused, ${row.file} "${row.line}": ${why}`] : [];
  });
  problems.push(...refused);
  const allowances = refused.length ? [] : table ?? [];
  const why = page && reviewProblem(page, list);
  if (why) problems.push(`the review of ${page.file} is refused: ${why}`);

  for (const [name, { content }] of list) {
    if (FORBIDDEN_PATHS.some((re) => re.test(name))) problems.push(`${name} may not ship, although ${FILE_LIST} lists it`);
    if ((content === 'built') !== (engines.has(name) || [`runtime/engines/${reader.MANIFEST_FILE}`, reader.PACKAGED_MARKER].includes(name))) {
      problems.push(`${FILE_LIST} is wrong about whether the release run builds ${name}`);
    }
    if (!files.has(name)) problems.push(`${name} is on the list and is not packed`);
  }
  for (const [name, { bytes }] of files) {
    const row = list.get(name);
    if (!row) {
      problems.push(`${name} is packed and is not on the list`);
      continue;
    }
    const source = path.join(root, name);
    if (!existsSync(source) || !readFileSync(source).equals(bytes)) problems.push(`${name} is not the file in the tree`);
    if (engines.has(name)) continue;
    if (/^[0-9a-f]{64}$/.test(row.content)) {
      if (sha256(bytes) !== row.content) problems.push(`${name} is not the reviewed file`);
      const reviewed = page && !why && name === page.file && sha256(bytes) === page.sha256;
      const found = pageFindings(name, bytes, reviewed ? page : undefined);
      problems.push(...found.problems);
      names.push(...found.names);
      known.push(...found.shown);
      continue;
    }
    const text = bytes.toString('utf8');
    for (const [what, re] of PRIVATE_CONTENT) if (re.test(text)) problems.push(`${name} contains ${what}`);
    const hits = internalNames(text, name);
    const { misfits, allowed, shown } = allowedLines(name, text, hits, allowances.filter(({ file }) => file === name));
    problems.push(...misfits);
    known.push(...shown);
    for (const hit of hits) {
      if (!allowed.includes(hit)) names.push(`${hit.file}:${hit.line}: ${hit.what} (${hit.token})`);
    }
  }
  for (const name of RELEASED_SURFACE) if (!files.has(name)) problems.push(`${name} shipped in 0.2.0 and is missing`);
  if (!files.has('package.json')) return { problems: [...problems, 'package.json is not packed'], names };

  const pkg = JSON.parse(files.get('package.json').bytes.toString('utf8'));
  const adapters = readdirSync(path.join(root, 'runtime', 'adapter'))
    .filter((name) => /^[\w-]+\.mjs$/.test(name));
  problems.push(
    ...manifestProblems(pkg),
    ...loadProblems(files, pkg.dependencies ?? {}, adapters),
    ...engineSetProblems(files, reader),
  );
  return { problems, names, ...((table || page) && { known }) };
}

function existing(arg, kind) {
  const found = resolveInRepo(arg, repoRoot(), { kind, alsoAllow: process.env.RUNNER_TEMP });
  if (!found.ok) throw new Error(found.reason);
  return found.path;
}

async function main([mode, first, second, third]) {
  if (mode === 'digest' && first && /^[0-9a-f]{64}$/.test(second ?? '')) {
    if (sha256(readFileSync(existing(first, 'file'))) !== second) throw new Error('this is not the tarball that was inspected');
    console.log(`sha256 ${second}: the inspected tarball`);
    return;
  }
  if (mode === 'inspect' && first && second && ['rehearsal', 'publish'].includes(third)) {
    const dir = existing(first, 'directory');
    const root = existing(second, 'directory');
    const tarballs = readdirSync(dir).filter((name) => name.endsWith('.tgz'));
    if (tarballs.length !== 1) throw new Error(`expected one tarball, found ${tarballs.length}`);
    const tgz = readFileSync(path.join(dir, tarballs[0]));
    const files = readTarball(tgz);
    const list = readFileList(readFileSync(path.join(root, ...FILE_LIST.split('/')), 'utf8'));
    const { problems, names, known = [] } = await inspect(files, root, list, ALLOWED_LINES, REVIEWED_PAGE);
    for (const line of known) console.log(`allowed: ${line}`);
    const reasons = third === 'publish' ? [...problems, ...names] : problems;
    for (const reason of reasons) console.error(`::error::inspect-package: ${reason}`);
    if (reasons.length) throw new Error(`${reasons.length} reason(s) not to publish this package`);
    for (const name of names) console.log(name);
    if (names.length) console.log(`::warning::inspect-package: ${names.length} internal name(s) in the packed text, listed above. A tag is refused until they are gone. README.md in tools/release says what may be allowed instead`);
    const integrity = `sha512-${createHash('sha512').update(tgz).digest('base64')}`;
    const lines = [`tarball=${tarballs[0]}`, `sha256=${sha256(tgz)}`, `integrity=${integrity}`, `files=${files.size}`, `bytes=${tgz.length}`, '']
      .join('\n');
    process.stdout.write(`${[...files.keys()].sort().join('\n')}\n${lines}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
    return;
  }
  throw new Error('usage: inspect-package.mjs inspect <dir> <root> <rehearsal|publish> | digest <file> <sha256>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::inspect-package: ${error.message}`);
    process.exitCode = 1;
  });
}
