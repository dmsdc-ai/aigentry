#!/usr/bin/env node
// Would somebody who uses 0.2.0 today notice this release? Both builds are installed; the ten
// questions in old-caller-contract.tsv are asked of each, and every row gets its own verdict.
//
//   old-caller-contract.mjs <candidate npm prefix> <0.2.0 npm prefix>
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existingPrefix, runInstalled } from './check-install.mjs';

const HEADER = ['id', 'argv', 'compare', 'allowed', 'expect', 'note'];

const lines = (text) => text.split('\n').map((line) => line.trimEnd()).filter(Boolean);
const COMPARE = {
  exit: (now, before) => now.code === before.code,
  wording: (now, before) => now.out.trim() === before.out.trim(),
  both: (now, before) => COMPARE.exit(now, before) && COMPARE.wording(now, before),
  kept: (now, before) => COMPARE.exit(now, before)
    && lines(before.out).every((old) => lines(now.out).some((line) => line.startsWith(old))),
};

/** The committed rows. A word this reader does not know is refused, never skipped. */
export function readContract(text) {
  const [header, ...rows] = text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split('\t'));
  if (header?.join() !== HEADER.join()) throw new Error(`the header is not ${HEADER.join(', ')}`);
  return rows.map(([id, argv, compare, allowed, expect, note]) => {
    if (!Object.hasOwn(COMPARE, compare)) throw new Error(`${id}: "${compare}" is not a comparison`);
    if (!['yes', 'no'].includes(allowed)) throw new Error(`${id}: allowed is "${allowed}"`);
    if (!expect || !note) throw new Error(`${id}: the row is incomplete`);
    return {
      id, compare, allowed: allowed === 'yes',
      argv: argv === '-' ? [] : argv.split(' '),
      expect: expect === '-' ? null : new RegExp(expect),
    };
  });
}

/** One row about two answers {code, out}; `code` is null when a build did not answer at all. */
export function judge(row, now, before) {
  const answers = [['the candidate', now], ['0.2.0', before]];
  const bad = (said) => ({ id: row.id, ok: false, said });
  for (const [who, { code }] of answers) if (code === null) return bad(`${who} gave no answer`);
  if (row.expect) {
    for (const [who, { out }] of answers) if (!row.expect.test(out.trim())) return bad(`${who} does not print ${row.expect}`);
  }
  if (COMPARE[row.compare](now, before)) return { id: row.id, ok: true, said: `same (${row.compare}), exit ${now.code}` };
  const gone = row.compare === 'kept'
    ? lines(before.out).find((old) => !lines(now.out).some((line) => line.startsWith(old)))
    : undefined;
  const said = `exit ${now.code}, was ${before.code}${gone ? `; no longer printed: ${gone.trim()}` : ''}`;
  return row.allowed ? { id: row.id, ok: true, said: `differs, as the table allows: ${said}` } : bad(`differs (${row.compare}): ${said}`);
}

function main(argv) {
  if (argv.length !== 2) throw new Error('usage: old-caller-contract.mjs <candidate npm prefix> <0.2.0 npm prefix>');
  const [candidate, previous] = argv.map(existingPrefix);
  const rows = readContract(readFileSync(new URL('./old-caller-contract.tsv', import.meta.url), 'utf8'));
  // Both builds see the same new, empty home, so only the builds can differ.
  const home = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'old-caller-home-'));
  const ask = (prefix, args) => {
    const run = runInstalled(prefix, args, { cwd: home, env: { PATH: process.env.PATH, HOME: home } });
    return { code: run.status, out: `${run.stdout ?? ''}${run.stderr ?? ''}` };
  };
  const verdicts = rows.map((row) => judge(row, ask(candidate, row.argv), ask(previous, row.argv)));
  const report = [
    '## Compared with 0.2.0', '', '| question | result | what was measured |', '| --- | --- | --- |',
    ...verdicts.map((v) => `| ${v.id} | ${v.ok ? 'ok' : '**changed**'} | ${v.said.replaceAll('|', '\\|')} |`), '',
  ].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  const changed = verdicts.filter((v) => !v.ok);
  if (changed.length) throw new Error(`${changed.length} of ${rows.length} answers changed for old callers: ${changed.map((v) => v.id).join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::old-caller-contract: ${error.message}`);
    process.exitCode = 1;
  }
}
