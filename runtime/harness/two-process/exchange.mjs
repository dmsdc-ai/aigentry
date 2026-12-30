// The transport directory between the two peers. PROTOCOL SUBSTITUTE, never a
// device test: a directory shared by two processes of one build on one machine
// is not a network and not a second machine.
//
// All state is in files, because the cases ask what survives a cut and a fresh
// process.
import fs from 'node:fs';
import path from 'node:path';

/// Every name this harness invents is here and nowhere else, and each is used
/// when it runs. None of them is a product name.
/// `runtime/tests/writer_exclusivity.rs` reads `kind`, `provesDeviceField` and
/// `contended` out of this text, so the two halves cannot drift apart.
export const PROVISIONAL = Object.freeze({
  kind: 'protocol-substitute',
  provesDeviceField: 'proves_device',
  states: Object.freeze({ notSent: 'not-sent', receiptUnknown: 'receipt-unknown', sent: 'sent' }),
  cutPoints: Object.freeze(['before_send', 'after_receipt', 'before_confirm']),
  conflict: 'conflict',
  contended: 'waiting-contended',
});

export const CUT_POINTS = PROVISIONAL.cutPoints;

/// Record ids become file names, so nothing that could name another path passes.
const RECORD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/// The labelling contract, in one place. The labels go last, so no result can
/// override them.
export function label(result) {
  return { ...result, kind: PROVISIONAL.kind, [PROVISIONAL.provesDeviceField]: false };
}

/// The text of a file, or `null` when it does not exist. Any other failure is
/// raised: a damaged file is never read as an absent one.
export function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function openExchange(transportDir) {
  const messages = path.join(transportDir, 'messages');
  const receipts = path.join(transportDir, 'receipts');
  const cutPath = path.join(transportDir, '.cut');
  for (const dir of [messages, receipts]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const fileOf = (dir, id) => {
    if (typeof id !== 'string' || !RECORD_ID.test(id)) throw new Error('unusable record id');
    return path.join(dir, `${id}.json`);
  };

  return {
    /// Which cut is armed, read from disk on every call so a fresh process sees
    /// it. `null` when none is.
    armed() {
      const text = readIfPresent(cutPath);
      return text === null ? null : JSON.parse(text).point;
    },
    cut(point) {
      if (!CUT_POINTS.includes(point)) {
        throw new Error(`unknown cut point: ${point} (expected one of ${CUT_POINTS.join(', ')})`);
      }
      fs.writeFileSync(cutPath, `${JSON.stringify({ point })}\n`, { mode: 0o600 });
    },
    /// Put one record where the other side can read it. Created with `wx`, so a
    /// second write of the same id is refused rather than allowed to overwrite.
    /// Returns the record already there, or `null` when this one was placed.
    /// A record is one line, so a file without its final newline is still being
    /// written: this side lost the race, and the answer is `contended`.
    place(record) {
      const file = fileOf(messages, record.id);
      try {
        fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 });
        return null;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const text = fs.readFileSync(file, 'utf8');
        return text.endsWith('\n') ? JSON.parse(text) : PROVISIONAL.contended;
      }
    },
    list() {
      return fs.readdirSync(messages).sort()
        .map((name) => JSON.parse(fs.readFileSync(path.join(messages, name), 'utf8')));
    },
    /// The evidence that the other side holds the record.
    acknowledge(id) {
      fs.writeFileSync(fileOf(receipts, id), `${JSON.stringify({ id, received: true })}\n`, { mode: 0o600 });
    },
    /// Every byte this transport holds, so a case can assert ZERO additional
    /// writes rather than merely "no visible change".
    fingerprint() {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .flatMap((entry) => {
          const full = path.join(dir, entry.name);
          return entry.isDirectory()
            ? walk(full)
            : [`${path.relative(transportDir, full)}:${fs.readFileSync(full, 'utf8')}`];
        });
      return walk(transportDir).join('\n');
    },
  };
}
