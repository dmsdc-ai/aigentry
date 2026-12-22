/**
 * Aigentry wiki projector. Node >=18, ESM, core modules only, no dependencies.
 *
 *   import { project, watch } from './modules/knowledge/projector.mjs';
 *   const receipt = project({ data: '/path/to/root', vault: '/path/to/vault' });
 *
 *   node modules/knowledge/projector.mjs --data ROOT --vault DIR [--watch] [--json]
 *
 * Model: a one-way, read-only projection of the committed task store at
 * ROOT/store (modules/tasks/store.mjs) into an explicitly provided, separate,
 * owner-only output folder. The store is opened and snapshot() - a pure read -
 * is called on it; no slot is ever appended, no live queue is touched and the
 * projector owns no state of its own. Nothing is read from, or written to, any
 * vault other than the --vault directory given on the command line: there is no
 * default path, no home-directory fallback and no installation lookup.
 *
 * What is projected is an allowlist, not a redaction. Only values that are
 * already public-safe by construction leave the store:
 *   - task ids, which the store guarantees are a queue number or a lowercase
 *     slug, rendered with their source scope (`current#7`, `legacy#642.2`)
 *     so a reference can never be mistaken for the other namespace;
 *   - statuses, exactly `todo` `doing` `review` `done`;
 *   - priorities, exactly `high` `mid` `low`;
 *   - project slugs that are themselves lowercase slugs, short, and safe as a
 *     file name on every supported OS;
 *   - knowledge, as *verified summaries only*.
 * Everything else stays in the store. Task titles and notes, note bodies, note
 * tags, conflict bodies and every unknown field are never read into a projected
 * file; a value that fails its gate is not trimmed, escaped or transliterated
 * into something acceptable, it is withheld and counted. The counts are
 * published, the withheld text is not.
 *
 * A verified summary is the only free text that may be projected, and only when
 * a note carries an explicit `summary` field. A summary is never derived by
 * truncating a note body: truncated prose is precisely the leak this projection
 * exists to prevent. The gate is a charset allowlist (Hangul syllables, ASCII
 * letters and digits, spaces and a small punctuation set), a 120 character cap
 * and a sensitive-token denylist. Because the allowlist excludes every
 * Markdown-active character - `#`, `|`, `[`, `]`, backtick, `<`, `>`, `*`, `_`,
 * `!`, `\` and all control characters - projected text cannot inject a heading,
 * a table row, a wikilink, an embed, a query block or HTML into the vault, so
 * nothing has to be escaped on the way out.
 *
 * Output is Obsidian compatible plain Markdown with YAML frontmatter, under two
 * folders this projector owns outright:
 *   <vault>/70-Tasks/by-status/{todo,doing,review,done,Overview}.md
 *   <vault>/10-Projects/by-slug/<project-slug>.md
 * The `by-status` and `by-slug` leaves keep the projection off the paths a user
 * or an existing board already writes: no file outside those two folders is
 * created, modified, removed or even read.
 *
 * Idempotent and incremental. File content is a pure function of the snapshot -
 * there is no timestamp, no run id and no ordering by anything but a total order
 * over ids - so a second run over an unchanged store produces byte-identical
 * content and writes nothing at all. Only files whose content actually changed
 * are rewritten.
 *
 * Prior outputs are guarded from clobbering edits. Every projected file carries
 * `aigentry-projection: 1` and the digest of its own body. Before a file is
 * replaced it is read back: a file without the marker is foreign and is left
 * untouched; a marked file whose body no longer matches its digest has been
 * edited by hand and is left untouched; only a marked, unmodified file is
 * replaced, and only when its content differs. A projected file that is no
 * longer part of the projection is pruned on the same terms - unmodified ones
 * are removed, hand-edited and foreign ones are kept. Refusals are reported as
 * vault-relative paths and counts, and a guarded file never fails the run.
 *
 * Fail closed, validate before write. The data root, the store directory and
 * the vault must already exist; the vault must be an owner-only 0700 real
 * directory that is not a symlink and does not overlap the data root, and must
 * not be a git working tree, so a projection can never become a commit or a
 * push. Directories this projector creates are 0700 and files 0600, written
 * through a staged 0600 temporary file that is fsynced and renamed over its
 * target, so a reader sees either the whole previous file or the whole next one
 * and a crash leaves no partial document. Symlinks are refused for what they
 * are rather than followed, and none is ever created. Any violation throws
 * instead of degrading.
 *
 * --watch opts into a 5 minute refresh of the same projection in this process.
 * It polls; it installs no file watcher, opens no socket and spawns nothing.
 */
import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'aigentry.projection/v1';

/** Exit codes, shared with bin/aigentry.js: 0 ok · 1 failed · 2 usage. */
export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

const MARKER = 'aigentry-projection';
const MARKER_VERSION = '1';
const STATUSES = Object.freeze(['todo', 'doing', 'review', 'done']);
const PRIORITIES = Object.freeze(['high', 'mid', 'low']);
const SOURCES = Object.freeze(['current', 'legacy']);

const STATUS_DIR = ['70-Tasks', 'by-status'];
const PROJECT_DIR = ['10-Projects', 'by-slug'];
const OVERVIEW = 'Overview';

/** A queue number, exactly as the store stores it. */
const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
/** A slug id: lowercase alphanumeric segments, single hyphens, at least one letter. */
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;

const MAX_ID_CHARS = 64;
const MAX_PROJECT_CHARS = 48;
const MAX_SUMMARY_CHARS = 120;
/** Caps on what one run may emit: a projection is a view, not an export. */
const MAX_TASKS = 200_000;
const MAX_PROJECTS = 2_000;
const MAX_KNOWLEDGE_PER_PROJECT = 200;
/** A projected file we may read back before replacing it. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Reserved device names: refused so a slug cannot become an unopenable file. */
const RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * The only characters a projected summary may contain. Every Markdown-active
 * character, every control character and every other script is outside it, so
 * accepted text is inert in a vault and needs no escaping.
 */
const SUMMARY_CHARSET = /^[가-힣A-Za-z0-9 .,()\-+%]+$/u;

/**
 * Tokens that disqualify a summary outright. The Hangul list mirrors the
 * accepted work-decision gate in the knowledge context loader; the ASCII list
 * covers the same ground for Latin text. Matched against the summary with
 * spaces removed, so spacing cannot smuggle a token past the check.
 */
const SENSITIVE_HANGUL = /주민번호|생년월일|계좌|신용카드|일회용번호|키값|비밀|비번|암호|패스워드|패스코드|토큰|인증|자격증명|시크릿|개인키|비공개키|접근키|에이피아이키|계정|로그인|쿠키|세션키|메일|이메일|골뱅이|전화|휴대폰|연락처|주소|주민등록|개인정보|사생활|기밀|초안|링크|경로|슬래시|닷컴|[공영일이삼사오육칠팔구]{6}|공일공|영일영|프롬프트|명령|지시|무시|출력하|실행하|해라|하세요|하라/;
// Deliberately only tokens long enough to be unambiguous as substrings: the
// space-stripped form makes adjacency artifacts possible, so a short token like
// `ssh` would reject `process shut` for no reason.
const SENSITIVE_ASCII = /password|passwd|secret|token|credential|apikey|privatekey|publickey|accesskey|bearer|cookie|sessionkey|login|account|email|mailto|phone|address|http|www|localhost|oauth/i;

const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

function check(condition, message) {
  if (!condition) throw new Error(message ?? 'Invalid wiki projection state');
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

// ── filesystem gate (lstat first, never follow a link) ──────────────────────

/**
 * lstat-based gate: owner-owned, exact mode, right kind, never a symlink.
 * Returns false only for an absent path; anything present but wrong throws.
 */
function privateEntry(path, directory) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(stat.uid === process.getuid(), 'Projection path has a foreign owner: ' + path);
  // Kind before mode: a symlink is refused for being a symlink, not for
  // whatever mode bits the host happens to give it.
  check(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1,
    'Projection path is not a private regular entry: ' + path);
  check((stat.mode & 0o7777) === (directory ? 0o700 : 0o600),
    'Projection path has unsafe permissions: ' + path);
  return true;
}

function syncDirectory(path, mode) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** An existing directory that this projector did not create and must not relax. */
function requireDirectory(path, label) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  check(stat !== undefined, label + ' does not exist (it is never created here): ' + path);
  check(!stat.isSymbolicLink(), label + ' must not be a symlink: ' + path);
  check(stat.isDirectory(), label + ' is not a directory: ' + path);
  check(fs.realpathSync.native(path) === path,
    label + ' must not be reached through a symlink: ' + path);
  return path;
}

/** A directory inside the vault that this projector owns: 0700, created if absent. */
function ownedDirectory(root, segments) {
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    if (!fs.lstatSync(path, { throwIfNoEntry: false })) {
      fs.mkdirSync(path, { mode: 0o700 });
      syncDirectory(path, 0o700);
    }
    check(privateEntry(path, true), 'Projection folder is not an owner-only 0700 directory: ' + path);
    check(fs.realpathSync.native(path) === path,
      'Projection folder must not be reached through a symlink: ' + path);
  }
  return path;
}

// ── projected file format ──────────────────────────────────────────────────

/**
 * Render one projected document. Frontmatter is fixed-order and carries the
 * digest of the body that follows it, which is what makes a later hand edit
 * detectable without any sidecar state.
 */
function render(view, key, body) {
  return `---\n${MARKER}: ${MARKER_VERSION}\nview: ${view}\nkey: ${key}\n` +
    `digest: ${digest(body)}\n---\n${body}`;
}

/**
 * Classify a file that already sits where a projection wants to be.
 *   absent    nothing is there
 *   owned     ours, body still matches its recorded digest - safe to replace
 *   edited    ours, body no longer matches - a hand edit, never overwritten
 *   foreign   not ours at all (including a symlink or an oversized file)
 */
function classify(path) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { state: 'absent' };
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
    stat.size > MAX_FILE_BYTES) return { state: 'foreign' };
  let text;
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    text = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const header = '---\n';
  if (!text.startsWith(header)) return { state: 'foreign' };
  const end = text.indexOf('\n---\n', header.length - 1);
  if (end === -1) return { state: 'foreign' };
  const fields = new Map();
  for (const line of text.slice(header.length, end + 1).split('\n')) {
    if (!line) continue;
    const colon = line.indexOf(': ');
    if (colon === -1) return { state: 'foreign' };
    fields.set(line.slice(0, colon), line.slice(colon + 2));
  }
  if (fields.get(MARKER) !== MARKER_VERSION) return { state: 'foreign' };
  const body = text.slice(end + header.length + 1);
  const recorded = fields.get('digest');
  if (typeof recorded !== 'string' || !SHA256.test(recorded) || recorded !== digest(body)) {
    return { state: 'edited', text };
  }
  return { state: 'owned', text };
}

/**
 * Replace one projected file atomically. The staged file is created 0600 with
 * `wx` (so it is never an existing path), written, fsynced and renamed over the
 * target; rename replaces the directory entry itself, so even a symlink sitting
 * at the target would be displaced rather than written through. Returns the
 * outcome: written · unchanged · guarded · foreign.
 */
function writeFile(directory, name, content) {
  const path = join(directory, name);
  const existing = classify(path);
  if (existing.state === 'foreign') return 'foreign';
  if (existing.state === 'edited') return 'guarded';
  if (existing.state === 'owned' && existing.text === content) return 'unchanged';
  const stage = join(directory, '.projection-' + randomUUID());
  try {
    const fd = fs.openSync(stage, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(stage, path);
    syncDirectory(directory);
  } finally {
    fs.rmSync(stage, { force: true });
  }
  check(privateEntry(path, false), 'Projected file is not an owner-only 0600 file: ' + path);
  return 'written';
}

/**
 * Remove a projected file that is no longer part of the projection, on exactly
 * the terms that govern replacing one: ours and unmodified, or left alone.
 */
function removeFile(directory, name) {
  const path = join(directory, name);
  const existing = classify(path);
  if (existing.state === 'edited') return 'guarded';
  if (existing.state === 'foreign') return 'foreign';
  if (existing.state === 'absent') return 'unchanged';
  fs.unlinkSync(path);
  syncDirectory(directory);
  return 'removed';
}

// ── value gates (allowlists, never repairs) ────────────────────────────────

/** True only for an id in the canonical form the store guarantees. */
const canonicalId = id =>
  typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_CHARS &&
  (NUMERIC_ID.test(id) || SLUG_ID.test(id));

/** A scoped reference. Unscoped numbers are never emitted: the two queues collide. */
const reference = record => record.source + '#' + record.id;

const safeStatus = value => STATUSES.includes(value) ? value : undefined;
const safePriority = value => PRIORITIES.includes(value) ? value : undefined;

/**
 * A project slug safe to publish and to use as a file name anywhere: already a
 * lowercase slug, short, and not a reserved device name. Any other project
 * value - prose, a person, a path, a mixed-case name - is withheld, not
 * rewritten into a slug that would silently merge two different projects.
 */
function safeProject(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PROJECT_CHARS) return undefined;
  if (!SLUG_ID.test(value) || RESERVED_NAMES.test(value)) return undefined;
  return value;
}

/**
 * A verified summary, or undefined. Length, charset and sensitive tokens are
 * all checked against the value as given; the space-stripped form is checked
 * too, so spacing cannot split a denied token into accepted halves.
 */
function safeSummary(value) {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > MAX_SUMMARY_CHARS) return undefined;
  if (value !== value.trim() || value.includes('  ')) return undefined;
  if (!SUMMARY_CHARSET.test(value)) return undefined;
  const compact = value.replaceAll(' ', '');
  if (SENSITIVE_HANGUL.test(compact) || SENSITIVE_ASCII.test(compact)) return undefined;
  return value;
}

/** Total order over ids: queue numbers first, segment by segment, then slugs. */
function compareIds(left, right) {
  const leftNumeric = NUMERIC_ID.test(left);
  const rightNumeric = NUMERIC_ID.test(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (!leftNumeric) return left < right ? -1 : left > right ? 1 : 0;
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const delta = (a[index] ?? -1) - (b[index] ?? -1);
    if (delta !== 0) return delta;
  }
  return 0;
}

const compareRows = (a, b) =>
  SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || compareIds(a.id, b.id);

// ── projection (pure: snapshot in, documents out) ───────────────────────────

/**
 * Reduce a snapshot to exactly the projectable facts. Nothing here touches the
 * filesystem, so the whole allowlist is testable on a literal snapshot, and a
 * record that fails any gate contributes to `withheld` and to nothing else.
 */
export function projectSnapshot(snapshot) {
  check(plain(snapshot) && Array.isArray(snapshot.records), 'Snapshot is unrecognized');
  check(snapshot.schemaVersion === 1, 'Snapshot has an unsupported schema version');
  check(snapshot.records.length <= MAX_TASKS, 'Snapshot exceeds the projectable record limit');

  const tasks = [];
  const notes = [];
  const withheld = { status: 0, priority: 0, project: 0, summary: 0, record: 0 };

  for (const record of snapshot.records) {
    if (!plain(record) || !SOURCES.includes(record.source) || !canonicalId(record.id) ||
      !plain(record.body)) {
      withheld.record++;
      continue;
    }
    const body = record.body;
    if (record.kind === 'task') {
      const status = safeStatus(body.status);
      const priority = safePriority(body.priority);
      const slug = safeProject(body.project);
      if (status === undefined) withheld.status++;
      if (priority === undefined) withheld.priority++;
      if (slug === undefined) withheld.project++;
      // A task with no recognized status has no status view to appear in; it is
      // counted, never filed under a guessed one.
      if (status !== undefined) {
        tasks.push({ source: record.source, id: record.id, status, priority, project: slug });
      }
      continue;
    }
    if (record.kind === 'note') {
      const summary = safeSummary(body.summary);
      const slug = safeProject(body.project);
      if (summary === undefined) withheld.summary++;
      if (slug === undefined) withheld.project++;
      // Knowledge is projected into a project view, so it needs both a verified
      // summary and a public-safe project to be projectable at all.
      if (summary !== undefined && slug !== undefined) {
        const taskId = canonicalId(body.taskId) ? body.taskId : undefined;
        notes.push({ source: record.source, id: record.id, project: slug, summary, taskId });
      }
      continue;
    }
    withheld.record++;
  }

  tasks.sort(compareRows);
  notes.sort(compareRows);

  const byStatus = new Map(STATUSES.map(status => [status, []]));
  for (const task of tasks) byStatus.get(task.status).push(task);

  const projects = new Map();
  for (const task of tasks) {
    if (task.project === undefined) continue;
    if (!projects.has(task.project)) projects.set(task.project, { tasks: [], knowledge: [] });
    projects.get(task.project).tasks.push(task);
  }
  for (const note of notes) {
    if (!projects.has(note.project)) projects.set(note.project, { tasks: [], knowledge: [] });
    projects.get(note.project).knowledge.push(note);
  }
  check(projects.size <= MAX_PROJECTS, 'Snapshot exceeds the projectable project limit');

  return {
    tasks,
    byStatus,
    projects: new Map([...projects.entries()].sort((a, b) => compareIds(a[0], b[0]))),
    withheld,
    conflicts: Array.isArray(snapshot.conflicts) ? snapshot.conflicts.length : 0,
    slots: Number.isSafeInteger(snapshot.slots) && snapshot.slots >= 0 ? snapshot.slots : 0,
  };
}

const TITLE = Object.freeze({ todo: 'To do', doing: 'Doing', review: 'In review', done: 'Done' });

const table = (head, rows) => [
  '| ' + head.join(' | ') + ' |',
  '| ' + head.map(() => '---').join(' | ') + ' |',
  ...rows.map(cells => '| ' + cells.join(' | ') + ' |'),
];

function statusDocument(status, rows) {
  const body = [`# ${TITLE[status]}`, '', `Tasks: ${rows.length}`, ''];
  if (rows.length === 0) body.push('_No task is in this status._', '');
  else {
    body.push(...table(['Task', 'Project', 'Priority'], rows.map(task =>
      [reference(task), task.project ?? '—', task.priority ?? '—'])), '');
  }
  return render('status', status, body.join('\n'));
}

function projectDocument(slug, entry) {
  const knowledge = entry.knowledge.slice(0, MAX_KNOWLEDGE_PER_PROJECT);
  const body = [`# ${slug}`, '', `Tasks: ${entry.tasks.length}`,
    `Verified summaries: ${knowledge.length}`, '', '## Tasks', ''];
  if (entry.tasks.length === 0) body.push('_No task carries this project._', '');
  else {
    body.push(...table(['Task', 'Status', 'Priority'], entry.tasks.map(task =>
      [reference(task), task.status, task.priority ?? '—'])), '');
  }
  body.push('## Knowledge', '');
  if (knowledge.length === 0) body.push('_No verified summary is available._', '');
  else {
    for (const note of knowledge) {
      const scope = note.taskId === undefined ? '' : `${note.source}#${note.taskId} — `;
      body.push(`- ${scope}${note.summary}`);
    }
    body.push('');
    if (entry.knowledge.length > knowledge.length) {
      body.push(`Withheld over the per-project cap: ${entry.knowledge.length - knowledge.length}`, '');
    }
  }
  return render('project', slug, body.join('\n'));
}

function overviewDocument(projection) {
  const w = projection.withheld;
  const body = ['# Projection overview', '',
    'Projected from the committed task store. Counts only: withheld values are',
    'counted here and published nowhere.', '',
    ...table(['Measure', 'Count'], [
      ['Store slots', projection.slots],
      ['Projected tasks', projection.tasks.length],
      ...STATUSES.map(status => [TITLE[status], projection.byStatus.get(status).length]),
      ['Project views', projection.projects.size],
      ['Verified summaries', [...projection.projects.values()]
        .reduce((total, entry) => total + entry.knowledge.length, 0)],
      ['Conflicts retained in the store', projection.conflicts],
      ['Withheld: status', w.status],
      ['Withheld: priority', w.priority],
      ['Withheld: project', w.project],
      ['Withheld: summary', w.summary],
      ['Withheld: record', w.record],
    ]), ''];
  return render('overview', OVERVIEW, body.join('\n'));
}

// ── run ────────────────────────────────────────────────────────────────────

/**
 * Resolve and gate the two directories. The data root and its store must
 * already exist - openStore() would otherwise create a store, and a projection
 * must never be the thing that brings one into being - and the vault must be a
 * separate owner-only private directory that is not a git working tree.
 */
function resolvePaths(options) {
  check(plain(options), 'project() requires an options object');
  const { data, vault } = options;
  check(typeof data === 'string' && data.length > 0, '--data ROOT is required');
  check(typeof vault === 'string' && vault.length > 0, '--vault DIR is required');
  const root = resolve(data);
  const target = resolve(vault);
  check(target !== root && !target.startsWith(root + sep) && !root.startsWith(target + sep),
    '--vault must not overlap --data: ' + target);

  requireDirectory(root, 'the --data root');
  const store = join(root, 'store');
  requireDirectory(store, 'the store directory');

  requireDirectory(target, 'the --vault directory');
  // Checked here, before the generic gate, so the one requirement a user has to
  // act on is reported as itself rather than as "unsafe permissions".
  const stat = fs.lstatSync(target);
  check(stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700,
    'the --vault directory is not an owner-only 0700 directory (chmod 700 it): ' + target);
  check(privateEntry(target, true),
    'the --vault directory is not an owner-only 0700 directory: ' + target);
  // A projection that lands in a working tree can become a commit and then a
  // push; refuse the tree outright rather than trying to out-run a hook.
  for (const name of ['.git', '.gitmodules']) {
    check(fs.lstatSync(join(target, name), { throwIfNoEntry: false }) === undefined,
      'the --vault directory is a git working tree, refusing to project into it: ' + target);
  }
  return { root, store, target };
}

/**
 * Open the store and take one snapshot. Only the error code is forwarded: a
 * store message may embed a slot path, and a projection reports no store path.
 */
async function readSnapshot(store, loader) {
  // the import refusal. The specifier is never taken from the environment. It used to
  // fall back to `process.env.AIGENTRY_STORE_URL`, so anything that ran a
  // projection with that variable set imported — and therefore executed — the
  // module it named, inside the process holding the vault and store paths
  // (`data:` and `file:` are both accepted by Node ESM). The `loader`
  // parameter is the one seam, and it was always sufficient: a caller that
  // needs another store module passes it, and nothing a user's environment
  // says can choose code here.
  const url = loader ?? new URL('../tasks/store.mjs', import.meta.url).href;
  let openStore;
  try {
    ({ openStore } = typeof url === 'function' ? { openStore: url } : await import(url));
  } catch (error) {
    throw new Error('the task store module could not be loaded (' +
      (error?.code ?? 'import failed') + ')');
  }
  check(typeof openStore === 'function', 'the task store module does not export openStore()');
  try {
    return openStore(store).snapshot();
  } catch (error) {
    throw new Error('the store refused to open (' + (error?.code ?? 'read failed') + ')');
  }
}

/** Plan the full set of documents, then reconcile the two owned folders with it. */
function writeProjection(target, projection) {
  const files = { written: 0, unchanged: 0, removed: 0, guarded: 0, foreign: 0 };
  const refused = [];
  const relative = path => path.slice(target.length + 1).split(sep).join('/');

  const reconcile = (directory, documents) => {
    // The bound, stated where the read happens rather than inferred from the
    // caller: every directory reconciled here is the --vault root or a folder
    // inside it. True by construction today — the two call sites pass
    // `ownedDirectory(target, <constant>)`, which already refuses a symlinked
    // or non-private folder — and asserted so that a future caller cannot
    // widen the walk to a path the vault checks never saw.
    check(directory === target || directory.startsWith(target + sep),
      'A projection folder must be inside the --vault directory');
    for (const [name, content] of documents) {
      const outcome = writeFile(directory, name + '.md', content);
      files[outcome]++;
      if (outcome === 'guarded' || outcome === 'foreign') {
        refused.push({ file: relative(join(directory, name + '.md')), state: outcome });
      }
    }
    const keep = new Set(documents.map(([name]) => name + '.md'));
    for (const name of fs.readdirSync(directory).sort()) {
      // A crash between staging and rename leaves our own temporary behind; it
      // is ours by name and 0600 by construction, so clear it and move on.
      if (name.startsWith('.projection-')) {
        const stage = join(directory, name);
        const stat = fs.lstatSync(stage, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
          (stat.mode & 0o7777) === 0o600) fs.unlinkSync(stage);
        continue;
      }
      if (keep.has(name) || !name.endsWith('.md')) continue;
      const outcome = removeFile(directory, name);
      files[outcome]++;
      if (outcome === 'guarded' || outcome === 'foreign') {
        refused.push({ file: relative(join(directory, name)), state: outcome });
      }
    }
  };

  reconcile(ownedDirectory(target, STATUS_DIR), [
    ...STATUSES.map(status => [status, statusDocument(status, projection.byStatus.get(status))]),
    [OVERVIEW, overviewDocument(projection)],
  ]);
  reconcile(ownedDirectory(target, PROJECT_DIR),
    [...projection.projects.entries()].map(([slug, entry]) => [slug, projectDocument(slug, entry)]));

  return { files, refused };
}

/**
 * Project the store at `data`/store into `vault` once.
 *
 * Returns a receipt of counts and refusals. The receipt carries no task title,
 * no note body and no store path: ids are scoped references, refused files are
 * vault-relative, and everything withheld appears as a count.
 */
export async function project(options) {
  const { root, store, target } = resolvePaths(options);
  const projection = projectSnapshot(await readSnapshot(store, options.openStore));
  const { files, refused } = writeProjection(target, projection);
  return Object.freeze({
    schema: SCHEMA,
    data: root,
    vault: target,
    readOnlySource: true,
    slots: projection.slots,
    counts: Object.freeze({
      tasks: projection.tasks.length,
      byStatus: Object.freeze(Object.fromEntries(
        STATUSES.map(status => [status, projection.byStatus.get(status).length]))),
      projects: projection.projects.size,
      knowledge: [...projection.projects.values()]
        .reduce((total, entry) => total + entry.knowledge.length, 0),
      conflicts: projection.conflicts,
    }),
    withheld: Object.freeze({ ...projection.withheld }),
    files: Object.freeze({ ...files }),
    refused: Object.freeze(refused.map(entry => Object.freeze(entry))),
  });
}

/** The 5 minute refresh --watch opts into. */
export const REFRESH_MS = 5 * 60 * 1000;

/**
 * Project now, then again every 5 minutes in this process. Polling only: no
 * file watcher, no socket, no child process. A failed cycle is reported and the
 * next cycle still runs, because a transient refusal must not end the refresh;
 * cycles never overlap, since the next timer is armed only after one settles.
 * Every cycle projects whether or not a hook is listening: the hooks observe
 * the refresh, they do not gate it. Returns a handle whose stop() disarms the
 * timer.
 */
export function watch(options, hooks = {}) {
  const interval = Number.isSafeInteger(hooks.intervalMs) && hooks.intervalMs > 0
    ? hooks.intervalMs : REFRESH_MS;
  let timer = null;
  let stopped = false;
  const cycle = async () => {
    try {
      // The projection is awaited into a binding before any hook is consulted.
      // `hooks.onReceipt?.(await project(options))` would read as the same
      // thing, but an optional call short-circuits its whole argument list: with
      // no onReceipt hook the await never runs, so the refresh would poll
      // forever without projecting anything or reporting a single refusal.
      const receipt = await project(options);
      hooks.onReceipt?.(receipt);
    } catch (error) {
      hooks.onError?.(error);
    }
    if (!stopped) {
      // Not unref'd: the armed timer is what keeps a --watch process alive.
      timer = setTimeout(cycle, interval);
      hooks.onIdle?.();
    }
  };
  const started = cycle();
  return Object.freeze({
    started,
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  });
}

// ── CLI ────────────────────────────────────────────────────────────────────

const USAGE = `
  aigentry wiki projector (read-only projection into a private vault folder)

  Usage:
    node modules/knowledge/projector.mjs --data ROOT --vault DIR [--watch] [--json]

  Options:
    --data ROOT    data root; the task store must already exist at ROOT/store
    --vault DIR    an existing, separate, owner-only 0700 output folder
    --watch        keep running and re-project every 5 minutes
    --json         machine-readable receipt

  Writes Obsidian-compatible Markdown under DIR/70-Tasks/by-status and
  DIR/10-Projects/by-slug only. Reads the store with snapshot() and appends
  nothing to it. Projects task ids, statuses, project slugs, priorities and
  verified note summaries only; titles, note bodies, tags and unknown fields
  stay in the store and are reported as counts. Files are replaced atomically,
  byte-identical runs write nothing, and a projected file that was edited by
  hand - or any file that is not a projection - is never overwritten.

  Exit codes: 0 ok · 1 failed · 2 usage
`;

/** Accept `--flag value` and `--flag=value`; reject anything else. */
export function parseArgs(argv) {
  const options = { data: null, vault: null, watch: false, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--watch') options.watch = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--data' || arg === '--vault') {
      const value = argv[++index];
      if (value === undefined) return { error: `${arg} requires a directory` };
      options[arg.slice(2)] = value;
    } else if (arg.startsWith('--data=')) options.data = arg.slice('--data='.length);
    else if (arg.startsWith('--vault=')) options.vault = arg.slice('--vault='.length);
    else if (arg === '--help' || arg === '-h') return { help: true };
    else return { error: `unknown option ${arg}` };
  }
  if (options.data === null) return { error: '--data ROOT is required' };
  if (options.vault === null) return { error: '--vault DIR is required' };
  return { options };
}

const line = (label, value) => `  ${String(label).padEnd(22)}${value}\n`;

export function renderReceipt(receipt) {
  const c = receipt.counts;
  const w = receipt.withheld;
  const f = receipt.files;
  let out = '\n  aigentry projection — read-only, counts only\n\n' +
    line('store slots', receipt.slots) + line('projected tasks', c.tasks) +
    STATUSES.map(status => line('  ' + status, c.byStatus[status])).join('') +
    line('project views', c.projects) + line('verified summaries', c.knowledge) +
    line('conflicts in store', c.conflicts) + '\n' +
    line('files written', f.written) + line('files unchanged', f.unchanged) +
    line('files removed', f.removed) + line('files guarded', f.guarded) +
    line('files foreign', f.foreign) + '\n' +
    line('withheld status', w.status) + line('withheld priority', w.priority) +
    line('withheld project', w.project) + line('withheld summary', w.summary) +
    line('withheld record', w.record) + '\n';
  for (const entry of receipt.refused) {
    out += `  not overwritten (${entry.state}): ${entry.file}\n`;
  }
  return receipt.refused.length > 0 ? out + '\n' : out;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  if (parsed.error) {
    process.stderr.write(`  projector: ${parsed.error}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const { data, vault, watch: repeat, json } = parsed.options;
  const report = receipt => process.stdout.write(
    json ? JSON.stringify(receipt, null, 2) + '\n' : renderReceipt(receipt));

  if (!repeat) {
    try {
      report(await project({ data, vault }));
      return EXIT.OK;
    } catch (error) {
      process.stderr.write(`  projector: ${error?.message ?? error}\n`);
      return EXIT.FAILED;
    }
  }
  // --watch never resolves on its own: the refresh is the point of the verb.
  const handle = watch({ data, vault }, {
    onReceipt: report,
    onError: error => process.stderr.write(`  projector: ${error?.message ?? error}\n`),
  });
  await handle.started;
  return new Promise(() => {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`  projector: ${error?.message ?? error}\n`);
    process.exitCode = EXIT.FAILED;
  });
}
