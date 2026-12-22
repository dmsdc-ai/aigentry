/**
 * modules/knowledge/mapping.mjs — the stable canonical mapping from one queue
 * row to one record of the shared contract, and nothing else. Pure: no fs, no
 * clock, no randomness, so the same queue always projects to the same bodies and
 * the same deterministic change ids.
 *
 * Record shape (shared contract, exact):
 *   task body  { title, project, status, priority, note }
 *     status   'todo' | 'doing' | 'review' | 'done'
 *     priority 'high' | 'mid'  | 'low'
 *   note body  { title, project, body, tags, taskId? }
 * Unknown fields already present on a record are preserved by the upsert, never
 * rewritten here.
 *
 * READ ALLOWLIST. Only these queue keys are ever read:
 *   id        id | task_id | taskId          (aliases must agree)
 *   title     title | name                   (aliases must agree, filtered)
 *   status    status | state                 (aliases must agree, mapped)
 *   priority  priority                       (mapped)
 *   project   project                        (filtered)
 * Descriptions, notes, bodies, reports, logs, comments, owners, assignees,
 * paths, URLs, timestamps and every other field - known or unknown - are not
 * read, so they cannot be copied, hashed or inferred from. The `note` field of a
 * stored task is composed here from structural facts only (source, canonical id
 * and projected links), never from queue prose.
 *
 * IDENTIFIERS. normalizeRecordId mirrors modules/tasks/store.mjs exactly and is
 * deliberately no laxer: a leading '#' is dropped from a queue number and a
 * numeric id is rendered as its shortest decimal string; nothing else is
 * rewritten. An id that is not already canonical (e.g. `SYC-05-POC`) is refused
 * rather than case folded, because folding it would silently alias a different
 * record. Numbers in the current and the legacy queue are separate namespaces,
 * so #12 in both is two records and neither is renumbered.
 */
import { createHash } from 'node:crypto';

import { safeTitle, safeLabel, MAX_LABEL_CHARS } from './privacy.mjs';

/** Queue arrays, in the fixed order they are imported. */
export const SOURCE_FIELD = Object.freeze({ current: 'tasks', legacy: 'completed' });
export const SOURCES = Object.freeze(['current', 'legacy']);

export const STATUSES = Object.freeze(['todo', 'doing', 'review', 'done']);
export const PRIORITIES = Object.freeze(['high', 'mid', 'low']);

/** Task fields this importer owns. Everything else on a record is left alone. */
export const TASK_FIELDS = Object.freeze(['title', 'project', 'status', 'priority', 'note']);

/** Provenance marker. Its presence and digest are what protect local edits. */
export const MARKER = 'knowledgeImport';
export const MARKER_VERSION = 1;
export const ORIGIN = 'queue-import';

const NUMERIC_ID = /^(?:0|[1-9]\d{0,15})(?:\.(?:0|[1-9]\d{0,15})){0,3}$/;
const SLUG_ID = /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_CHARS = 64;

/** Longest unambiguous mapping first; an unrecognised status is never guessed. */
const STATUS_MAP = new Map(Object.entries({
  todo: 'todo', 'to-do': 'todo', 'to_do': 'todo', 'to do': 'todo', new: 'todo',
  open: 'todo', pending: 'todo', queued: 'todo', backlog: 'todo', planned: 'todo',
  ready: 'todo', blocked: 'todo', hold: 'todo', on_hold: 'todo', 'on-hold': 'todo',
  'on hold': 'todo', paused: 'todo', deferred: 'todo',
  delegated: 'todo', 'blocked-by-observation': 'todo', unknown: 'todo',
  doing: 'doing', wip: 'doing', active: 'doing', running: 'doing', started: 'doing',
  in_progress: 'doing', 'in-progress': 'doing', inprogress: 'doing', 'in progress': 'doing',
  review: 'review', in_review: 'review', 'in-review': 'review', 'in review': 'review',
  reviewing: 'review', 'awaiting-user': 'review', awaiting_user: 'review',
  'awaiting user': 'review', 'awaiting-review': 'review', 'awaiting review': 'review',
  reported: 'review', verify: 'review', verifying: 'review', qa: 'review',
  // Terminal but unsuccessful: a human has to look at it, so it is not 'done'.
  failed: 'review', failure: 'review', error: 'review',
  done: 'done', complete: 'done', completed: 'done', closed: 'done', finished: 'done',
  resolved: 'done', cancelled: 'done', canceled: 'done', archived: 'done',
}));

const PRIORITY_MAP = new Map(Object.entries({
  high: 'high', highest: 'high', urgent: 'high', critical: 'high', blocker: 'high',
  p0: 'high', p1: 'high',
  mid: 'mid', middle: 'mid', medium: 'mid', normal: 'mid', default: 'mid', p2: 'mid',
  low: 'low', lowest: 'low', minor: 'low', trivial: 'low', nice: 'low', p3: 'low', p4: 'low',
}));

/** Defaults when the queue says nothing, or says something this build refuses to guess. */
export const DEFAULT_STATUS = 'todo';
export const DEFAULT_PRIORITY = 'mid';

const ID_KEYS = Object.freeze(['id', 'task_id', 'taskId']);
const TITLE_KEYS = Object.freeze(['title', 'name']);
const STATUS_KEYS = Object.freeze(['status', 'state']);
const PRIORITY_KEYS = Object.freeze(['priority']);
const PROJECT_KEYS = Object.freeze(['project']);

const sha256 = value => createHash('sha256').update(value).digest('hex');

const isPlainObject = value => Boolean(value) && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Deterministic JSON with sorted keys, for digests only. */
export function canonicalJson(value, depth = 0) {
  if (depth > 32) throw new Error('knowledge mapping: value nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('knowledge mapping: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
  }
  if (!isPlainObject(value)) throw new Error('knowledge mapping: value is not plain JSON data');
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (item === undefined) continue;
    parts.push(JSON.stringify(key) + ':' + canonicalJson(item, depth + 1));
  }
  return '{' + parts.join(',') + '}';
}

/** True only for an id already in the store's canonical form. */
export const isCanonicalId = id =>
  typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_CHARS &&
  (NUMERIC_ID.test(id) || SLUG_ID.test(id));

/**
 * Canonical record id, or null when the value must be refused. Mirrors
 * store.mjs normalizeId(); refuses instead of throwing so the importer can
 * report the row rather than abort the run.
 */
export function normalizeRecordId(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || Object.is(value, -0)) return null;
    const rendered = String(value);
    return NUMERIC_ID.test(rendered) ? rendered : null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_CHARS) return null;
  const bare = value.startsWith('#') && NUMERIC_ID.test(value.slice(1)) ? value.slice(1) : value;
  return isCanonicalId(bare) ? bare : null;
}

/**
 * One value for a group of aliases. Present aliases must agree after
 * canonicalization; disagreement is ambiguity, not something to pick from.
 */
function agreedAlias(row, keys, canonicalize = value => value) {
  const values = keys
    .filter(key => Object.hasOwn(row, key) && row[key] !== null && row[key] !== undefined)
    .map(key => canonicalize(row[key]));
  if (values.length === 0) return { ok: true, value: undefined };
  if (values.some(value => !Object.is(value, values[0]))) return { ok: false, value: undefined };
  return { ok: true, value: values[0] };
}

const lowerToken = value => typeof value === 'string' ? value.trim().toLowerCase() : value;

/** Projected status/priority: an unmapped token falls back, it is never inferred from prose. */
export function mapStatus(value) {
  if (value === undefined) return DEFAULT_STATUS;
  return STATUS_MAP.get(lowerToken(value)) ?? DEFAULT_STATUS;
}

export function mapPriority(value) {
  if (value === undefined) return DEFAULT_PRIORITY;
  return PRIORITY_MAP.get(lowerToken(value)) ?? DEFAULT_PRIORITY;
}

/**
 * Project one queue row onto the shared contract. Returns
 * `{ ok: true, record }` with `record.fields` lacking `note` (the note needs the
 * whole import set, see composeNote), or `{ ok: false, reason }`.
 *
 * `record.withheld` lists the labels that were refused by the privacy filter, so
 * the run can be reported honestly without re-publishing the refused text.
 */
export function projectRow(row, source) {
  if (!SOURCES.includes(source)) return { ok: false, reason: 'unknown-source' };
  if (!isPlainObject(row)) return { ok: false, reason: 'row-not-an-object' };

  const rawId = agreedAlias(row, ID_KEYS, value => {
    const id = normalizeRecordId(value);
    return id === null ? '\u0000invalid' : id;
  });
  if (!rawId.ok) return { ok: false, reason: 'id-aliases-disagree' };
  if (rawId.value === undefined) return { ok: false, reason: 'missing-id' };
  if (rawId.value === '\u0000invalid') return { ok: false, reason: 'non-canonical-id' };
  const id = rawId.value;

  const title = agreedAlias(row, TITLE_KEYS);
  const status = agreedAlias(row, STATUS_KEYS, lowerToken);
  const priority = agreedAlias(row, PRIORITY_KEYS, lowerToken);
  const project = agreedAlias(row, PROJECT_KEYS);
  if (!title.ok) return { ok: false, reason: 'title-aliases-disagree' };
  if (!status.ok) return { ok: false, reason: 'status-aliases-disagree' };
  if (!project.ok) return { ok: false, reason: 'project-aliases-disagree' };

  const withheld = [];
  let safe = title.value === undefined ? null : safeTitle(title.value);
  if (title.value !== undefined && safe === null) withheld.push('title');
  // A withheld title still identifies its row: '#12' is derived from the
  // canonical id alone and discloses nothing from the queue.
  if (safe === null) safe = '#' + id;

  let projectLabel = project.value === undefined ? null : safeLabel(project.value);
  if (project.value !== undefined && projectLabel === null) withheld.push('project');

  return {
    ok: true,
    record: {
      source,
      kind: 'task',
      id,
      fields: {
        title: safe,
        project: projectLabel ?? '',
        status: source === 'legacy' && !STATUS_KEYS.some(key => Object.hasOwn(row, key))
          ? 'done'
          : mapStatus(status.value),
        priority: mapPriority(priority.value),
      },
      withheld,
    },
  };
}

/**
 * Links this importer is willing to project: they are derived from canonical
 * ids that are present in this very import set, never from queue text, so they
 * cannot carry a payload and cannot point outside the imported records.
 *
 *   same id in the other namespace   -> the duplicate that must stay separate
 *   dotted parent / direct children  -> 642.2 <-> 642
 */
export function relatedLinks(source, id, index, limit = 8) {
  const links = new Set();
  const other = source === 'current' ? 'legacy' : 'current';
  if (index.get(other)?.has(id)) links.add(`[[${other}:${id}]]`);
  if (NUMERIC_ID.test(id)) {
    const parent = id.slice(0, id.lastIndexOf('.'));
    if (id.includes('.') && index.get(source)?.has(parent)) links.add(`[[${source}:${parent}]]`);
    for (const candidate of index.get(source) ?? []) {
      if (candidate.startsWith(id + '.') && !candidate.slice(id.length + 1).includes('.')) {
        links.add(`[[${source}:${candidate}]]`);
      }
    }
  }
  return [...links].sort().slice(0, limit);
}

/** The stored `note` of an imported task: structural provenance plus links. */
export function composeNote(source, id, links) {
  const head = `Imported from the ${source} queue as ${id}. Source text is not copied.`;
  return links.length === 0 ? head : `${head} Related: ${links.join(' ')}`;
}

/** The marker, and the body it was computed over, as stored. */
export function markerFor(body, source) {
  return {
    version: MARKER_VERSION,
    origin: ORIGIN,
    source,
    digest: sha256(canonicalJson(body)),
  };
}

/** Split a stored body into the record proper and this importer's marker. */
export function splitMarker(body) {
  if (!isPlainObject(body)) throw new Error('knowledge mapping: body is not a plain object');
  const rest = {};
  for (const key of Object.keys(body)) {
    if (key !== MARKER) rest[key] = body[key];
  }
  return { rest, marker: Object.hasOwn(body, MARKER) ? body[MARKER] : undefined };
}

/** True when `marker` is this importer's own marker for exactly `rest`. */
export function markerMatches(marker, rest, source) {
  return isPlainObject(marker) && marker.version === MARKER_VERSION && marker.origin === ORIGIN &&
    marker.source === source && typeof marker.digest === 'string' &&
    marker.digest === sha256(canonicalJson(rest));
}

/** A body ready to be applied: the record fields plus a fresh marker. */
export function withMarker(rest, source) {
  return { ...rest, [MARKER]: markerFor(rest, source) };
}

/**
 * Deterministic change id. The store is idempotent per changeId for an
 * identical change, so an interrupted run that is repeated re-presents the very
 * same id and gets the committed receipt back instead of writing a second slot.
 * A random id would turn every retry into a duplicate record version.
 */
export function changeIdFor({ source, kind, id, base, body }) {
  const key = canonicalJson([source, kind, id, base, body]);
  return 'ki-' + sha256(key).slice(0, 40);
}

/** A note id for a per-project work-context record, or null if unsafe to build. */
export function workContextId(project) {
  if (typeof project !== 'string' || project.length === 0 || project.length > MAX_LABEL_CHARS) return null;
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(project)) return null;
  const id = 'work-context-' + project.toLowerCase();
  return isCanonicalId(id) ? id : null;
}
