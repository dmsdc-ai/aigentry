#!/usr/bin/env node
/**
 * modules/knowledge/cli.mjs — the local knowledge importer CLI.
 *
 * Local only. The receipt audit uses stdin alone. Import reads one queue file, writes one private staging directory, and
 * opens no socket, starts no daemon, spawns no process, contacts no service and
 * installs nothing. Every path is explicit - there is no default queue, no
 * default data directory and no discovery step, so it can never find and ingest
 * something it was not pointed at.
 *
 *   node modules/knowledge/cli.mjs import  --queue <file> --data <dir> [--dry-run] [--json]
 *   node modules/knowledge/cli.mjs context --data <dir> --project <Name>
 *                                          --loader <module.mjs> [--store] [--json]
 *   node modules/knowledge/cli.mjs restore --data <dir> [--json]
 *   node modules/knowledge/cli.mjs audit-exports --json
 *   node modules/knowledge/cli.mjs help
 *
 * Exit codes: 0 ok · 1 failed (including a recorded conflict) · 2 usage or invalid audit metadata.
 */
import { pathToFileURL } from 'node:url';

import { assertUniqueKeys } from './queue-read.mjs';
import { importQueue, openKnowledgeStore } from './importer.mjs';
import { refreshWorkContext, restoreWorkContext, resolveLoader, CONTEXT_FILE } from './context.mjs';

const EXPORT_SOURCES = new Set([
  'documents', 'notes', 'calendar', 'reminders', 'mail', 'messages',
  'ai-chats', 'projects', 'tasks', 'sessions', 'development', 'operations',
]);

const USAGE = `aigentry knowledge importer - local queue to task store bridge

  import   project a queue snapshot onto the shared contract and upsert it
  context  refresh the approved work context for one project, atomically
  restore  print the staged work context
  audit-exports  check export receipts against expected categories from stdin
  help     this text

usage
  node modules/knowledge/cli.mjs import  --queue <file> --data <dir> [--dry-run] [--json]
  node modules/knowledge/cli.mjs context --data <dir> --project <Name> --loader <module.mjs> [--store] [--json]
  node modules/knowledge/cli.mjs restore --data <dir> [--json]
  node modules/knowledge/cli.mjs audit-exports --json

export receipts
  Supply one UTF-8 JSON document on stdin (64 KiB maximum), for example
  {"expected":["mail","messages"],"received":[{"source":"mail","count":0}]}
  List each expected category once. Use only these categories
  ${[...EXPORT_SOURCES].join(', ')}.
  Each receipt needs an expected source and a nonnegative safe integer count.
  Exit 0 means all present, 1 flags missing, empty or duplicate receipts, and
  2 silently rejects invalid arguments or metadata. No files are written.
  This checks receipt only. It cannot identify omitted expectations, distinguish
  accounts, verify content completeness or grant migration approval.

options
  --queue <file>     queue snapshot to read: a JSON object { "tasks": [...], "completed": [...] }.
                     Opened read-only (O_NOFOLLOW) and never modified. Must be a regular,
                     owner-owned file that is not group or world writable, and must not live
                     inside --data.
  --data <dir>       private staging directory. Created mode 0700 if absent and refused unless
                     it is owner-only 0700 and its own realpath. Holds <dir>/store (the task
                     store) and <dir>/${CONTEXT_FILE}. Nothing is written outside it.
  --project <Name>   project whose approved work decisions to restore (letters and digits).
  --loader <module>  absolute path to the supplied control wrapper exporting loadKnowledgeTurn.
                     Refused unless it is a regular, owner-owned, non-world-writable file that is
                     its own realpath. Without it no work context is restored - never a weaker one.
  --store            also upsert the approved summaries as one contract note record.
  --dry-run          classify every row and write no change slot (the store directory is still
                     created so the current revisions can be read).
  --json             machine-readable report on stdout.

what it writes
  Queue rows become task records { title, project, status, priority, note } keyed by
  (source, kind, id): the tasks array is source 'current', completed is 'legacy'. The two are
  separate namespaces, so #12 in both stays two records and nothing is renumbered. Each body
  carries a knowledgeImport marker; on the next run a record whose marker is missing or whose
  digest no longer matches was touched locally and is reported as protected instead of being
  overwritten. Unchanged rows write nothing at all.

what it never writes
  No queue file, no vault, no repository, no network destination, no credential, and no raw
  queue text: descriptions, notes, bodies, reports, logs, owners, paths and endpoints are never
  read. A title is stored only when it passes the privacy filter; otherwise the record keeps a
  neutral '#<id>' label and the refusal is reported without the refused text.

examples
  node modules/knowledge/cli.mjs import --queue ~/queues/task-queue.json --data ~/.aigentry-knowledge --dry-run
  node modules/knowledge/cli.mjs import --queue ~/queues/task-queue.json --data ~/.aigentry-knowledge --json
  node modules/knowledge/cli.mjs context --data ~/.aigentry-knowledge --project Telepty --loader /abs/path/knowledge-turn.mjs --store
  node modules/knowledge/cli.mjs restore --data ~/.aigentry-knowledge --json
`;

const FLAGS = Object.freeze({
  import: { value: ['--queue', '--data'], boolean: ['--dry-run', '--json'], required: ['--queue', '--data'] },
  context: { value: ['--data', '--project', '--loader'], boolean: ['--store', '--json'], required: ['--data', '--project', '--loader'] },
  restore: { value: ['--data'], boolean: ['--json'], required: ['--data'] },
});

/**
 * w3d. A usage mistake, carried as a **code** and never as a sentence built
 * from the caller's own argv: those messages echoed whatever was typed, which
 * is a path or a store value as often as not. The code chooses one fixed
 * sentence below; the usage text still follows it, which is what keeps a fixed
 * sentence actionable.
 */
class UsageError extends Error {
  constructor(code = 'invalid_arguments') {
    super(code);
    this.code = code;
  }
}

function parse(argv) {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === 'help' || verb === '-h' || verb === '--help') return { verb: 'help' };
  if (verb === 'audit-exports') {
    if (rest.length !== 1 || rest[0] !== '--json') throw new UsageError();
    return { verb, options: { '--json': true } };
  }
  const spec = FLAGS[verb];
  if (spec === undefined) throw new UsageError('unknown_verb');
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (spec.boolean.includes(flag)) {
      options[flag] = true;
      continue;
    }
    if (!spec.value.includes(flag)) throw new UsageError('unknown_option');
    const value = rest[++index];
    if (value === undefined || value.startsWith('--')) throw new UsageError('option_needs_a_value');
    if (Object.hasOwn(options, flag)) throw new UsageError('option_given_twice');
    options[flag] = value;
  }
  for (const flag of spec.required) {
    if (!Object.hasOwn(options, flag)) throw new UsageError('required_option_missing');
  }
  return { verb, options };
}

const line = (label, text) => `${(label + ':').padEnd(10)} ${text}`;

function renderImport(report) {
  const counts = report.counts;
  const lines = [
    line('queue', `${report.queue.path} (tasks ${report.queue.tasks}, completed ${report.queue.completed})`),
    line('store', report.store + (report.dryRun ? '  [dry run: nothing written]' : '')),
    line('scanned', `${counts.scanned} rows, ${counts.mapped} mapped, ${counts.skipped} skipped`),
    line('applied', `created ${counts.created}  updated ${counts.updated}  unchanged ${counts.unchanged}`),
    line('held', `local-edit ${counts['protected-local-edit']}  foreign ${counts['protected-foreign']}  ` +
      `conflicted ${counts.conflicted}  titles withheld ${counts.withheld}`),
  ];
  for (const row of report.records) {
    if (row.outcome === 'protected-local-edit' || row.outcome === 'protected-foreign' || row.outcome === 'conflicted') {
      lines.push(line(row.outcome === 'conflicted' ? 'conflict' : 'protected',
        `${row.source}:${row.id} at revision ${row.revision ?? 0} (${row.outcome})`));
    }
  }
  for (const row of report.skipped) {
    lines.push(line('skipped', `${row.source}${row.id ? ':' + row.id : ''} (${row.reason})`));
  }
  for (const row of report.withheld) {
    lines.push(line('withheld', `${row.source}:${row.id} ${row.fields.join(',')}`));
  }
  return lines.join('\n');
}

const renderDecisions = decisions => decisions.map(row =>
  line('decision', `${row.id} r${row.revision} ${row.date} ${row.project} ${row.source} ${row.link}`));

function renderContext(report) {
  return [
    line('project', report.project),
    line('staged', `${report.file} (${report.bytes} bytes, replaced by atomic rename)`),
    line('context', `${report.decisions.length} approved decisions`),
    ...renderDecisions(report.decisions),
    ...report.records.map(row => line('record', `${row.source}:${row.kind}:${row.id} ${row.outcome} revision ${row.revision ?? 0}`)),
  ].join('\n');
}

function renderRestore(data, context) {
  return [
    line('project', context.project),
    line('restored', `${data}/${CONTEXT_FILE} (${context.decisions.length} approved decisions)`),
    ...renderDecisions(context.decisions),
  ].join('\n');
}

// assertUniqueKeys has checked number syntax. Only counts can be numeric
// in this schema, so check each token before JSON.parse can round it.
function assertExactCounts(text) {
  const max = String(Number.MAX_SAFE_INTEGER);
  // Even shifting by the entire document length cannot cancel a larger exponent.
  const exponentLimit = text.length + max.length + 1;
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (!/[-0-9]/.test(text[i])) {
      i++;
      continue;
    }

    const negative = text[i] === '-';
    if (negative) i++;
    let fractionStart = -1;
    let digits = 0;
    let trailingZeros = 0;
    let prefix = '';
    while (/[0-9.]/.test(text[i])) {
      const digit = text[i++];
      if (digit === '.') {
        fractionStart = i;
        continue;
      }
      if (digits === 0 && digit === '0') continue;
      digits++;
      trailingZeros = digit === '0' ? trailingZeros + 1 : 0;
      if (prefix.length < max.length) prefix += digit;
    }
    const fractionDigits = fractionStart < 0 ? 0 : i - fractionStart;
    let exponent = 0;
    if (text[i] === 'e' || text[i] === 'E') {
      i++;
      const subtract = text[i] === '-';
      if (subtract || text[i] === '+') i++;
      while (/[0-9]/.test(text[i])) {
        exponent = Math.min(exponentLimit, exponent * 10 + Number(text[i++]));
      }
      if (subtract) exponent = -exponent;
    }
    if (digits === 0) continue; // Signed zero is empty at any exponent.

    // After stripping trailing zeros, a negative power always leaves a fraction.
    const power = exponent - fractionDigits + trailingZeros;
    const coreLength = digits - trailingZeros;
    const length = coreLength + power;
    if (negative || power < 0 || length > max.length ||
        (length === max.length && prefix.slice(0, coreLength).padEnd(length, '0') > max)) {
      throw new UsageError();
    }
  }
}

async function readExportMetadata() {
  const bytes = Buffer.alloc(64 * 1024);
  let used = 0;
  for await (const chunk of process.stdin) {
    if (chunk.length > bytes.length - used) throw new UsageError();
    used += chunk.copy(bytes, used);
  }
  // Keep any leading BOM visible to the JSON validator.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
  assertUniqueKeys(text);
  assertExactCounts(text);
  return JSON.parse(text);
}

function hasOnlyPair(value, first, second) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Object.hasOwn(value, first) && Object.hasOwn(value, second);
}

function auditExports(metadata) {
  if (!hasOnlyPair(metadata, 'expected', 'received')) throw new UsageError();
  const { expected, received } = metadata;
  if (!Array.isArray(expected) || !expected.length || expected.length > EXPORT_SOURCES.size ||
      !Array.isArray(received)) throw new UsageError();

  const statuses = new Map();
  for (const source of expected) {
    if (!EXPORT_SOURCES.has(source) || statuses.has(source)) throw new UsageError();
    statuses.set(source, 'missing');
  }
  for (const row of received) {
    if (!hasOnlyPair(row, 'source', 'count') || !statuses.has(row.source) ||
        !Number.isSafeInteger(row.count) || row.count < 0) throw new UsageError();
    const first = statuses.get(row.source) === 'missing';
    statuses.set(row.source, first ? (row.count === 0 ? 'empty' : 'present') : 'duplicate');
  }

  const totals = { present: 0, empty: 0, missing: 0, duplicate: 0 };
  const sources = expected.sort().map(source => {
    const status = statuses.get(source);
    totals[status]++;
    return { source, status };
  });
  return { sources, totals };
}

async function run(verb, options) {
  if (verb === 'audit-exports') {
    const report = auditExports(await readExportMetadata());
    return { report, text: '', code: report.totals.present === report.sources.length ? 0 : 1 };
  }
  if (verb === 'import') {
    const report = await importQueue({
      queue: options['--queue'],
      data: options['--data'],
      dryRun: options['--dry-run'] === true,
    });
    return {
      report,
      text: renderImport(report),
      // A recorded conflict means a record was not written: it is reported, never forced.
      code: report.counts.conflicted > 0 ? 1 : 0,
    };
  }
  if (verb === 'context') {
    const load = await resolveLoader(options['--loader']);
    const store = options['--store'] === true ? openKnowledgeStore(options['--data']) : null;
    const report = await refreshWorkContext({ data: options['--data'], project: options['--project'], load, store });
    return { report, text: renderContext(report), code: report.records.some(row => row.outcome === 'conflicted') ? 1 : 0 };
  }
  const context = restoreWorkContext(options['--data']);
  if (context === undefined) {
    return { report: { schemaVersion: 1, staged: false }, text: line('context', 'nothing staged yet'), code: 0 };
  }
  return {
    report: { schemaVersion: 1, staged: true, ...context },
    text: renderRestore(options['--data'], context),
    code: 0,
  };
}

/**
 * w3b — what one refusal looks like to the person who typed the command.
 *
 * One fixed sentence per code, written here and nowhere else. A code this
 * table does not know still prints a code and a sentence, never the thrown
 * message: a message is written for the next programmer, and reaches this
 * boundary carrying engine text and absolute paths. This product has no debug
 * channel, so the detail goes nowhere rather than into a new one.
 */
const REFUSALS = new Map(Object.entries({
  engine_unusable: 'the local engine cannot be used, so nothing was written',
  engine_unavailable: 'the local engine could not be run, so nothing was written',
  engine_refused: 'the local engine refused this change, so nothing was written',
  engine_unsettled: 'the local engine did not answer, so nothing was written',
  change_refused: 'this change was refused, so nothing was written',
  receipt_mismatch: 'the write could not be confirmed and must be looked up again',
  invalid_arguments: 'the command was given arguments it cannot accept',
  unknown_verb: 'that is not one of this command\'s verbs',
  unknown_option: 'that verb does not take one of the options given',
  option_needs_a_value: 'an option that takes a value was given none',
  option_given_twice: 'an option was given twice',
  required_option_missing: 'that verb needs an option that was not given',
  not_found: 'something the command needs is not there',
  not_regular_file: 'something the command needs is not a regular file',
  not_executable: 'something the command needs cannot be run',
  digest_mismatch: 'something the command needs does not match what was declared',
}));

/** A code the shell can branch on, followed by that code's one sentence. */
function refusalLine(error) {
  const code = typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.code)
    ? error.code
    : 'failed';
  return `${code}: ${REFUSALS.get(code) ?? 'the command was refused and nothing was written'}`;
}

async function main(argv) {
  let parsed;
  try {
    parsed = parse(argv);
  } catch (error) {
    if (argv[0] === 'audit-exports') return 2;
    // w3d: the same rule as the catch path below — a fixed code and one fixed
    // sentence, never the thrown message, which here was built from the
    // caller's own argv and echoed paths and store values back.
    process.stderr.write(`knowledge: ${refusalLine(error)}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.verb === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    const { report, text, code } = await run(parsed.verb, parsed.options);
    process.stdout.write((parsed.options['--json'] === true ? JSON.stringify(report, null, 2) : text) + '\n');
    return code;
  } catch (error) {
    if (parsed.verb === 'audit-exports') return 2;
    // Fail closed and say what was refused. No restriction is relaxed on error.
    // w3b: a fixed code and a fixed sentence, never the thrown message — the
    // messages that reach here carry the engine's own refusal text
    // (`records.mjs` `settle()`) and absolute artifact paths
    // (`runtime.mjs`), and neither is the user's business.
    process.stderr.write(`knowledge: ${refusalLine(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
