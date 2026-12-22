/**
 * The provider frame record: what a provider call leaves behind for the
 * evidence reader to read.
 *
 * One append-only file per `(task, attempt, provider)`, written frame by frame
 * as the frames are observed, in exactly the shape the engine's evidence
 * reader parses. Nothing here contacts a provider, opens a socket or speaks a
 * provider protocol: it records frames handed to it.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

/** The document header, so a reader and this writer share one named shape. */
const FORMAT = 'aigentry-provider-frames-v1';

/** The reader's own bound on one run's frames. Reported, never silently cut. */
const MAX_FRAMES = 1024;

/** The refusal categories the reader distinguishes; nothing else is one. */
const REJECTION_REASONS = Object.freeze([
  'not_installed', 'not_authenticated', 'quota_exhausted', 'timed_out', 'unparseable'
]);

/** Longest identifier the reader accepts. */
const MAX_ID = 256;

class FrameRecordError extends Error {
  constructor(code) {
    super(code);
    this.name = 'FrameRecordError';
    this.code = code;
  }
}

function ident(value, code) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID) {
    throw new FrameRecordError(code);
  }
  return value;
}

/** A file name that cannot collide with another target's and cannot escape. */
function recordName(task, attempt, provider) {
  const safe = (s) => encodeURIComponent(s).replace(/[*.]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return `${safe(task)}.${safe(attempt)}.${safe(provider)}.frames.json`;
}

export async function open({ dir, task, attempt, provider }) {
  ident(task, 'task_missing');
  ident(attempt, 'attempt_missing');
  ident(provider, 'provider_missing');
  const file = path.join(dir, recordName(task, attempt, provider));
  const handle = await fsp.open(file, 'wx');
  await header(handle, task, attempt, provider);
  const state = { count: 0, closed: false };

  async function append(frame) {
    if (state.closed) throw new FrameRecordError('record_closed');
    if (state.count >= MAX_FRAMES) throw new FrameRecordError('frame_limit_reached');
    const line = `${state.count === 0 ? '' : ',\n'}${JSON.stringify(frame)}`;
    await handle.write(line);
    await handle.sync();
    state.count += 1;
  }

  return {
    file,
    async ack(receipt) {
      ident(receipt, 'receipt_missing');
      await append({ kind: 'ack', receipt });
    },
    async chunk(receipt, index) {
      ident(receipt, 'receipt_missing');
      if (!Number.isSafeInteger(index) || index < 0) {
        throw new FrameRecordError('index_malformed');
      }
      await append({ kind: 'chunk', receipt, index });
    },
    async terminal(receipt, terminalTask, terminalAttempt) {
      ident(receipt, 'receipt_missing');
      ident(terminalTask, 'task_missing');
      // The terminal's own task and attempt are written as they arrived: the
      // reader compares them with the caller's and reports a mismatch, so
      // nothing is corrected towards this record's own identity here.
      ident(terminalAttempt, 'attempt_missing');
      await append({
        kind: 'terminal', receipt, task: terminalTask, attempt: terminalAttempt
      });
    },
    async rejected(reason) {
      // The categories the reader has. The provider's own words are not a
      // parameter of this call and so cannot reach the record.
      if (!REJECTION_REASONS.includes(reason)) throw new FrameRecordError('reason_unknown');
      await append({ kind: 'rejected', reason });
    },
    async disconnected() {
      await append({ kind: 'disconnected' });
    },
    async exit(code) {
      if (!Number.isSafeInteger(code)) throw new FrameRecordError('code_malformed');
      await append({ kind: 'exit', code });
    },
    async close() {
      if (state.closed) return;
      // A frame is written when it is observed, never when it is expected. A
      // run that ended with no terminal leaves no terminal here, so the
      // reader's "no terminal arrived" keeps meaning what it says, and no
      // usage field is written at all: usage nobody reported is not zero.
      await handle.write('\n]}\n');
      await handle.sync();
      await handle.close();
      state.closed = true;
    }
  };
}

/** Written before any frame, so the document is a frame list from byte one. */
export async function header(handle, task, attempt, provider) {
  await handle.write(`{"format":${JSON.stringify(FORMAT)},"task":${JSON.stringify(task)},`
    + `"attempt":${JSON.stringify(attempt)},"provider":${JSON.stringify(provider)},"events":[\n`);
}
