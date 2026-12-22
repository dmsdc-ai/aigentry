// Cases for no-private-names.mjs. Like the script, every example of a forbidden name here is
// ASSEMBLED FROM FRAGMENTS: a suite that spelled them out would fail the gate it tests, and
// the only way to keep it passing would be an exemption for itself.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { findPrivateNames, main } from './no-private-names.mjs';

const a = (...parts) => parts.join('');
const SID = a('r', '7', '5', 'name', '-', '1');
const REPORT = a('Wave', '28', 'Review');
const UNIT = a('U', '31');
const RUNPATH = a('..', '/', 'in', '/', 'cand', '2');

describe('no-private-names: what a committed file may not carry', () => {
  it('passes a comment that states the rule and the role in plain words', () => {
    const text = '# The tester owns this fixture; the entry owner flips the row with it.\n';
    assert.deepEqual(findPrivateNames(text), []);
  });

  it('catches a session id used as an owner', () => {
    const hits = findPrivateNames(`owner\t${SID}\n`);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].what, 'a session id');
  });

  it('catches a review report name, and the finding label beside it', () => {
    const hits = findPrivateNames(`# ${REPORT} ${a('finding', ' ', '3')} says so\n`);
    assert.deepEqual(hits.map((h) => h.what).sort(), ['a finding label', 'a report name']);
  });

  it('catches a unit number used as an owner', () => {
    assert.equal(findPrivateNames(`${UNIT}\twin32\n`)[0].what, 'a unit number');
  });

  it('catches a path outside the repository', () => {
    const what = findPrivateNames(`# measured against ${RUNPATH}\n`).map((h) => h.what);
    assert.ok(what.includes('a path outside the repository'), what.join(', '));
  });

  it('catches a tracker item', () => {
    assert.equal(findPrivateNames(a('# see ', '#', '1384', '\n'))[0].what, 'a tracker item');
  });

  it('reports the line number, so a sweep is mechanical', () => {
    const hits = findPrivateNames(`ok\nok\nowner\t${SID}\n`, 'f.tsv');
    assert.equal(hits[0].line, 3);
    assert.equal(hits[0].file, 'f.tsv');
  });

  it('leaves version and count tokens alone', () => {
    const text = 'actions/checkout v4.4.0, node 20.11.0, 1389 cases over 46 targets, floor 1250\n';
    assert.deepEqual(findPrivateNames(text), []);
  });

  it('exits 1 and names each one, or exits 0 and says so', () => {
    const bad = main([fileURLToPath(new URL('./no-private-names.test.mjs', import.meta.url))]);
    assert.equal(bad.code, 0, bad.out);
    assert.match(bad.out, /no private names/);
  });
});

// The gate applied to the revision that carries it. This is the case the sweep had to turn
// green: it reads every committed file beside it, so a name reintroduced anywhere in the set
// fails here rather than in a review months later.
describe('no-private-names: every committed file of this revision', () => {
  const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
  const walk = (dir) => {
    const out = [];
    for (const entry of readdirSync(dir)) {
      const p = path.join(dir, entry);
      if (statSync(p).isDirectory()) out.push(...walk(p));
      else out.push(p);
    }
    return out;
  };

  it('carries no private name at all', () => {
    const files = walk(root).filter((p) => !p.endsWith('MANIFEST.md') && !p.endsWith('.diff'));
    assert.ok(files.length >= 10, `only ${files.length} files found under ${root}`);
    const hits = [];
    for (const f of files) hits.push(...findPrivateNames(readFileSync(f, 'utf8'), path.relative(root, f)));
    assert.deepEqual(
      hits.map((h) => `${h.file}:${h.line} ${h.what} (${h.token})`),
      [],
      `${hits.length} private names remain`
    );
  });
});

// REVISION 5g. The scanner used to read whatever path it was handed. It reads the
// repository it runs in; anything else is refused by name, with exit code 3.
describe('no-private-names: an argument that leaves the checkout is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npn-root-'));
  fs.writeFileSync(path.join(root, 'clean.txt'), 'the tester owns this row\n');
  fs.writeFileSync(path.join(path.dirname(root), 'npn-outside.txt'), 'nothing to see\n');

  it('refuses ../outside and reads nothing', () => {
    const r = main(['../npn-outside.txt'], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
    assert.equal(r.out, '');
  });

  it('refuses an absolute path outside the root', () => {
    const r = main([path.join(path.dirname(root), 'npn-outside.txt')], root);
    assert.equal(r.code, 3);
    assert.match(r.err, /outside the repository/);
  });

  it('reads a path inside the root', () => {
    const r = main(['clean.txt'], root);
    assert.equal(r.code, 0);
    assert.match(r.out, /no private names in 1 file/);
  });
});
