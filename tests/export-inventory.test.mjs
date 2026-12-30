import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const cli = fileURLToPath(new URL('../modules/knowledge/cli.mjs', import.meta.url));
const audit = ['audit-exports', '--json'];
const receipt = (source, count) => ({ source, count });
const decision = (source, status) => ({ source, status });
const mixed = {
  expected: ['documents', 'notes', 'calendar', 'reminders', 'mail', 'messages',
    'ai-chats', 'projects', 'tasks', 'sessions', 'development', 'operations'],
  received: [
    receipt('mail', 0), receipt('documents', 43817), receipt('sessions', 0),
    receipt('operations', 5), receipt('calendar', 0), receipt('projects', 1),
    receipt('notes', 0), receipt('development', 2), receipt('sessions', 0),
    receipt('ai-chats', 0), receipt('operations', 4), receipt('calendar', 7),
    receipt('operations', 0),
  ],
};
const truth = {
  sources: [
    decision('ai-chats', 'empty'), decision('calendar', 'duplicate'),
    decision('development', 'present'), decision('documents', 'present'),
    decision('mail', 'empty'), decision('messages', 'missing'),
    decision('notes', 'empty'), decision('operations', 'duplicate'),
    decision('projects', 'present'), decision('reminders', 'missing'),
    decision('sessions', 'duplicate'), decision('tasks', 'missing'),
  ],
  totals: { present: 3, empty: 3, missing: 3, duplicate: 3 },
};

function invoke(input, args = audit) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'export-inventory-')));
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, shell: false, timeout: 10000, maxBuffer: 256 * 1024, encoding: 'utf8',
      env: { HOME: cwd, TMPDIR: cwd, XDG_DATA_HOME: cwd, XDG_CONFIG_HOME: cwd },
      input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
    });
    assert.ok(!result.error && result.signal === null, 'CLI failed to finish normally');
    assert.equal(readdirSync(cwd).length, 0, 'CLI left files in its empty workspace');
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Never pass child output or user-controlled keys to assertion diagnostics.
function parseReport(result) {
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function check(result, code, expected) {
  assert.equal(result.status, code);
  assert.equal(result.stderr.length, 0);
  assert.ok(isDeepStrictEqual(parseReport(result), expected), 'unexpected receipt report');
}

function reject(input, args = audit) {
  checkRejection(invoke(input, args));
}

function checkRejection(result) {
  assert.equal(result.stderr.length, 0);
  assert.equal(result.status, 2);
  assert.equal(result.stdout.length, 0);
  assert.ok(!/CANARY|43817|--queue|--loader|--data|--store|--dry-run|\bmail\b|\bmessages\b|"received"|"expected"|__proto__/i
    .test(result.stderr), 'diagnostic repeated input or options');
}

// Run this measurement alone with --test-name-pattern="measure receipts".
// Missing, repeated or incorrectly classified decisions each cost one miss per category.
function measure(t) {
  const result = invoke(mixed);
  const report = parseReport(result);
  const rows = Array.isArray(report?.sources) ? report.sources : [];
  const misses = truth.sources.filter(({ source, status }) => {
    const matches = rows.filter(row => row?.source === source);
    return matches.length !== 1 || matches[0].status !== status;
  }).length;
  t.diagnostic('receipt misses = ' + misses + '/12');
  return { result, misses };
}

test('measure receipts on the fixed twelve-category fixture', t => {
  const { result, misses } = measure(t);
  if (result.status === 2) {
    assert.ok(result.stderr.includes("unknown verb 'audit-exports'"));
    assert.equal(result.stdout.length, 0);
    assert.equal(misses, 12);
  } else {
    check(result, 1, truth);
    assert.equal(misses, 0);
  }
});

test('reduce the prior twelve absent decisions by at least 86% with zero misses', t => {
  const { result, misses } = measure(t);
  const baseline = 12; // Prior CLI rejects the verb and emits no ledger.
  assert.ok((baseline - misses) * 100 >= 86 * baseline);
  assert.equal(misses, 0);
  check(result, 1, truth);
  const replay = invoke({
    expected: [...mixed.expected].reverse(), received: [...mixed.received].reverse(),
  });
  check(replay, 1, truth);
  assert.ok(replay.stdout === result.stdout, 'reordered input changed output');
});

test('all missing and all present use ASCII order and exact totals', () => {
  const expected = mixed.expected;
  const sorted = [...expected].sort();
  check(invoke({ expected, received: [] }), 1, {
    sources: sorted.map(source => decision(source, 'missing')),
    totals: { present: 0, empty: 0, missing: 12, duplicate: 0 },
  });
  check(invoke({ expected, received: expected.map(s => receipt(s, Number.MAX_SAFE_INTEGER)) }), 0, {
    sources: sorted.map(source => decision(source, 'present')),
    totals: { present: 12, empty: 0, missing: 0, duplicate: 0 },
  });
});

const single = { expected: ['mail'], received: [receipt('mail', 0)] };
test('empty, duplicate and missing receipts independently require attention', () => {
  check(invoke(single), 1, {
    sources: [decision('mail', 'empty')],
    totals: { present: 0, empty: 1, missing: 0, duplicate: 0 },
  });
  check(invoke({ ...single, received: [receipt('mail', 1), receipt('mail', 1)] }), 1, {
    sources: [decision('mail', 'duplicate')],
    totals: { present: 0, empty: 0, missing: 0, duplicate: 1 },
  });
  check(invoke({ ...single, expected: ['mail', 'messages'] }), 1, {
    sources: [decision('mail', 'empty'), decision('messages', 'missing')],
    totals: { present: 0, empty: 1, missing: 1, duplicate: 0 },
  });
});

test('64 KiB includes trailing whitespace and is inclusive', () => {
  const exact = JSON.stringify(single).padEnd(65536, ' ');
  const result = invoke(exact);
  check(result, 1, {
    sources: [decision('mail', 'empty')],
    totals: { present: 0, empty: 1, missing: 0, duplicate: 0 },
  });
  reject(exact + '\n');
});

test('reject malformed UTF-8, JSON, unknown keys and invalid shapes without echo', () => {
  for (const input of [
    '', ' ', '{"CANARY":', JSON.stringify(single) + '{}', Buffer.from([0xff, 0xfe]),
    null, [], {}, { expected: ['mail'] }, { received: [] },
    { ...single, CANARY: 43817 }, { ...single, received: {} },
    '{"expected":["mail"],"received":[],"__proto__":{}}',
  ]) reject(input);
  for (const expected of [[], ['mail', 'mail'], ['CANARY'], ['Mail'], [null], 'mail', {}]) {
    reject({ expected, received: [] });
  }
  for (const row of [
    null, [], 'mail', {}, { source: 'mail' }, { count: 1 },
    receipt('CANARY', 1), receipt('messages', 1), receipt(1, 1),
    { ...receipt('mail', 1), body: 'CANARY' }, { ...receipt('mail', 1), CANARY: 1 },
    ...[-1, 0.5, 2 ** 53, '1', true, null, [], {}].map(n => receipt('mail', n)),
  ]) reject({ ...single, received: [row] });
});

test('only the exact audit flags are accepted, with no path or loader fallback', () => {
  reject(single, ['audit-exports']);
  for (const extra of [
    ['--json'], ['--CANARY'], ['CANARY'], ['--queue', 'CANARY'], ['--data', 'CANARY'],
    ['--loader', 'CANARY'], ['--project', 'CANARY'], ['--dry-run'], ['--store'],
  ]) reject(single, [...audit, ...extra]);
});

test('legacy bridge help and required option checks still ignore audit stdin', () => {
  const help = invoke('CANARY', ['help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('--queue <file> --data <dir>'));
  // A usage refusal is one fixed code and sentence, then the usage text. It never repeats an argument.
  const refusal = (code, sentence) => 'knowledge: ' + code + ': ' + sentence + '\n\n' + help.stdout;
  const missing = refusal('required_option_missing', 'that verb needs an option that was not given');
  for (const [verb, flag, ...others] of [
    ['import', '--queue', '--data'], ['context', '--data', '--project', '--loader'], ['restore', '--data'],
  ]) {
    // The code does not name the option, so the second call leaves out only this one.
    for (const given of [[], others.flatMap(name => [name, 'CANARY'])]) {
      const result = invoke(single, [verb, '--json', ...given]);
      assert.equal(result.status, 2);
      assert.ok(result.stderr === missing, 'unexpected refusal for ' + verb + ' without ' + flag);
    }
  }
  const bad = invoke(single, ['import', '--queue']);
  assert.equal(bad.status, 2);
  assert.ok(bad.stderr === refusal('option_needs_a_value', 'an option that takes a value was given none'),
    'unexpected refusal for an option without a value');
});

// Keep the original number spelling until the CLI reads stdin.
function rawMail(token) {
  return '{"expected":["mail"],"received":[{"source":"mail","count":' + token + '}]}';
}

test('measure count false admissions on three imprecise number tokens', t => {
  const tokens = ['1.00000000000000001', '1e-400', '-1e-400'];
  const results = tokens.map(token => invoke(rawMail(token)));
  const admissions = results.filter(({ status }) => status === 0 || status === 1).length;
  t.diagnostic('count false admissions = ' + admissions + '/3');
  assert.ok((3 - admissions) * 100 >= 86 * 3);
  assert.equal(admissions, 0);
  for (const result of results) checkRejection(result);
});

test('reject duplicate literal and escaped member names at either depth', () => {
  for (const key of ['expected', String.raw`exp\u0065cted`]) {
    reject(`{"expected":["mail"],"${key}":["mail"],"received":[]}`);
  }
  for (const key of ['received', String.raw`receiv\u0065d`]) {
    reject(`{"${key}":[],"expected":["mail"],"received":[]}`);
  }
  for (const key of ['source', String.raw`sour\u0063e`]) {
    reject(`{"expected":["mail"],"received":[{"source":"mail","count":1,"${key}":"mail"}]}`);
  }
  for (const key of ['count', String.raw`co\u0075nt`]) {
    reject(`{"expected":["mail"],"received":[{"${key}":0,"source":"mail","count":1}]}`);
  }
});

const zeros = '0'.repeat(4096);

test('reject fractional and out-of-range raw counts even near safe integers', () => {
  for (const token of [
    '9007199254740991.1', '9007199254740992', '90071992547409920e-1',
    '1e400', '-10e-1', '1.' + zeros + '1', '1' + zeros + '1e-4097',
  ]) reject(rawMail(token));
  reject(String.raw`{"rece\u0069ved":[{"\u0063ount":1e-400,"source":"mail"}],"expected":["mail"]}`);
});

test('accept exact integer equivalents and escaped keys in either order', () => {
  const present = {
    sources: [decision('mail', 'present')],
    totals: { present: 1, empty: 0, missing: 0, duplicate: 0 },
  };
  for (const token of [
    '1.00', '0.125E+3', '10e-1', '9007199254740991.0', '90071992547409910e-1',
    '1' + zeros + 'e-4096', '0.' + zeros + '1e4097',
  ]) check(invoke(rawMail(token)), 0, present);
  for (const token of ['0', '-0', '0.000', '-0.00E-400', '0e+4096']) {
    check(invoke(rawMail(token)), 1, {
      sources: [decision('mail', 'empty')],
      totals: { present: 0, empty: 1, missing: 0, duplicate: 0 },
    });
  }
  check(invoke(String.raw`{"\u0072eceived":[{"c\u006funt":1.0,"sour\u0063e":"mail"}],"exp\u0065cted":["mail"]}`), 0, present);
  check(invoke(String.raw`{"\u0065xpected":["mail"],"receiv\u0065d":[{"\u0073ource":"mail","coun\u0074":10e-1}]}`), 0, present);
});
