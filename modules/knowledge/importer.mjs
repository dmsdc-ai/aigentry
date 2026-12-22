/**
 * modules/knowledge/importer.mjs — read a queue snapshot, project it onto the
 * shared contract and upsert it into the local task store. This is a bridge, not
 * a second task writer: it owns no state of its own, it writes through
 * openStore() only, and every record it creates is an ordinary contract record
 * that the existing surface can read, edit and conflict-resolve unchanged.
 *
 * IDEMPOTENT UPSERT, LOCAL EDITS PROTECTED. Each body this importer applies
 * carries a `knowledgeImport` marker holding the digest of the body it was
 * computed over. On the next run one of four things is true of a record:
 *
 *   no record yet                      -> create it (base 0)
 *   marker absent                      -> somebody else owns this record:
 *                                         PROTECTED, never overwritten
 *   marker present, digest mismatched  -> the row was edited locally since the
 *                                         last import: PROTECTED
 *   marker present, digest matched      -> safe to refresh; unchanged rows are
 *                                         not written at all
 *
 * So re-running the importer over an unchanged queue writes zero slots, and a
 * row a human has touched is reported as protected instead of being reverted.
 * Change ids are derived from the change itself, so an interrupted run that is
 * repeated re-presents the identical change and the store returns the committed
 * receipt (duplicate: true) rather than appending a second version.
 *
 * A stale base is never forced: if another writer committed between the
 * snapshot and the apply, the store records an immutable conflict slot and this
 * run reports `conflicted` for that record. Resolution is the surface's job
 * (POST /api/resolve), not the importer's.
 *
 * Note that the store refuses an id that is not already canonical rather than
 * rewriting it; this importer mirrors that and reports the row instead of
 * folding its id into an alias of a different record.
 */
import { join } from 'node:path';

import { openStore } from '../tasks/store.mjs';
// The one record-writing place in this product asks the engine when
// there is one, and keeps exactly its pre-engine behaviour when there is none.
// Which of the two it is, is decided by the resolver and nowhere else.
import { putRecord } from '../../runtime/adapter/records.mjs';
import { resolveEngine, PRESENT, ABSENT } from '../sync/engine-artifact.mjs';
import { readQueue } from './queue-read.mjs';
import { ensurePrivateDir, contains } from './staging.mjs';
import {
  SOURCE_FIELD, SOURCES, canonicalJson, changeIdFor, composeNote, projectRow,
  relatedLinks, splitMarker, markerMatches, withMarker,
} from './mapping.mjs';

export const STORE_DIRECTORY = 'store';

const recordKey = ({ source, kind, id }) => JSON.stringify([source, kind, id]);

/** The task store inside a validated private staging directory. */
export function openKnowledgeStore(data) {
  return openStore(join(ensurePrivateDir(data), STORE_DIRECTORY));
}

/**
 * Project a parsed queue into the records to upsert. Pure: no fs, no store.
 *
 * Two queue rows of one source that normalize to the same canonical id are
 * ambiguous. Identical projections collapse into one record (reported); rows
 * that disagree are both refused, because picking one would silently drop the
 * other. The same id in `current` and in `legacy` is NOT a collision: those are
 * separate namespaces and both records are kept, linked to each other.
 */
export function planImport(queue) {
  const skipped = [];
  const perSource = new Map(SOURCES.map(source => [source, new Map()]));

  for (const source of SOURCES) {
    const rows = queue[SOURCE_FIELD[source]];
    const accepted = perSource.get(source);
    for (const row of rows) {
      const projected = projectRow(row, source);
      if (!projected.ok) {
        skipped.push({ source, reason: projected.reason });
        continue;
      }
      const record = projected.record;
      const existing = accepted.get(record.id);
      if (existing === undefined) {
        accepted.set(record.id, record);
        continue;
      }
      if (existing === null) continue; // already refused as ambiguous
      if (canonicalJson(existing.fields) === canonicalJson(record.fields)) {
        skipped.push({ source, id: record.id, reason: 'duplicate-row-collapsed' });
        continue;
      }
      accepted.set(record.id, null);
      skipped.push({ source, id: record.id, reason: 'conflicting-duplicate-id' });
    }
  }

  // Links are projected only between ids that survived, so a link can never
  // point at a row this run refused.
  const index = new Map(SOURCES.map(source => [
    source,
    new Set([...perSource.get(source)].filter(([, record]) => record !== null).map(([id]) => id)),
  ]));

  const records = [];
  for (const source of SOURCES) {
    for (const [id, record] of perSource.get(source)) {
      if (record === null) continue;
      const links = relatedLinks(source, id, index);
      records.push({
        source,
        kind: record.kind,
        id,
        body: { ...record.fields, note: composeNote(source, id, links) },
        withheld: record.withheld,
        links,
      });
    }
  }
  records.sort((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
  skipped.sort((a, b) => a.source.localeCompare(b.source) ||
    String(a.id ?? '').localeCompare(String(b.id ?? '')) || a.reason.localeCompare(b.reason));
  return { records, skipped };
}

/**
 * Which write one engine state leads to (the engine-distribution unit, an earlier cut).
 *
 * `base` is the pre-engine write, byte for byte; `engine` goes through the
 * records adapter; `refuse` writes nothing and raises `engine_unusable`.
 *
 * `unsupported` — the package declares engines and carries none for this host
 * — takes the **base** write: nothing there is broken and nothing is missing,
 * and EngineDist-decision amendment 1 keeps every 0.2.0 answer on such a host.
 * `modules/sync/journal.mjs` already reads it that way; this is the same
 * reading in the one other place that asks.
 *
 * The table is closed: a state it does not know refuses rather than falling
 * through to a write. `'unsupported'` is written as a literal because the
 * matching export arrives with the owning unit's `engine-artifact.mjs`; when that
 * file lands this becomes the imported constant and nothing else moves.
 */
export function engineRouteFor(state) {
  if (state === ABSENT || state === 'unsupported') return 'base';
  if (state === PRESENT) return 'engine';
  return 'refuse';
}

/**
 * Upsert projected records into an open store. `dryRun` performs every
 * classification and writes nothing, so a run can be inspected before it
 * touches the store.
 */
export async function upsertRecords(store, records, { dryRun = false } = {}) {
  const heads = new Map(store.snapshot().records.map(record => [recordKey(record), record]));
  const outcomes = [];
  // Resolved once per run, and only when something would actually be written:
  // a dry run classifies and writes nothing, so it needs no engine and must not
  // be refused by one.
  let engine = null;

  for (const record of records) {
    const head = heads.get(recordKey(record));
    const base = head?.revision ?? 0;
    let body = record.body;

    if (head !== undefined) {
      const { rest, marker } = splitMarker(head.body);
      if (marker === undefined) {
        outcomes.push({ source: record.source, kind: record.kind, id: record.id, outcome: 'protected-foreign', revision: base });
        continue;
      }
      if (!markerMatches(marker, rest, record.source)) {
        outcomes.push({ source: record.source, kind: record.kind, id: record.id, outcome: 'protected-local-edit', revision: base });
        continue;
      }
      // Unknown fields that reached the record elsewhere are preserved; only the
      // fields this importer owns are refreshed.
      const next = { ...rest, ...record.body };
      if (canonicalJson(next) === canonicalJson(rest)) {
        outcomes.push({ source: record.source, kind: record.kind, id: record.id, outcome: 'unchanged', revision: base });
        continue;
      }
      body = next;
    }

    const applied = withMarker(body, record.source);
    const change = { source: record.source, kind: record.kind, id: record.id, base, body: applied };
    const outcome = head === undefined ? 'created' : 'updated';
    if (dryRun) {
      outcomes.push({
        source: record.source, kind: record.kind, id: record.id,
        outcome, revision: base + 1, planned: true,
      });
      continue;
    }
    // With no engine at the fixed path this is the write it always
    // was, byte for byte. With an engine there, the record goes through the
    // records adapter, which decides from the store's own observed facts and
    // performs the write through this same store only when the verdict allows
    // one; a verdict that allows no write never reaches `apply()`. Anything
    // else the resolver answers — something at that path that must not run, or
    // an engine that does not answer a probe — refuses here and writes nothing.
    engine ??= await resolveEngine();
    if (engineRouteFor(engine.state) === 'refuse') {
      // w3b. The message keeps its wording for the callers that already read
      // it; the code is what the user-facing boundary prints.
      const refusal = new Error(`knowledge importer: the local engine cannot be used (${engine.reason})`);
      refusal.code = 'engine_unusable';
      throw refusal;
    }
    const receipt = engineRouteFor(engine.state) === 'base'
      ? store.apply({ changeId: changeIdFor(change), ...change })
      : (await putRecord({
        directory: store.dir,
        artifact: engine.artifact,
        intent: 'fresh',
        change: { changeId: changeIdFor(change), ...change },
      })).receipt;
    outcomes.push({
      source: record.source,
      kind: record.kind,
      id: record.id,
      outcome: receipt.status === 'conflict' ? 'conflicted' : outcome,
      revision: receipt.revision,
      slot: receipt.slot,
      duplicate: receipt.duplicate,
    });
  }

  return outcomes;
}

const COUNTED = Object.freeze(['created', 'updated', 'unchanged', 'protected-foreign', 'protected-local-edit', 'conflicted']);

/**
 * Full run: read the queue, project it, upsert it, and report what happened.
 * The report carries ids, outcomes and refusal reasons only - never a title, a
 * body, a queue field or any refused text.
 */
export async function importQueue({ queue, data, dryRun = false }) {
  const root = ensurePrivateDir(data);
  if (contains(root, queue)) {
    throw new Error('knowledge importer: the queue file must live outside the private data directory');
  }
  const parsed = readQueue(queue);
  const { records, skipped } = planImport(parsed);
  const store = openStore(join(root, STORE_DIRECTORY));
  const outcomes = await upsertRecords(store, records, { dryRun });

  const counts = Object.fromEntries(COUNTED.map(name => [name, 0]));
  for (const row of outcomes) counts[row.outcome] = (counts[row.outcome] ?? 0) + 1;

  return {
    schemaVersion: 1,
    dryRun,
    queue: { path: queue, tasks: parsed.tasks.length, completed: parsed.completed.length },
    store: store.dir,
    counts: {
      scanned: parsed.tasks.length + parsed.completed.length,
      mapped: records.length,
      skipped: skipped.length,
      withheld: records.filter(record => record.withheld.length > 0).length,
      ...counts,
    },
    records: outcomes,
    skipped,
    // Which labels the privacy filter refused, per record. The refused text
    // itself is never reported.
    withheld: records
      .filter(record => record.withheld.length > 0)
      .map(({ source, id, withheld }) => ({ source, id, fields: withheld })),
  };
}
