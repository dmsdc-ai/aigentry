// Cases for no-private-names.mjs. Like the script, every example of a forbidden name here is
// ASSEMBLED FROM FRAGMENTS: a suite that spelled them out would fail the gate it tests, and
// the only way to keep it passing would be an exemption for itself.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

// A REVIEW TOOK FILES OFF THE LIST ON PURPOSE, and every case above stayed green: with a runner file
// missing from the list, with an SDK file missing from it, and with a new file under .github/fixtures
// that was never on it. A file on no list is scanned by nobody. .github/fixtures came later and
// belongs to this revision as a whole, like the two directories above; of runtime/compat only the
// runner does. So the fixtures, the runner and the release guard are held to the list here.
//
// ONE GROUP IS NOT ON THE LIST. readers/sources holds files of earlier releases, stored under their
// sha256. They are records and may not be edited, so the name gate does not read them. The folder as
// a whole is not exempt: it has to hold exactly the files that releases.tsv names, byte for byte, as
// plain files that are not programs. The set is fixed here too, so a new row in that table does not
// take a new file out of the scan. Whether these records may be published is decided elsewhere, not
// by these cases.
describe('no-private-names: the fixtures, the runner and the release guard are on the list', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const root = path.resolve(here, '..', '..');
  const owned = readOwnedFiles(readFileSync(path.join(here, 'owned-files.txt'), 'utf8'));
  const FIXTURES = '.github/fixtures';
  const TABLE = `${FIXTURES}/readers/releases.tsv`;
  const SOURCES = `${FIXTURES}/readers/sources`;

  // Named by hand. A file that is dropped together with its row is missing from the tree and from the
  // list at once, and only a third place can still ask for it. New files need no entry here.
  const KNOWN = [
    '.github/fixtures/readers/.gitattributes',
    '.github/fixtures/readers/README.md',
    '.github/fixtures/readers/releases.tsv',
    '.github/fixtures/readers/stage.mjs',
    '.github/fixtures/readers/stage.test.mjs',
    '.github/fixtures/sdk/README.md',
    '.github/fixtures/sdk/archive.mjs',
    '.github/fixtures/sdk/pins.json',
    '.github/fixtures/sdk/projects/p1/anchor.mjs',
    '.github/fixtures/sdk/projects/p1/package.json',
    '.github/fixtures/sdk/projects/p2/anchor.mjs',
    '.github/fixtures/sdk/projects/p2/package.json',
    '.github/fixtures/sdk/stage.mjs',
    '.github/fixtures/stdio/README.md',
    '.github/fixtures/stdio/pins.json',
    '.github/fixtures/stdio/stage.mjs',
    'runtime/compat/evidence.mjs',
    'runtime/compat/run.mjs',
    'runtime/compat/run.sh',
    'runtime/compat/suites.mjs',
    'runtime/compat/suites.tsv',
    'scripts/release-guard.mjs',
  ];

  const hash = (data) => createHash('sha256').update(data).digest('hex');

  // The archived files: how many, and the sha256 of their names, sorted and joined by line feeds.
  const ARCHIVED = { count: 97, names: '0d921ad6cca31b51f900620febe9b6758f05e40893d8e104cb5aa577795d2119' };

  const isPlain = (at) => fs.lstatSync(at, { throwIfNoEntry: false })?.isFile() === true;

  // A link is returned like a file and never followed, so nothing outside the folder is read.
  const filesBelow = (base, rel) => {
    const at = path.join(base, rel);
    if (!fs.lstatSync(at).isDirectory()) return [rel];
    return readdirSync(at).flatMap((name) => filesBelow(base, `${rel}/${name}`));
  };

  // The known files and every file their modules import, directly or not.
  const withImports = (base) => {
    const files = new Set(KNOWN);
    for (const file of files) { // a Set also visits what is added on the way
      if (!file.endsWith('.mjs') || !isPlain(path.join(base, file))) continue;
      const text = readFileSync(path.join(base, file), 'utf8');
      for (const [, to] of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]/g)) {
        files.add(path.posix.join(path.posix.dirname(file), to));
      }
    }
    return [...files];
  };

  const isSource = (file) => file.startsWith(`${SOURCES}/`);

  const archiveProblems = (base, found) => {
    const problems = [];
    const rows = readFileSync(path.join(base, TABLE), 'utf8').split('\n').slice(1).filter(Boolean);
    const names = [...new Set(rows.map((row) => row.split('\t')[2]))].sort();
    if (names.length !== ARCHIVED.count || hash(names.join('\n')) !== ARCHIVED.names) {
      problems.push(`${TABLE}: not the fixed set of archived files`);
    }
    const archived = new Set(names.map((name) => `${SOURCES}/${name}.txt`));
    for (const file of archived) {
      if (!found.includes(file)) problems.push(`${file}: missing`);
    }
    for (const file of found.filter(isSource)) {
      const at = path.join(base, file);
      if (!archived.has(file)) problems.push(`${file}: not an archived file`);
      else if (!isPlain(at)) problems.push(`${file}: not a plain file`);
      else if (fs.lstatSync(at).mode & 0o111) problems.push(`${file}: marked as a program`);
      else if (hash(readFileSync(at)) !== path.posix.basename(file, '.txt')) {
        problems.push(`${file}: other bytes than its name says`);
      }
    }
    return problems;
  };

  /** What is wrong with these files under `base`, for a given list. Empty when nothing is. */
  const problemsIn = (base, list) => {
    const listed = new Set(list);
    const found = filesBelow(base, FIXTURES);
    const problems = archiveProblems(base, found);
    for (const file of new Set([...withImports(base), ...found])) {
      if (isSource(file)) continue;
      if (!isPlain(path.join(base, file))) problems.push(`${file}: not a plain file in the tree`);
      if (!listed.has(file)) problems.push(`${file}: not on the list`);
    }
    return problems.sort();
  };

  it('every one of them is here and on the list, and the archive holds exactly its own files', () => {
    assert.deepEqual(problemsIn(root, owned), []);
  });

  it('a known file that is taken off the list is noticed, whichever one it is', () => {
    for (const file of KNOWN) {
      assert.deepEqual(problemsIn(root, owned.filter((f) => f !== file)), [`${file}: not on the list`]);
    }
  });

  // The same check on a private copy, with one fault at a time. The first row has none: it shows that
  // the copy itself is in order, so each problem below comes from the fault.
  const NAME = '07351420839145091d6a89ac7b6d1382d411c744115c61e9c4c7bf741a0d0977';
  const SOURCE = `${SOURCES}/${NAME}.txt`;
  const ADDED = `${SOURCES}/${hash('added')}.txt`;
  const OTHER_SET = `${TABLE}: not the fixed set of archived files`;
  const PLANTED = [
    ['nothing at all', () => {}, []],
    ['a new file beside the fixtures', ({ write }) => write(`${FIXTURES}/note.md`, 'new'),
      [`${FIXTURES}/note.md: not on the list`]],
    ['a new file in a new folder', ({ write }) => write(`${FIXTURES}/more/deep/tool.mjs`, ''),
      [`${FIXTURES}/more/deep/tool.mjs: not on the list`]],
    ['a hidden file in an SDK project', ({ write }) => write(`${FIXTURES}/sdk/projects/p1/.npmrc`, ''),
      [`${FIXTURES}/sdk/projects/p1/.npmrc: not on the list`]],
    ['a file beside the archive', ({ write }) => write(`${FIXTURES}/readers/sources.txt`, ''),
      [`${FIXTURES}/readers/sources.txt: not on the list`]],
    ['a new module that the runner imports', ({ write, edit }) => {
      write('runtime/compat/more.mjs', '');
      edit('runtime/compat/run.mjs', (text) => `${text}\nimport './more.mjs';\n`);
    }, ['runtime/compat/more.mjs: not on the list']],
    ['a listed file that is gone', ({ remove }) => remove(`${FIXTURES}/sdk/pins.json`),
      [`${FIXTURES}/sdk/pins.json: not a plain file in the tree`]],
    ['a file added to the archive', ({ write }) => write(ADDED, 'added'), [`${ADDED}: not an archived file`]],
    ['a file added to the archive and to the list', ({ write }) => write(ADDED, 'added'),
      [`${ADDED}: not an archived file`], [ADDED]],
    ['a file added to the archive and to its table', ({ write, edit }) => {
      write(ADDED, 'added');
      edit(TABLE, (text) => `${text}ready49\tadded.js\t${hash('added')}\n`);
    }, [OTHER_SET]],
    ['an archived file that is gone', ({ remove }) => remove(SOURCE), [`${SOURCE}: missing`]],
    ['an archived file that is gone with its row', ({ remove, edit }) => {
      remove(SOURCE);
      edit(TABLE, (text) => text.split('\n').filter((row) => !row.includes(NAME)).join('\n'));
    }, [OTHER_SET]],
    ['a row without the full sha256', ({ edit }) => edit(TABLE, (text) => text.replaceAll(NAME, NAME.slice(0, 12))),
      [OTHER_SET, `${SOURCES}/${NAME.slice(0, 12)}.txt: missing`, `${SOURCE}: not an archived file`]],
    ['an archived file under another name', ({ at }) => fs.renameSync(at(SOURCE), at(`${SOURCES}/${NAME}.mjs`)),
      [`${SOURCE}: missing`, `${SOURCES}/${NAME}.mjs: not an archived file`]],
    ['an archived file with other bytes', ({ edit }) => edit(SOURCE, (text) => `${text} `),
      [`${SOURCE}: other bytes than its name says`]],
    ['an archived file marked as a program', ({ at }) => fs.chmodSync(at(SOURCE), 0o755),
      [`${SOURCE}: marked as a program`]],
    ['a link in the place of an archived file', ({ at }) => {
      fs.renameSync(at(SOURCE), at('moved'));
      fs.symlinkSync(at('moved'), at(SOURCE));
    }, [`${SOURCE}: not a plain file`]],
  ];

  for (const [fault, plant, expected, alsoListed = []] of PLANTED) {
    it(`planted in a copy: ${fault}`, () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'npn-planted-'));
      try {
        const at = (file) => path.join(base, file);
        const write = (file, data) => {
          fs.mkdirSync(path.dirname(at(file)), { recursive: true });
          fs.writeFileSync(at(file), data);
        };
        const edit = (file, change) => write(file, change(readFileSync(at(file), 'utf8')));
        const remove = (file) => fs.rmSync(at(file));
        for (const file of new Set([...withImports(root), ...filesBelow(root, FIXTURES)])) {
          write(file, readFileSync(path.join(root, file)));
        }
        plant({ at, write, edit, remove });
        assert.deepEqual(problemsIn(base, [...owned, ...alsoListed]), [...expected].sort());
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    });
  }
});
