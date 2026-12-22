/**
 * modules/knowledge/context.mjs — work-context memory: restore the approved work
 * summaries for one project into local private staging, project safe wiki links
 * over them, and refresh the staged copy atomically.
 *
 * WHERE THE CONTEXT COMES FROM. This module never reads a vault, a repository, a
 * chat log or a notes tree. It calls a loader supplied by the caller - in
 * practice the controller's approved wrapper, whose single job is to return the
 * allowlisted, verified, non-revoked, non-expired work decisions for one
 * project from a pinned and hash-checked index. The wrapper is the authority on
 * what is approved; this module re-validates everything it returns anyway
 * (shape, id, revision, date, source, and the prose filter in privacy.mjs) and
 * refuses the whole context on any violation. An unverified or unavailable
 * loader yields no context, never a weaker one.
 *
 * WHAT IS STORED. `<data>/work-context.json`, mode 0600 inside the 0700 staging
 * directory, replaced by atomic rename (staging.mjs refreshJson). Optionally one
 * contract note record per project, so the existing surface can display the same
 * approved summaries without a second writer. Nothing else, nowhere else.
 *
 * WIKI LINKS. `[[decision:d0002]]` is built from a validated decision id and
 * nothing else, so a link can never carry text from the index, and
 * `[[current:12]]` style task links are built in mapping.mjs from canonical
 * record ids. No link is ever parsed out of prose.
 */
import * as fs from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { safeText, safeLabel } from './privacy.mjs';
import { ensurePrivateDir, refreshJson, readJson } from './staging.mjs';
import { workContextId } from './mapping.mjs';
import { upsertRecords } from './importer.mjs';

export const CONTEXT_FILE = 'work-context.json';
export const CONTEXT_VERSION = 1;
export const MAX_DECISIONS = 12;
export const CONTEXT_TAGS = 'work-context,approved';

/** The only export name this module will call on a supplied loader module. */
export const LOADER_EXPORT = 'loadKnowledgeTurn';

const DECISION_FIELDS = Object.freeze(['id', 'revision', 'date', 'project', 'source', 'summary']);

function reject(detail) {
  // The detail names the failing rule, never the rejected content.
  throw new Error('knowledge context: rejected (' + detail + ')');
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // Date.parse first: an out-of-range day such as 2026-13-01 yields NaN, and a
  // Date built from NaN throws on toISOString().
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Re-validate a loaded context against this module's own rules. */
function validateContext(context, project) {
  if (!isPlainObject(context)) reject('shape');
  const keys = Object.keys(context).sort().join(',');
  if (keys !== 'decisions,project,version') reject('shape');
  if (context.version !== CONTEXT_VERSION) reject('version');
  if (safeLabel(context.project) !== context.project) reject('project');
  if (project !== undefined && context.project !== project) reject('project-mismatch');
  if (!Array.isArray(context.decisions) || context.decisions.length === 0 ||
    context.decisions.length > MAX_DECISIONS) reject('decisions');

  const seen = new Set();
  const decisions = context.decisions.map(row => {
    if (!isPlainObject(row)) reject('decision-shape');
    if (Object.keys(row).sort().join(',') !== [...DECISION_FIELDS].sort().join(',')) reject('decision-shape');
    if (typeof row.id !== 'string' || !/^d[0-9]{4}$/.test(row.id)) reject('decision-id');
    if (seen.has(row.id)) reject('decision-duplicate');
    seen.add(row.id);
    if (!Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision > 9999) reject('decision-revision');
    if (!validDate(row.date)) reject('decision-date');
    if (row.project !== 'common' && row.project !== context.project) reject('decision-project');
    if (typeof row.source !== 'string' || !/^(?:plan-v2|decision-[0-9]{4})$/.test(row.source)) reject('decision-source');
    // The prose filter is applied again here: an approved summary that would not
    // pass it is not stored, even though the loader accepted it.
    if (safeText(row.summary) !== row.summary) reject('decision-summary');
    return Object.fromEntries(DECISION_FIELDS.map(field => [field, row[field]]));
  });

  decisions.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
  return { version: CONTEXT_VERSION, project: context.project, decisions };
}

/** Validated context plus the wiki links projected over it. */
export function projectContext(context, project) {
  const validated = validateContext(context, project);
  const decisions = validated.decisions.map(row => ({ ...row, link: `[[decision:${row.id}]]` }));
  return {
    version: CONTEXT_VERSION,
    project: validated.project,
    decisions,
    links: decisions.map(row => row.link),
  };
}

/** The staged projection, read back as the context it was projected from. */
function unproject(stored) {
  if (!isPlainObject(stored)) reject('stored-shape');
  if (Object.keys(stored).sort().join(',') !== 'decisions,links,project,version') reject('stored-shape');
  if (!Array.isArray(stored.decisions)) reject('stored-decisions');
  const decisions = stored.decisions.map(row => {
    if (!isPlainObject(row)) reject('stored-decision');
    if (Object.keys(row).sort().join(',') !== [...DECISION_FIELDS, 'link'].sort().join(',')) reject('stored-decision');
    return Object.fromEntries(DECISION_FIELDS.map(field => [field, row[field]]));
  });
  return { version: stored.version, project: stored.project, decisions };
}

/** One contract note record carrying the approved summaries for the surface. */
export function contextNoteRecord(projected) {
  const id = workContextId(projected.project);
  if (id === null) reject('project-id');
  const lines = projected.decisions.map(row =>
    `${row.id} r${row.revision} ${row.date} ${row.project} ${row.source} ${row.link} - ${row.summary}`);
  return {
    source: 'current',
    kind: 'note',
    id,
    withheld: [],
    links: projected.links,
    body: {
      title: 'Work context',
      project: projected.project,
      body: lines.join('\n'),
      tags: CONTEXT_TAGS,
    },
  };
}

/**
 * Resolve the supplied loader module. The path must be absolute, its own
 * realpath, a regular owner-owned file that is not group or world writable, and
 * it must export exactly the allowlisted entry point. Anything else is refused
 * rather than imported: this is the one place where code outside this module is
 * loaded, so it is gated before the import, not after.
 */
export async function resolveLoader(modulePath) {
  if (typeof modulePath !== 'string' || !isAbsolute(modulePath)) reject('loader-path');
  const file = resolve(modulePath);
  if (!/\.m?js$/.test(file)) reject('loader-extension');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) reject('loader-not-a-file');
  if (stat.uid !== process.getuid()) reject('loader-owner');
  if (stat.mode & 0o022) reject('loader-writable');
  if (fs.realpathSync.native(file) !== file) reject('loader-symlink');
  const module = await import(pathToFileURL(file).href);
  if (typeof module[LOADER_EXPORT] !== 'function') reject('loader-export');
  return project => module[LOADER_EXPORT](project);
}

/**
 * Refresh the staged work context for one project. `load` is the validated
 * loader; `store` is optional and, when given, receives one note record through
 * the same protected upsert path the queue importer uses.
 */
export async function refreshWorkContext({ data, project, load, store = null }) {
  if (typeof load !== 'function') reject('loader');
  const root = ensurePrivateDir(data);
  const projected = projectContext(load(project), project);
  const written = refreshJson(root, CONTEXT_FILE, projected);
  const outcomes = store === null ? [] : await upsertRecords(store, [contextNoteRecord(projected)]);
  return {
    schemaVersion: 1,
    project: projected.project,
    file: written.file,
    bytes: written.bytes,
    decisions: projected.decisions.map(({ id, revision, date, project: scope, source, link }) =>
      ({ id, revision, date, project: scope, source, link })),
    links: projected.links,
    records: outcomes,
  };
}

/**
 * Restore the staged work context. Returns undefined when nothing has been
 * staged yet; a staged file that no longer validates is refused, not repaired.
 */
export function restoreWorkContext(data) {
  const root = ensurePrivateDir(data);
  const stored = readJson(root, CONTEXT_FILE);
  if (stored === undefined) return undefined;
  const base = unproject(stored);
  return projectContext(base, base.project);
}
