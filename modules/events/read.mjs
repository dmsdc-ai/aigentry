// The NDJSON reader behind `aigentry events`: it opens a directory read-only
// and hands the engine op the lines it actually read.
//
// The op is pure over caller-supplied events — it reads nothing from disk — so
// everything about the record itself lives here: which files were read, where
// a line ended, and which line was incomplete. Nothing is written, created or
// renamed on this path.

import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Split on the line boundary, and say what was left over.
 *
 * A record is a line **terminated by a newline**. Bytes after the last newline
 * are a line that was still being written: they are neither parsed nor handed
 * on, and they are not silently dropped either — they are counted, so the
 * answer can say that what was scanned is not the whole record.
 *
 * @returns {{content:string, incomplete:number}}
 */
export function splitLines(text) {
  const cut = text.lastIndexOf('\n');
  if (cut === text.length - 1) return { content: text, incomplete: 0 };
  const tail = text.slice(cut + 1);
  return { content: text.slice(0, cut + 1), incomplete: tail.trim() === '' ? 0 : 1 };
}

/**
 * Is this line an event? A line may be perfectly good JSON and still not be
 * one — a bare array, a string, `null`, an object with no `kind`. Such a line
 * was read, so it is scanned; it is not an event, so it is not offered to the
 * op as one; and it is counted under its own name rather than quietly dropped.
 *
 * @returns {{event:boolean, reason?:string}}
 */
/**
 * The largest single line this reader will hand on, in bytes. A longer line is
 * refused **by name**: cutting it down to the limit would hand the op a
 * different event and call it the recorded one.
 */
export const MAX_LINE_BYTES = 1024 * 1024;

function classify(line) {
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    return { event: false, reason: 'line_too_large', oversize: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { event: false, reason: 'not_json' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { event: false, reason: 'not_an_object' };
  }
  if (typeof parsed.kind !== 'string') return { event: false, reason: 'no_kind' };
  return { event: true, parsed };
}

/** One file, as the op's `files` entry wants it. */
function fileEntry(name, content) {
  // The file name carries an emitter and a date by convention
  // (`<emitter>-<YYYY-MM-DD>.ndjson`). Neither is trusted over a line's own
  // field; both are reported so a disagreement can be seen.
  const base = name.replace(/\.ndjson$/, '');
  const stamp = /-(\d{4}-\d{2}-\d{2})$/.exec(base);
  return {
    emitter: stamp ? base.slice(0, -stamp[0].length) : base,
    date: stamp ? stamp[1] : 'not_observed',
    content
  };
}

/**
 * Read every NDJSON file in `root`, read-only.
 *
 * @param {string} root absolute directory; never created here
 * @returns {Promise<{files:Array<{emitter:string,date:string,content:string}>}>}
 */
export async function readEventDir(root) {
  // `lstat`, not `stat`: a symlink is somewhere else under another name, and
  // following one would read a directory the caller did not name. Nothing is
  // created here either — an absent directory is simply not observed.
  const top = await fs.lstat(root).catch(() => null);
  if (top === null || !top.isDirectory()) {
    const error = new Error('events/dir_not_observed');
    error.reason = 'events/dir_not_observed';
    throw error;
  }
  const names = (await fs.readdir(root)).filter((n) => n.endsWith('.ndjson')).sort();
  const files = [];
  let incompleteRows = 0;
  let scanned = 0;
  let oversize = 0;
  const notAnEvent = [];
  const disagree = [];
  for (const name of names) {
    const raw = await fs.readFile(path.join(root, name), 'utf8');
    const { content, incomplete } = splitLines(raw);
    incompleteRows += incomplete;
    const kept = [];
    for (const line of content.split('\n')) {
      if (line.trim() === '') continue;
      scanned += 1;
      const verdict = classify(line);
      if (verdict.event) {
        kept.push(line);
        // The file name carries a date by convention and the line carries its
        // own. Where they disagree the line wins — it is the record — and the
        // disagreement is reported rather than resolved silently.
        const lineDate = typeof verdict.parsed.emitted_at === 'string'
          ? verdict.parsed.emitted_at.slice(0, 10)
          : 'not_observed';
        const nameDate = fileEntry(name, '').date;
        if (nameDate !== 'not_observed' && lineDate !== 'not_observed' && lineDate !== nameDate
          && !disagree.some((d) => d.file === name)) {
          disagree.push({ file: name, name_date: nameDate, line_date: lineDate });
        }
      } else {
        if (verdict.oversize) oversize += 1;
        notAnEvent.push({ file: name, reason: verdict.reason });
      }
    }
    files.push(fileEntry(name, kept.length === 0 ? '' : kept.join('\n') + '\n'));
  }
  return {
    files, filesRead: files.length, incompleteRows, scanned, notAnEvent, oversize,
    nameDisagrees: disagree
  };
}
