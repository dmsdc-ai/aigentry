// Cases for .github/ct/summarize.mjs. Revision 5g gave this tool a testable core
// (`summarize`) so the path rule it now obeys can be asserted; the file's behaviour
// on a log is unchanged and is asserted here too, so the port cannot have moved it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { summarize } from './summarize.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'summarize-root-'));
fs.writeFileSync(path.join(root, 'tap.log'), '# tests 7\n# pass 6\n# fail 1\n# skipped 0\n');
fs.writeFileSync(path.join(root, 'empty.log'), '# tests 0\n# pass 0\n# fail 0\n# skipped 0\n');
fs.writeFileSync(path.join(path.dirname(root), 'summarize-outside.log'), '# tests 1\n# pass 1\n');

describe('summarize: an argument that leaves the checkout is refused', () => {
  it('refuses ../outside and reads nothing', () => {
    const r = summarize(['ct', '../summarize-outside.log'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
    assert.equal(r.out, '');
  });

  it('refuses an absolute path outside the root', () => {
    const r = summarize(['ct', path.join(path.dirname(root), 'summarize-outside.log')], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('reads a path inside the root', () => {
    const r = summarize(['ct', 'tap.log'], root);
    assert.match(r.out, /\| ct \| 6 \| 1 \| 0 \| 0 \|/);
  });
});

describe('summarize: what it said before the path rule, it still says', () => {
  it('fails the run when the suite failed', () => {
    assert.equal(summarize(['ct', 'tap.log'], root).code, 1);
  });

  it('fails the run when zero tests ran — a green run on an empty suite is not evidence', () => {
    const r = summarize(['ct', 'empty.log'], root);
    assert.equal(r.code, 1);
    assert.match(r.err, /zero tests ran/);
  });

  it('says so when the log is missing, rather than printing an empty table', () => {
    const r = summarize(['ct', 'nothing.log'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /does not exist under the repository/);
  });

  it('refuses the wrong usage with its own code', () => {
    assert.equal(summarize(['ct'], root).code, 2);
  });
});

// Five journeys are out of reach, and the assertion of each is that its gap is still there. So the log
// says 90 of 90, and the common table showed that as 90 journeys passed and none out of reach.
describe('summarize: the log of the journeys counts assertions, and says so', () => {
  const log = (name, totals) => {
    fs.writeFileSync(path.join(root, name), Object.entries(totals).map(([kind, count]) => `# ${kind} ${count}\n`).join(''));
    return name;
  };
  const MIXED = log('mixed.log', { tests: 21, suites: 0, pass: 11, fail: 1, cancelled: 2, skipped: 3, todo: 4 });

  for (const [what, file, code, ...counts] of [
    ['a whole run', log('whole.log', { tests: 90, pass: 90, fail: 0, cancelled: 0, skipped: 0, todo: 0 }), 0, 90, 0, 0, 0, 0],
    ['one of everything', MIXED, 1, 11, 1, 3, 2, 4],
    // This tool fails no suite for these two. The verdict on the next line of the step does.
    ['cancelled and todo', log('late.log', { tests: 8, pass: 5, fail: 0, cancelled: 2, skipped: 0, todo: 1 }), 0, 5, 0, 0, 2, 1],
    ['a log without the other totals', log('short.log', { tests: 3, pass: 3 }), 0, 3, 0, 0, 0, 0],
    ['an empty run', 'empty.log', 1, 0, 0, 0, 0, 0],
  ]) {
    it(`${what}: one table, every count under its name, and the exit of any other suite`, () => {
      const r = summarize(['journeys', file], root);
      const [head, rule = [], ...rows] = r.out.trim().split('\n').map((line) => line.slice(2, -2).split(' | '));
      assert.deepEqual(head, ['TAP assertions', 'passed', 'failed', 'skipped', 'cancelled', 'todo']);
      assert.equal(rule.length, head.length);
      assert.ok(rule.every((cell) => /^:?-+:?$/.test(cell)), r.out);
      assert.deepEqual(rows, [['journeys', ...counts.map(String)]]);
      const other = summarize(['ct', file], root);
      assert.equal(r.code, code);
      assert.equal(other.code, code);
      assert.equal(r.err, other.err.replace(/^ct:/, 'journeys:'));
    });
  }

  it('leaves the table of every other suite as it was, to the byte', () => {
    for (const suite of ['ct', 'acceptance', 'compat-all-linux', 'journeys-next']) {
      assert.deepEqual(summarize([suite, MIXED], root), {
        code: 1,
        out: '| suite | passed | failed | skipped | not reachable |\n'
          + '| --- | ---: | ---: | ---: | ---: |\n'
          + `| ${suite} | 11 | 1 | 3 | 6 |\n`,
        err: '',
      });
    }
  });

  it('refuses a missing log and a missing argument as before, and prints no table', () => {
    for (const [code, ...rest] of [[3, 'nothing.log'], [3, '../summarize-outside.log'], [2]]) {
      const r = summarize(['journeys', ...rest], root);
      assert.equal(r.code, code);
      assert.equal(r.out, '');
    }
  });
});
