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
import { findPrivateNames, main, readOwnedFiles } from './no-private-names.mjs';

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

// MEASURED ON THE FIRST HOSTED RUN. The case that scanned "every committed file" walked the
// whole checkout and reported 7454 names: 2307 of them in .git/objects (binary pack data,
// where any two bytes can look like a label), and the rest in trees this revision does not
// own — docs/plans, runtime/src, brand/social, another owner's suites. In the sandbox there
// was no .git and no other tree, so the case could not see it.
//
// THE RULE. This gate reads exactly the files this workflow revision owns, named in a
// committed list beside it. Never .git/, never binary data, never another owner's file:
// their names are their gate, not this one.
describe('no-private-names: the owned list, and nothing else', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'npn-checkout-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.join(fixture, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(fixture, rel), text);
  };
  // A .git holding bytes that match the shapes, exactly as a real index and pack do.
  // The letters are built one character at a time: spelled out, this suite would carry the
  // very shapes it forbids, and the gate that reads it would be right to refuse it.
  const letters = [['E', 5], ['D', 8], ['B', 5], ['E', 4], ['G', 2]].map(([c, n]) => a(c, String(n))).join(' ');
  write('.git/index', `DIRC\u0000\u0000${letters}\u0000\u0000`);
  write('.git/objects/pack/pack-365bba84.idx', `\u00ff tOc ${letters}\u0000`);
  // Another owner's file, carrying a name that is their gate and not this one.
  write('docs/plans/some-plan.md', `owned by someone else: ${SID} saw ${a('finding', ' ', '3')} in ${REPORT}\n`);
  write('runtime/src/lib.rs', `// ${UNIT} keeps this leg red\n`);
  // The files this revision owns.
  write('.github/ci/owned.txt', '.github/ci/a.mjs\n.github/ci/b.tsv\n');
  write('.github/ci/a.mjs', '// the tester owns this row\n');
  write('.github/ci/b.tsv', 'piece\towner\nx\tthe entry owner\n');

  it('reads the list of owned paths, not the directory tree', () => {
    const owned = readOwnedFiles(fs.readFileSync(path.join(fixture, '.github/ci/owned.txt'), 'utf8'));
    assert.deepEqual(owned, ['.github/ci/a.mjs', '.github/ci/b.tsv']);
  });

  it('finds nothing, although the checkout is full of matching bytes', () => {
    const r = main(['.github/ci/a.mjs', '.github/ci/b.tsv'], fixture);
    assert.equal(r.code, 0, r.out);
  });

  it('refuses to read anything under .git, even when asked by name', () => {
    const r = main(['.git/index'], fixture);
    assert.equal(r.code, 3);
    assert.match(r.err, /\.git/);
  });

  it('refuses binary data rather than reporting shapes found in it', () => {
    write('.github/ci/blob.bin', `${letters}\u0000binary`);
    const r = main(['.github/ci/blob.bin'], fixture);
    assert.equal(r.code, 3);
    assert.match(r.err, /not text/);
  });

  it("says nothing about another owner's file, because it never reads it", () => {
    const owned = readOwnedFiles(fs.readFileSync(path.join(fixture, '.github/ci/owned.txt'), 'utf8'));
    assert.ok(!owned.some((f) => f.startsWith('docs/') || f.startsWith('runtime/')));
  });
});

// The gate applied to the revision that carries it — the replacement for the case that
// walked the checkout. It reads .github/ci/owned-files.txt, which names exactly the files
// this revision owns, so a name reintroduced in any of them fails here; and it checks the
// list against the revision, so a file added without being listed fails here too.
describe('no-private-names: every file this revision owns', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = path.resolve(here, '..', '..');
  const owned = readOwnedFiles(readFileSync(path.join(here, 'owned-files.txt'), 'utf8'));

  it('the list names the files that are actually here, and no others', () => {
    const missing = owned.filter((f) => !fs.existsSync(path.join(root, f)));
    assert.deepEqual(missing, [], 'listed but not in the tree');
  });

  it('every owned path is relative, inside the repository, and never .git', () => {
    for (const f of owned) {
      assert.ok(!path.isAbsolute(f), `${f} is absolute`);
      assert.ok(!f.split('/').includes('..'), `${f} climbs out`);
      assert.ok(!f.split('/').includes('.git'), `${f} is git's own storage`);
    }
  });

  it('carries no private name in any of them', () => {
    const r = main(owned, root);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, new RegExp(`no private names in ${owned.length} file`));
  });
});

// The other direction: a file added to one of this revision's own directories without being
// listed would otherwise be scanned by nobody. Only the directories this revision owns are
// walked here — never the checkout, never .git.
describe('no-private-names: the list cannot fall behind the revision', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = path.resolve(here, '..', '..');
  // MEASURED when this case was first replayed against a real checkout: scripts/, test/ and
  // .github/workflows/ are SHARED with main, which keeps its own files there (readme-regen.yml,
  // gen-readme.mjs, nine suites). Only these two directories belong to this revision whole, so
  // only these two can be walked; everything else this revision owns is named on the list, and
  // the case above proves each listed path exists.
  const OWNED_DIRS = ['.github/ci', '.github/ct'];
  const owned = new Set(readOwnedFiles(readFileSync(path.join(here, 'owned-files.txt'), 'utf8')));

  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return [];
    return readdirSync(abs).flatMap((e) =>
      statSync(path.join(abs, e)).isDirectory() ? walk(path.join(rel, e)) : [path.join(rel, e)]
    );
  };

  it('every file in the directories this revision owns is on the list', () => {
    const unlisted = OWNED_DIRS.flatMap(walk).filter((f) => !owned.has(f));
    assert.deepEqual(unlisted, [], 'in the tree but not on the list');
  });
});

// REVIEW OF REVISION 5i, first residual. The two walked directories are caught both ways,
// but `scripts/`, `test/` and `.github/workflows/` are SHARED with main: a file this
// revision later adds there would be on nobody's list and scanned by nobody, and the only
// thing saying so was a comment. So the shared directories are accounted for file by file:
// every path in them is either ours (owned-files.txt) or main's (not-ours.txt), and a path
// that is neither fails here — it is new, and whoever added it must say whose it is.
describe('no-private-names: the shared directories are accounted for, file by file', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = path.resolve(here, '..', '..');
  const ours = new Set(readOwnedFiles(readFileSync(path.join(here, 'owned-files.txt'), 'utf8')));
  const theirs = new Set(readOwnedFiles(readFileSync(path.join(here, 'not-ours.txt'), 'utf8')));
  const SHARED = ['scripts', 'test', '.github/workflows'];

  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return [];
    return readdirSync(abs).flatMap((e) =>
      statSync(path.join(abs, e)).isDirectory() ? walk(path.join(rel, e)) : [path.join(rel, e)]
    );
  };

  it('no file in a shared directory belongs to nobody', () => {
    const orphans = SHARED.flatMap(walk).filter((f) => !ours.has(f) && !theirs.has(f));
    assert.deepEqual(orphans, [], 'in a shared directory and on neither list');
  });

  it('the two lists never claim the same file', () => {
    const both = [...ours].filter((f) => theirs.has(f));
    assert.deepEqual(both, [], 'claimed by both lists');
  });

  it("main's list names only files in the shared directories, and none of ours", () => {
    for (const f of theirs) {
      assert.ok(SHARED.some((d) => f.startsWith(`${d}/`)), `${f} is not in a shared directory`);
      assert.ok(!ours.has(f), `${f} is on both lists`);
    }
  });
});
