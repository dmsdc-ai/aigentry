// .github/ci/gitignore-rules.test.mjs — the ignore file must not contradict the tree.
//
// MEASURED AT THE PUSH OF THE TESTER'S COMMIT. The root `.gitignore` excludes `dist/`, and the
// reviewed set carries four files under `runtime/compat/fixtures/logger/dist/`. The push added
// them explicitly, so they ARE in the commit — but the rule still says the opposite of the
// tree: the next file added beside them would be dropped in silence, and a clean checkout plus
// `git add .` would not reproduce the tree.
//
// WHAT THIS FILE CHECKS, and what it cannot. These cases evaluate the patterns themselves
// (gitignore-match.mjs), against the paths the branch actually carries. They cannot see the
// tree: there is no repository here. The whole-tree check is the hosted one named in ci.yml —
// `git ls-files` piped through `git check-ignore --stdin`, which lists every tracked file the
// ignore rules match and must print nothing. The two are complementary: this one fails in a
// second for the patterns a reader can reason about, that one cannot be fooled by a path
// nobody thought to list here.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ignoredBy, readRules } from './gitignore-match.mjs';

const IGNORE = readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8');
const RULES = readRules(IGNORE);
const ignored = (p) => ignoredBy(p, RULES);

// The four paths the tester's commit landed under an excluded directory name, verbatim from
// the branch list of the push that found this.
const FIXTURE_DIST = [
  'runtime/compat/fixtures/logger/dist/index.js',
  'runtime/compat/fixtures/logger/dist/paths.js',
  'runtime/compat/fixtures/logger/dist/query.js',
  'runtime/compat/fixtures/logger/dist/since.js',
];

describe('no file the branch carries is matched by the ignore file', () => {
  for (const p of FIXTURE_DIST) {
    it(`${p} is not ignored`, () => {
      assert.equal(ignored(p), false, `${p} is in the commit and the ignore file says to drop it`);
    });
  }

  it('and the next file added beside them is not ignored either', () => {
    assert.equal(ignored('runtime/compat/fixtures/logger/dist/added-tomorrow.js'), false);
  });

  it('the exception covers any fixture package, not just this one', () => {
    assert.equal(ignored('runtime/compat/fixtures/other-pkg/dist/main.js'), false);
  });
});

describe('the exception is as narrow as the rule allows', () => {
  it('a build directory anywhere else is still ignored', () => {
    for (const p of ['dist/bundle.js', 'apps/server/dist/index.js', 'runtime/dist/x.js',
      'runtime/compat/dist/x.js', 'qa/dist/report.js']) {
      assert.equal(ignored(p), true, `${p} stopped being ignored`);
    }
  });

  it('and every other rule of the file still bites', () => {
    for (const p of ['.DS_Store', 'node_modules/x/index.js', 'runtime/target/debug/x',
      'ct-logs/run.tap', 'scratch/a.json', 'pack.tgz', 'notes.tmp']) {
      assert.equal(ignored(p), true, `${p} stopped being ignored`);
    }
  });

  it('nothing above main\'s own block changed', () => {
    const mine = IGNORE.indexOf('# ===== v6 runtime landing');
    assert.ok(mine > 0);
    assert.equal(IGNORE.slice(0, mine).includes('!'), false, 'a negation was added to main\'s half');
  });

  it('the exception lives in the appended block and names its reason', () => {
    const mine = IGNORE.slice(IGNORE.indexOf('# ===== v6 runtime landing'));
    assert.match(mine, /^!runtime\/compat\/fixtures\/\*\*\/dist\/$/m);
    assert.match(mine, /fixture/i);
  });
});

// THE REVIEW OF THE PREVIOUS REVISION, BLOCKER. The hosted step was a green check that could
// not fail: `git check-ignore` consults the INDEX unless `--no-index` is given, and every path
// `git ls-files` prints is in the index, so a tracked-and-ignored path was never reported. The
// step could only ever print nothing.
//
// There is no repository in this sandbox, so this file cannot run git. What it can do is hold
// the command to the shape that answers the question, and the matcher above is what proves the
// patterns themselves. The planted tracked-and-ignored path is the fourth case here: it is the
// path the push actually carried, run through the same rules the step hands to git.
describe('the hosted ignore step asks a question git can answer', () => {
  const CI = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
  const step = CI.slice(CI.indexOf('No tracked file is matched by the ignore file'));
  const run = step.slice(0, step.indexOf('\n      - name:'));

  it('it passes --no-index, without which tracked paths are never reported', () => {
    assert.match(run, /git check-ignore[^\n]*--no-index/);
  });

  it('it feeds git every tracked path, and fails on output rather than on status', () => {
    assert.match(run, /git ls-files/);
    assert.match(run, /if \[ -n "\$matched" \]/);
    assert.match(run, /exit 1/);
  });

  it('and the step names the rules it is about, so a reader can reproduce it', () => {
    assert.match(step, /\.gitignore/);
  });

  // The planted case the review asked for, answered where it can be answered offline: the
  // exact path the push carried, against the rules as they stood, must be reported.
  it('a tracked path matched by the rules is reported by the matcher', () => {
    const before = RULES.filter((r) => !r.source.startsWith('!runtime/compat/fixtures'));
    assert.equal(ignoredBy('runtime/compat/fixtures/logger/dist/index.js', before), true);
    assert.equal(ignoredBy('runtime/compat/fixtures/logger/dist/index.js', RULES), false);
  });
});
