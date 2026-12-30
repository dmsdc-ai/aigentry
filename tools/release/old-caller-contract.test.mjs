// What the comparison with 0.2.0 must notice. The answers here are recorded; nothing is started.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { judge, readContract } from './old-caller-contract.mjs';

const HEADER = 'id\targv\tcompare\tallowed\texpect\tnote\n';
const row = (compare, allowed = 'no', expect = '-') => readContract(`${HEADER}x\tstatus\t${compare}\t${allowed}\t${expect}\twhy\n`)[0];
const answer = (code, out = '') => ({ code, out });

describe('the committed table', () => {
  const rows = readContract(readFileSync(new URL('./old-caller-contract.tsv', import.meta.url), 'utf8'));

  it('asks ten different questions', () => {
    assert.equal(new Set(rows.map((r) => r.id)).size, 10);
    assert.deepEqual(rows.find((r) => r.id === 'bare').argv, []);
  });

  it('allows a difference in two of them only', () => {
    assert.deepEqual(rows.filter((r) => r.allowed).map((r) => r.id), ['version-text', 'runtime-help']);
  });
});

describe('a verdict for each row', () => {
  it('compares exactly what the row names', () => {
    assert.equal(judge(row('exit'), answer(0, 'a'), answer(0, 'b')).ok, true);
    assert.equal(judge(row('exit'), answer(1), answer(0)).ok, false);
    assert.equal(judge(row('wording'), answer(1, 'a'), answer(0, 'a')).ok, true);
    assert.equal(judge(row('both'), answer(0, 'a'), answer(0, 'b')).ok, false);
  });

  it('"kept" allows added lines and longer lines, and names a line that is gone', () => {
    const before = answer(0, 'Usage:\n  status [--json]\n');
    assert.equal(judge(row('kept'), answer(0, 'Usage:\n  new\n  status [--json] [--more]\n'), before).ok, true);
    const gone = judge(row('kept'), answer(0, 'Usage:\n  new\n'), before);
    assert.equal(gone.ok, false);
    assert.match(gone.said, /no longer printed: status \[--json\]/);
  });

  it('reports a difference the table allows, and lets it pass', () => {
    const verdict = judge(row('exit', 'yes'), answer(0), answer(1));
    assert.equal(verdict.ok, true);
    assert.match(verdict.said, /differs, as the table allows: exit 0, was 1/);
  });

  it('never takes silence for agreement', () => {
    assert.match(judge(row('exit', 'yes'), answer(null), answer(null)).said, /the candidate gave no answer/);
    assert.match(judge(row('both', 'no', 'Usage'), answer(0, 'x'), answer(0, 'x')).said, /does not print/);
  });

  it('refuses a table it cannot read', () => {
    assert.throws(() => readContract('id\targv\n'), /the header is not/);
    assert.throws(() => row('similar'), /is not a comparison/);
    assert.throws(() => row('exit', 'maybe'), /allowed is/);
  });
});
