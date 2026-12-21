'use strict';
/**
 * Result recording and legible reporting.
 *
 * One result per check with an explicit status:
 *   pass          the expectation was observed
 *   fail          the product violated the expectation (expected/actual given)
 *   inconclusive  the harness could not observe it (control missing, skipped)
 *   blocked       the run could not reach this check at all
 * Nothing is ever recorded as "probably". Every failure carries where it
 * happened, how the element was reached and the screenshot taken at the moment
 * it broke.
 */
const fs = require('node:fs');
const path = require('node:path');
const { CheckFailure, Inconclusive } = require('./errors.cjs');

const STATUS_ORDER = ['pass', 'fail', 'inconclusive', 'blocked'];

function createRecorder(spec) {
  const runDir = spec.runDir;
  const screensDir = path.join(runDir, 'screens');
  fs.mkdirSync(screensDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(screensDir, 0o700);

  /** @type {Array<object>} */
  const results = [];
  let shotCounter = 0;

  function printLine(line) {
    process.stdout.write(`${line}\n`);
  }

  async function screenshot(page, name) {
    if (!page) return null;
    shotCounter += 1;
    const safe = String(name).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
    const file = path.join(screensDir, `${String(shotCounter).padStart(2, '0')}-${safe}.png`);
    try {
      await page.screenshot({ path: file, fullPage: false });
      return path.relative(runDir, file);
    } catch (error) {
      return null;
    }
  }

  /**
   * Run one check and record exactly one result.
   * @param {object} check {id, title, expectation}
   * @param {object} context passed to the check body
   * @param {(context:object, step:object)=>Promise<void>} body
   */
  async function run(check, context, body) {
    const started = Date.now();
    const notes = [];
    const evidence = {};
    const shots = [];
    const page = context && context.page ? context.page : null;
    const step = {
      note: message => notes.push(String(message)),
      evidence: (key, value) => {
        evidence[key] = value;
      },
      shot: async name => {
        const file = await screenshot(page, `${check.id}-${name}`);
        if (file) shots.push(file);
        return file;
      },
    };

    let result;
    try {
      await body(context, step);
      result = { status: 'pass' };
    } catch (error) {
      const file = await screenshot(page, `${check.id}-FAIL`);
      if (file) shots.push(file);
      if (error instanceof CheckFailure) {
        result = { status: 'fail', message: error.message, detail: error.detail };
      } else if (error instanceof Inconclusive) {
        result = { status: 'inconclusive', message: error.message, detail: error.detail };
      } else {
        result = {
          status: 'fail',
          message: `harness error while checking: ${error && error.message ? error.message : String(error)}`,
          detail: { kind: 'harness-error', stack: error && error.stack ? error.stack.split('\n').slice(0, 6).join('\n') : null },
        };
      }
    }

    const entry = {
      id: check.id,
      title: check.title,
      expectation: check.expectation || null,
      profile: context && context.profile ? context.profile.id : 'api',
      ms: Date.now() - started,
      notes,
      evidence,
      screenshots: shots,
      ...result,
    };
    results.push(entry);
    printLine(formatEntry(entry));
    return entry;
  }

  function blocked(check, reason, detail) {
    const entry = {
      id: check.id,
      title: check.title,
      expectation: check.expectation || null,
      profile: (detail && detail.profile) || 'api',
      ms: 0,
      notes: [],
      evidence: {},
      screenshots: [],
      status: 'blocked',
      message: reason,
      detail: detail || {},
    };
    results.push(entry);
    printLine(formatEntry(entry));
    return entry;
  }

  function counts() {
    const tally = { pass: 0, fail: 0, inconclusive: 0, blocked: 0 };
    for (const entry of results) tally[entry.status] += 1;
    return tally;
  }

  return { run, blocked, results, counts, screenshot, runDir, screensDir, printLine };
}

function formatEntry(entry) {
  const head = `[${entry.status.toUpperCase().padEnd(12)}] ${entry.profile}/${entry.id} — ${entry.title} (${entry.ms} ms)`;
  if (entry.status === 'pass') return head;
  const lines = [head];
  if (entry.message) lines.push(`    reason:   ${entry.message}`);
  const detail = entry.detail || {};
  if (detail.expected !== undefined) lines.push(`    expected: ${render(detail.expected)}`);
  if (detail.actual !== undefined) lines.push(`    actual:   ${render(detail.actual)}`);
  if (detail.where) lines.push(`    where:    ${detail.where}`);
  if (detail.via) lines.push(`    via:      ${detail.via}`);
  if (Array.isArray(detail.problems)) for (const problem of detail.problems.slice(0, 12)) lines.push(`    problem:  ${problem}`);
  if (Array.isArray(detail.tried)) lines.push(`    tried:    ${detail.tried.join(' | ')}`);
  if (Array.isArray(detail.remedies)) for (const remedy of detail.remedies.slice(0, 8)) lines.push(`    remedy:   ${remedy}`);
  if (detail.stack) lines.push(detail.stack.split('\n').map(line => `    ${line}`).join('\n'));
  // The notes say which strategy reached each control. On a failure that is the
  // difference between "the product is broken" and "the harness drove the wrong
  // element", so they are printed here and not only kept in report.json.
  for (const note of (entry.notes || []).slice(0, 12)) lines.push(`    note:     ${note}`);
  for (const file of entry.screenshots) lines.push(`    screen:   ${file}`);
  return lines.join('\n');
}

function render(value) {
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  try {
    const json = JSON.stringify(value);
    return json && json.length > 300 ? `${json.slice(0, 300)}…` : String(json);
  } catch (error) {
    return String(value);
  }
}

/** Write report.json and report.txt; returns the two paths. */
function writeReport(recorder, header, extras) {
  const tally = recorder.counts();
  const payload = {
    harness: 'aigentry-v4-browser-qa',
    startedAt: header.startedAt,
    finishedAt: new Date().toISOString(),
    target: header.target,
    runtime: header.runtime,
    profiles: header.profiles,
    summary: tally,
    exitCode: extras && Number.isInteger(extras.exitCode) ? extras.exitCode : exitCodeFor(tally),
    results: recorder.results,
    ...(extras || {}),
  };
  const jsonPath = path.join(recorder.runDir, 'report.json');
  const textPath = path.join(recorder.runDir, 'report.txt');
  fs.writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(textPath, renderText(payload, header, extras), { mode: 0o600 });
  return { jsonPath, textPath, payload };
}

function renderText(payload, header, extras) {
  const lines = [];
  lines.push('aigentry v4 — browser QA harness report');
  lines.push(`run:      ${payload.startedAt} -> ${payload.finishedAt}`);
  lines.push(`app:      ${header.target.appDir}`);
  lines.push(`server:   ${header.target.serverEntry}`);
  lines.push(`web:      ${header.target.webEntry}`);
  lines.push(`origin:   ${header.target.origin || '(backend not started)'}`);
  lines.push(`data:     ${header.target.dataDir} (ephemeral, synthetic only)`);
  lines.push(`browser:  ${header.runtime.browser} (${header.runtime.browserSource})`);
  lines.push(`playwright: ${header.runtime.playwrightVersion || 'unknown'} from ${header.runtime.playwrightFrom}`);
  lines.push(`profiles: ${header.profiles.map(profile => `${profile.id} ${profile.viewport.width}x${profile.viewport.height}`).join(', ')}`);
  lines.push('');
  if (extras && extras.blocked) {
    lines.push(`BLOCKED:  ${extras.blocked.reason}`);
    for (const remedy of extras.blocked.remedies || []) lines.push(`          ${remedy}`);
    lines.push('          No check below was observed in this run.');
    lines.push('');
  }
  for (const entry of payload.results) lines.push(formatEntry(entry));
  lines.push('');
  if (extras && extras.network) {
    lines.push(`network:  ${extras.network.requestCount} request(s), ${extras.network.externalAttempts} off-origin attempt(s) blocked`);
    for (const violation of extras.network.violations) lines.push(`          blocked ${violation.method} ${violation.url} (${violation.reason})`);
  }
  if (extras && extras.backendLog) {
    lines.push('');
    lines.push('backend output (tail):');
    for (const line of String(extras.backendLog).split('\n').slice(-25)) lines.push(`    ${line}`);
  }
  lines.push('');
  const tally = payload.summary;
  lines.push(`summary:  ${STATUS_ORDER.map(status => `${tally[status]} ${status}`).join(' · ')}`);
  lines.push(`exit:     ${payload.exitCode}`);
  lines.push('');
  lines.push('A pass means the stated expectation was observed in this run on this build.');
  lines.push('An inconclusive result means the harness could not observe it and is not a pass.');
  return `${lines.join('\n')}\n`;
}

function exitCodeFor(tally) {
  if (tally.fail > 0) return 1;
  if (tally.blocked > 0) return 3;
  return 0;
}

module.exports = { createRecorder, writeReport, formatEntry, exitCodeFor, STATUS_ORDER };
