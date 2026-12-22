/**
 * PORT — portability guard for the compat/ regression package.
 *
 * The suite must be runnable from any checkout against an explicitly staged,
 * read-only fixture tree. These cases measure that property directly on the
 * suite sources and on the fixture roots; they are offline, file-only and
 * create nothing outside the system temp dir.
 *
 * Fixture roots come from AIGENTRY_SURFACE_FIXTURE / AIGENTRY_WORK_FIXTURE /
 * AIGENTRY_PTY_FIXTURE / AIGENTRY_HUB_FIXTURE. See compat/README.md.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const HERE = import.meta.dirname;

/** Every suite file in this package, excluding this guard itself. */
const SUITES = fs.readdirSync(HERE)
  .filter(name => name.endsWith('.test.mjs') && name !== 'portability.test.mjs')
  .sort();

const source = name => fs.readFileSync(path.join(HERE, name), 'utf8');

test('PORT-00 the package still carries every staged suite file', () => {
  assert.deepEqual(SUITES, [
    'legacy.test.mjs',
    'recovery.test.mjs',
    'store-characterization.test.mjs',
    'surfaces.test.mjs',
    'telepty-compat.test.mjs',
    'telepty-plan-cli.test.mjs',
  ]);
  assert.ok(fs.existsSync(path.join(HERE, 'telepty-plan.mjs')), 'telepty-plan.mjs is packaged');
});

test('PORT-01 no suite imports production code by a layout-coupled relative path', () => {
  const offenders = [];
  for (const name of SUITES) {
    for (const line of source(name).split('\n')) {
      // a static `import ... from '../x'` reaches outside the package and so
      // pins the suite to one directory layout; fixture env must be used.
      if (/^\s*import\s[^'"]*from\s*['"]\.\.\//.test(line)) offenders.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('PORT-02 no suite writes into a fixture root', () => {
  const offenders = [];
  for (const name of SUITES) {
    const text = source(name);
    if (/mkdtempSync\(\s*join\(\s*FIXTURE\b/.test(text) || /mkdtempSync\(\s*path\.join\(\s*FIXTURE\b/.test(text)) {
      offenders.push(`${name}: scratch directory created inside the staged fixture`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('PORT-03 no suite writes an artifact next to its own source', () => {
  const offenders = [];
  for (const name of SUITES) {
    const text = source(name);
    if (/(writeFileSync|mkdirSync|writeFile)\([^)]*import\.meta\.dirname/.test(text)
      || /=\s*join\(import\.meta\.dirname[^)]*\)[\s\S]{0,400}?writeFileSync\(\s*target/.test(text)) {
      offenders.push(`${name}: artifact target derived from the suite's own directory`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('PORT-04 no suite hard-codes an absolute machine path', () => {
  const offenders = [];
  for (const name of SUITES) {
    for (const line of source(name).split('\n')) {
      if (/['"]\/(Users|home)\//.test(line)) offenders.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

const FIXTURE_ROOTS = ['AIGENTRY_SURFACE_FIXTURE', 'AIGENTRY_WORK_FIXTURE',
  'AIGENTRY_PTY_FIXTURE', 'AIGENTRY_HUB_FIXTURE'];
// `pty/` is withheld from the public tree (fixtures/NOTICE.md), so its variable
// is the one root that may legitimately be unset. PORT-06 still refuses a
// *guessed* root for every other fixture, and says out loud when pty is absent.
const WITHHELD_ROOT = 'AIGENTRY_PTY_FIXTURE';

test('PORT-05 the staged fixture roots and the package carry no run residue', () => {
  const residue = /^(recovery-|store-ch-|\.stage-)|^snapshot\.json$/;
  const found = [];
  const roots = [HERE, ...FIXTURE_ROOTS.map(v => process.env[v]).filter(Boolean)];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (residue.test(entry)) found.push(path.join(root, entry));
    }
  }
  assert.deepEqual(found, []);
});

test('PORT-06 every fixture root is declared by environment, not guessed', (t) => {
  const declared = (v) => Boolean(process.env[v]) && fs.existsSync(process.env[v]);
  const missing = FIXTURE_ROOTS.filter(v => v !== WITHHELD_ROOT && !declared(v));
  assert.deepEqual(missing, [], 'every fixture root but the withheld one must be set and exist');
  if (!declared(WITHHELD_ROOT)) {
    t.diagnostic('not runnable from the public tree: fixture withheld — fixtures/pty '
      + `(${WITHHELD_ROOT} unset); the suites that read it did not run and did not pass`);
  }
});
