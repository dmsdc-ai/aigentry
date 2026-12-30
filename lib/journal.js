'use strict';

// `aigentry sync --store DIR` and `aigentry devices --store DIR` — read-only aggregate
// summaries of a scoped coordinator journal.
//
// They print counts only — never a body, a proof, a path, a device id or anything
// credential-like — and fail closed (exit 1) when the journal is unavailable, shared with
// real task data, or of a layout this CLI does not recognise. Nothing is created: the
// directory must already exist (checked with lstat first, then opened in the mode that never
// creates one), and only a pure read is called on the store.
//
// The ESM units under modules/ and runtime/ are imported when the verb runs, never at
// require time.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { EXIT } = require('./registry');

const META_ROOT = path.resolve(__dirname, '..');
// Written as whole literal path.join() calls, not through a helper taking parts: the packed
// tarball is rehearsed by test/pack-closure.test.js, which reads these package-local paths
// statically. A path assembled at run time is a file the rehearsal cannot see.
const MODULE_URL = Object.freeze({
  store: pathToFileURL(path.join(META_ROOT, 'modules', 'tasks', 'store.mjs')).href,
  journal: pathToFileURL(path.join(META_ROOT, 'modules', 'sync', 'journal.mjs')).href,
  engineArtifact: pathToFileURL(path.join(META_ROOT, 'modules', 'sync', 'engine-artifact.mjs')).href,
  storeAdapter: pathToFileURL(path.join(META_ROOT, 'runtime', 'adapter', 'store.mjs')).href
});

/**
 * A refusal carrying a reason that is safe to print: reasons never embed a path,
 * a record body, a proof, an id or anything credential-like.
 */
class JournalUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'JournalUnavailable';
    this.reason = reason;
  }
}

/**
 * `doc.version` written by the replica coordinator. The journal module publishes the record
 * key and the body layout (JOURNAL_RECORD) but not this, so it stays here.
 */
const JOURNAL_DOC_VERSION = 2;

/**
 * The one record key and body layout a scoped coordinator journal is allowed to own,
 * imported from the journal module that mints them rather than copied.
 * @returns {Promise<{source:string, kind:string, id:string, layout:number}>}
 */
async function journalRecordKey() {
  let JOURNAL_RECORD;
  try {
    ({ JOURNAL_RECORD } = await import(MODULE_URL.journal));
  } catch (error) {
    throw new JournalUnavailable(`the journal module could not be loaded (${(error && error.code) || 'import failed'})`);
  }
  if (!JOURNAL_RECORD || typeof JOURNAL_RECORD !== 'object' || !Number.isInteger(JOURNAL_RECORD.layout)) {
    throw new JournalUnavailable('the journal module does not publish its record key');
  }
  return JOURNAL_RECORD;
}

/**
 * Fail closed with a plain reason before the store is opened: the directory must exist, be a
 * real directory and not be a symlink.
 */
function assertStoreDirectory(dir) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new JournalUnavailable('no --store directory was given');
  }
  // `throwIfNoEntry: false` suppresses "absent", not "refused": lstat still throws when a
  // directory above this path is not searchable. Only the error code is forwarded — the
  // message would carry the resolved path, and this verb prints no path at all.
  let stat;
  try {
    stat = fs.lstatSync(path.resolve(dir), { throwIfNoEntry: false });
  } catch (error) {
    throw new JournalUnavailable(`the --store directory could not be examined (${(error && error.code) || 'lstat failed'})`);
  }
  if (!stat) throw new JournalUnavailable('the --store directory does not exist (not created by this read-only verb)');
  if (stat.isSymbolicLink()) throw new JournalUnavailable('the --store directory is a symlink');
  if (!stat.isDirectory()) throw new JournalUnavailable('the --store path is not a directory');
}

function countMap(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a map)`);
  }
  return Object.keys(value).length;
}

function countList(value, what) {
  if (!Array.isArray(value)) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a list)`);
  }
  return value.length;
}

function countNumber(value, what) {
  if (!Number.isInteger(value) || value < 0) {
    throw new JournalUnavailable(`unrecognized journal document (${what} is not a count)`);
  }
  return value;
}

/**
 * Read the scoped journal and return its document plus store-level counts.
 * Pure read: no slot is appended and nothing in the store is modified.
 */
async function readJournal(dir) {
  assertStoreDirectory(dir);
  const RECORD = await journalRecordKey();
  const isJournalRecord = (r) => r.source === RECORD.source && r.kind === RECORD.kind && r.id === RECORD.id;

  let openStore;
  try {
    ({ openStore } = await import(MODULE_URL.store));
  } catch (error) {
    throw new JournalUnavailable(`the task store module could not be loaded (${(error && error.code) || 'import failed'})`);
  }
  if (typeof openStore !== 'function') {
    throw new JournalUnavailable('the task store module does not export openStore()');
  }

  let snapshot;
  try {
    // With no engine at the fixed path this is a pure read of the store. With an engine
    // there, the read goes through the store adapter's verified read, so a summary is never
    // reported from a store no engine ever read; something at that path that is not a
    // usable engine is a refusal to open, not a quiet fall back to reading it here.
    const { resolveEngine } = await import(MODULE_URL.engineArtifact);
    const engine = await resolveEngine(META_ROOT);
    if (engine.state === 'unusable') {
      throw new JournalUnavailable(`the local engine cannot be used (${engine.reason})`);
    }
    if (engine.state === 'absent') {
      snapshot = openStore(path.resolve(dir), { openMode: 'existing' }).snapshot();
    } else {
      const { readVerifiedStore } = await import(MODULE_URL.storeAdapter);
      ({ snapshot } = await readVerifiedStore({ directory: path.resolve(dir), artifact: engine.artifact }));
    }
  } catch (error) {
    if (error instanceof JournalUnavailable) throw error;
    // Only the error code is forwarded, never store.mjs's message: a message may embed the
    // resolved store path (or a slot file inside it), and this verb prints no path at all.
    throw new JournalUnavailable(`the journal refused to open (${(error && error.code) || 'read failed'})`);
  }
  if (!snapshot || !Array.isArray(snapshot.records)) {
    throw new JournalUnavailable('the journal returned an unrecognized snapshot');
  }

  const foreign = snapshot.records.filter((r) => !isJournalRecord(r)).length;
  if (foreign > 0) {
    throw new JournalUnavailable(`the directory is not a scoped journal (${foreign} foreign record(s))`);
  }
  const record = snapshot.records.find(isJournalRecord);
  if (!record) throw new JournalUnavailable('the directory holds no coordinator journal record');

  const body = record.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.layout !== RECORD.layout) {
    throw new JournalUnavailable('unrecognized journal layout');
  }
  const doc = body.doc;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new JournalUnavailable('unrecognized journal layout');
  }
  if (body.seq !== doc.seq) {
    throw new JournalUnavailable('the journal record disagrees with its document seq');
  }
  if (doc.version !== JOURNAL_DOC_VERSION) {
    throw new JournalUnavailable('unrecognized journal document version');
  }

  return {
    doc,
    layout: RECORD.layout,
    seq: countNumber(doc.seq, 'seq'),
    slots: countNumber(snapshot.slots, 'slots'),
    revision: countNumber(record.revision, 'revision')
  };
}

/** `sync --store DIR`: aggregate counts of the journalled coordinator state. */
function syncSummary(journal) {
  const doc = journal.doc;
  return {
    schema: 'aigentry.sync/v1',
    readOnly: true,
    journal: { layout: journal.layout, documentVersion: doc.version, seq: journal.seq, revision: journal.revision, slots: journal.slots },
    counts: {
      entities: countMap(doc.entities, 'entities'),
      changes: countMap(doc.changes, 'changes'),
      conflicts: countList(doc.conflicts, 'conflicts'),
      pending: countList(doc.pending, 'pending'),
      held: countList(doc.held, 'held'),
      quarantine: countList(doc.quarantine, 'quarantine'),
      recoveries: countList(doc.recoveries, 'recoveries'),
      refusalsDropped: countNumber(doc.refusalsDropped, 'refusalsDropped')
    }
  };
}

/** `devices --store DIR`: aggregate admission counts. Device ids are never printed. */
function devicesSummary(journal) {
  const doc = journal.doc;
  countMap(doc.devices, 'devices');
  const counts = { total: 0, approved: 0, revoked: 0, quarantined: 0, other: 0 };
  const bySource = { current: 0, legacy: 0, other: 0 };
  for (const key of Object.keys(doc.devices)) {
    const device = doc.devices[key];
    if (!device || typeof device !== 'object' || Array.isArray(device)) {
      throw new JournalUnavailable('unrecognized journal document (device record is not an object)');
    }
    counts.total += 1;
    if (device.status === 'approved') counts.approved += 1;
    else if (device.status === 'revoked') counts.revoked += 1;
    else counts.other += 1;
    if (device.quarantined === true) counts.quarantined += 1;
    if (device.source === 'current' || device.source === 'legacy') bySource[device.source] += 1;
    else bySource.other += 1;
  }
  return {
    schema: 'aigentry.devices/v1',
    readOnly: true,
    journal: { layout: journal.layout, documentVersion: doc.version, seq: journal.seq, revision: journal.revision },
    counts,
    bySource,
    queued: { pending: countList(doc.pending, 'pending'), held: countList(doc.held, 'held') }
  };
}

const row = (label, value) => `  ${String(label).padEnd(18)}${value}\n`;

function renderSync(summary) {
  const c = summary.counts;
  const j = summary.journal;
  return '\n  aigentry sync — journal summary (read-only, counts only)\n\n'
    + row('journal layout', j.layout) + row('document version', j.documentVersion)
    + row('sequence', j.seq) + row('record revision', j.revision) + row('store slots', j.slots) + '\n'
    + row('entities', c.entities) + row('changes', c.changes) + row('conflicts', c.conflicts)
    + row('pending edits', c.pending) + row('held edits', c.held)
    + row('quarantine events', c.quarantine) + row('recoveries', c.recoveries)
    + row('refusals dropped', c.refusalsDropped) + '\n';
}

function renderDevices(summary) {
  const c = summary.counts;
  const s = summary.bySource;
  return '\n  aigentry devices — journal summary (read-only, counts only)\n\n'
    + row('devices', c.total) + row('approved', c.approved) + row('revoked', c.revoked)
    + row('quarantined', c.quarantined) + row('other status', c.other) + '\n'
    + row('source current', s.current) + row('source legacy', s.legacy) + row('source other', s.other) + '\n'
    + row('pending edits', summary.queued.pending) + row('held edits', summary.queued.held) + '\n';
}

/** The argv grammar of both verbs: `--store DIR` / `--store=DIR` / `--json`. */
function parseJournalArgs(cmd, rest) {
  let json = false;
  let store = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') json = true;
    else if (a === '--store') {
      store = rest[++i];
      if (store === undefined) return { usage: `--store requires a directory` };
    } else if (a.startsWith('--store=')) store = a.slice('--store='.length);
    // Named only when it looks like an option: anything else could be a path.
    else return { usage: /^--?[A-Za-z][A-Za-z-]*$/.test(a) ? `unknown option ${a}` : 'unknown option' };
  }
  if (store === null) return { usage: '--store DIR is required' };
  return { store, json };
}

/** Report a refusal the same way in both output modes. Exit 1: these verbs fail closed. */
function unavailable(rt, cmd, reason, json) {
  if (json) {
    rt.out(JSON.stringify({ schema: `aigentry.${cmd}/v1`, readOnly: true, state: 'unavailable', reason }, null, 2) + '\n');
  } else {
    rt.err(`  aigentry ${cmd}: journal unavailable — ${reason}\n`);
  }
  return EXIT.FAILED;
}

/** Shared driver for the two read-only journal verbs. Exit 0 ok · 1 fail closed · 2 usage. */
async function run(rt, parsed) {
  const cmd = parsed.verb;
  const args = parseJournalArgs(cmd, parsed.rest);
  if (args.usage) {
    rt.err(`  aigentry ${cmd}: ${args.usage}\n  Run: aigentry help\n`);
    return EXIT.USAGE;
  }
  let journal;
  try {
    journal = await readJournal(args.store);
  } catch (error) {
    if (error instanceof JournalUnavailable) return unavailable(rt, cmd, error.reason, args.json);
    throw error;
  }
  let summary;
  try {
    summary = cmd === 'sync' ? syncSummary(journal) : devicesSummary(journal);
  } catch (error) {
    if (error instanceof JournalUnavailable) return unavailable(rt, cmd, error.reason, args.json);
    throw error;
  }
  if (args.json) rt.out(JSON.stringify(summary, null, 2) + '\n');
  else rt.out(cmd === 'sync' ? renderSync(summary) : renderDevices(summary));
  return EXIT.OK;
}

module.exports = {
  JournalUnavailable,
  devicesSummary,
  parseJournalArgs,
  readJournal,
  run,
  syncSummary
};
