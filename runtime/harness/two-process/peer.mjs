// One side of the two-process exchange harness. PROTOCOL SUBSTITUTE: never a
// device test. See `README.md` beside this file.
//
// Each peer has its own store root, its own HOME and its own journal root, and
// EVERY operation runs in a FRESH CHILD PROCESS of this same file. That is the
// point: an in-memory harness would keep its answers in a variable, and this
// one can only read them back from disk.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openExchange, label, readIfPresent, PROVISIONAL, CUT_POINTS } from './exchange.mjs';

export { PROVISIONAL, CUT_POINTS };

const SELF = fileURLToPath(import.meta.url);
const ENV_KEY = 'AIGENTRY_TWO_PROCESS_PEER';
const LEDGER = 'ledger.jsonl';
const COMMITTED = 'committed.jsonl';
const TOMBSTONES = 'tombstones.jsonl';
const { states } = PROVISIONAL;

const append = (dir, name, row) =>
  fs.appendFileSync(path.join(dir, name), `${JSON.stringify(row)}\n`, { mode: 0o600 });

const rows = (dir, name) =>
  (readIfPresent(path.join(dir, name)) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));

/// The operations, each executed inside a fresh child process (see `main`).
const OPS = {
  /// The three injection points. A cut before sending leaves the transport
  /// untouched and the ledger saying **not sent**. A cut after the record is
  /// readable leaves the outcome **unknown** — never "sent", never "not sent".
  send(cfg, exchange, record) {
    const recordState = (state) => append(cfg.journalRoot, LEDGER, { id: record.id, state });
    const point = exchange.armed();
    if (point === 'before_send') {
      recordState(states.notSent);
      return { outcome: states.notSent, writes: 0 };
    }
    const existing = exchange.place(record);
    if (existing === PROVISIONAL.contended) {
      // Another process is still writing this id. The loser of a race waits: it
      // has published nothing and it has not failed.
      return { outcome: PROVISIONAL.contended, duplicate: false, writes: 0 };
    }
    if (existing !== null) {
      // The same body under the same id adds NOTHING, not even a ledger row. A
      // different body under that id is a conflict, never an overwrite.
      if (JSON.stringify(existing.body) !== JSON.stringify(record.body)) {
        return { outcome: PROVISIONAL.conflict, duplicate: false, writes: 0 };
      }
      const last = rows(cfg.journalRoot, LEDGER).filter((row) => row.id === record.id).at(-1);
      return { outcome: last?.state ?? states.receiptUnknown, duplicate: true, writes: 0 };
    }
    if (point !== 'after_receipt') exchange.acknowledge(record.id);
    // Cut after the record became readable, or after its receipt but before the
    // confirmation: either way this side learned nothing it could record.
    const outcome = point === null ? states.sent : states.receiptUnknown;
    recordState(outcome);
    return { outcome, writes: 1 };
  },

  poll(cfg, exchange) {
    const records = exchange.list();
    for (const record of records) exchange.acknowledge(record.id);
    return { records };
  },

  ledger: (cfg) => ({ entries: rows(cfg.journalRoot, LEDGER) }),

  cut(cfg, exchange, point) {
    exchange.cut(point);
    return { cut: point };
  },

  commit(cfg, exchange, row) {
    append(cfg.root, COMMITTED, row);
    return {};
  },

  discard(cfg, exchange, row) {
    append(cfg.root, TOMBSTONES, row);
    return {};
  },

  local: (cfg) => ({ committed: rows(cfg.root, COMMITTED), tombstones: rows(cfg.root, TOMBSTONES) }),

  fingerprint: (cfg, exchange) => ({ fingerprint: exchange.fingerprint() }),
};

/// Child entry: `node peer.mjs <op> [json]`, configuration in the environment,
/// exactly one JSON line on stdout.
function main([op, arg]) {
  const cfg = JSON.parse(process.env[ENV_KEY]);
  if (!Object.hasOwn(OPS, op)) throw new Error(`unknown peer op: ${op}`);
  const value = arg === undefined ? undefined : JSON.parse(arg);
  const result = OPS[op](cfg, openExchange(cfg.transportDir), value);
  process.stdout.write(`${JSON.stringify(label(result))}\n`);
}

/// The reporting contract. An answer that has lost either label is refused, not
/// corrected: without them it could be read as evidence about a real device.
export function report(result) {
  const { kind, provesDeviceField } = PROVISIONAL;
  if (result.kind !== kind || result[provesDeviceField] !== false) {
    throw new Error(`refused a result without kind=${kind} and ${provesDeviceField}=false`);
  }
  return result;
}

/// One side of the exchange: one async method per operation above, and every
/// call is a fresh process whose answer passes through `report`.
///
/// `cfg` names four existing directories: `root`, `home`, `journalRoot` and
/// `transportDir`.
export function newPeer(cfg) {
  const env = { ...process.env, HOME: cfg.home, [ENV_KEY]: JSON.stringify(cfg) };
  const run = (op, arg) => {
    const args = arg === undefined ? [SELF, op] : [SELF, op, JSON.stringify(arg)];
    return report(JSON.parse(execFileSync(process.execPath, args, { env, encoding: 'utf8' })));
  };
  return Object.fromEntries(Object.keys(OPS).map((op) => [op, async (arg) => run(op, arg)]));
}

if (process.argv[1] === SELF) main(process.argv.slice(2));
