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
