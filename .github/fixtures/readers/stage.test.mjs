// Tests for stage.mjs. Every case works in its own temporary folder and starts the tool as a program.
//
//   node --test .github/fixtures/readers/stage.test.mjs
//
// The approved values are written out here again on purpose, so a change in the tool alone is noticed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, 'stage.mjs');
const APPROVED = [
  ['ready46', 'AIGENTRY_TEST_READY46', 45, 'd02ee2614ca94c43754f629f2bf550c5482cb5359785c407bb3dffde25cd05d6'],
  ['ready47', 'AIGENTRY_TEST_READY47', 47, '9a5aa7fb6ea90380eac4ec7e457803e21182d79e43362d1a6c8f910247e17296'],
  ['ready49', 'AIGENTRY_TEST_READY49', 49, '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9'],
  ['fallback', 'AIGENTRY_TEST_FALLBACK', 49, '5359a898fbbfb6ca89883196a64697aab02559da006535a08d874dd2509600d5'],
];
const OPERATOR = 'modules/installer/local-release.mjs';
const hash = data => createHash('sha256').update(data).digest('hex');
const rows = fs.readFileSync(join(HERE, 'releases.tsv'), 'utf8').trimEnd().split('\n').slice(1).map(line => line.split('\t'));

function folder(t) {
  const path = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'archived-readers-'));
  t.after(() => fs.rmSync(path, { recursive: true, force: true }));
  return path;
}

const run = (args, tool = TOOL, flags = []) =>
  spawnSync(process.execPath, [...flags, tool, ...args], { encoding: 'utf8' });

/** Node flags that run some code before the tool. It changes what the tool sees, not the system. */
function before(t, code) {
  const file = join(folder(t), 'before.cjs');
  fs.writeFileSync(file, code);
  return ['--require', file];
}

/** The same for the owner or mode that the tool sees. `change` is code that gets `stat` and the `target` inode. */
const seen = (t, path, change) => before(t, `
  const fs = require('node:fs');
  const target = ${fs.statSync(path).ino};
  for (const name of ['lstatSync', 'fstatSync']) {
    const original = fs[name];
    fs[name] = (...args) => {
      const stat = original(...args);
      if (stat && typeof stat.ino === 'number') { ${change} }
      return stat;
    };
  }
`);

function staged(t) {
  const root = join(folder(t), 'root');
  const result = run([root]);
  assert.equal(result.status, 0, result.stderr);
  return { root, result };
}

function refused(result, reason) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^archived readers refused: /);
  assert.match(result.stderr, reason);
}

/** Paths of everything below a folder that is not a folder, and the mode of every entry. */
function list(root, prefix = '') {
  return fs.readdirSync(join(root, prefix)).flatMap(name => {
    const path = prefix + name;
    const stat = fs.lstatSync(join(root, path));
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600, path);
    return stat.isDirectory() ? list(root, path + '/') : [path];
  });
}

test('four private folders hold exactly the approved releases', t => {
  const { root, result } = staged(t);
  assert.equal(result.stdout, APPROVED.map(([name, variable]) => `${variable}=${join(root, name)}\n`).join(''));
  assert.equal(result.stderr, '');
  assert.deepEqual(fs.readdirSync(root).sort(), APPROVED.map(([name]) => name).sort());
  for (const [name, , files, digest] of APPROVED) {
    const paths = rows.filter(row => row[0] === name).map(row => row[1]);
    assert.equal(paths.length, files);
    assert.equal(paths.at(-1), OPERATOR);
    assert.deepEqual(list(join(root, name)).sort(), [...paths].sort());
    const entries = paths.map(path => [path, hash(fs.readFileSync(join(root, name, path)))]);
    assert.equal(hash(JSON.stringify(entries)), digest);
  }
  assert.equal(run(['--check', root]).stdout, result.stdout);
});

test('sources are stored once, as text that no runner or import picks up', () => {
  const names = fs.readdirSync(join(HERE, 'sources'));
  assert.equal(names.length, 97);
  assert.equal(new Set(rows.map(row => row[2])).size, 97);
  assert.equal(rows.length, 190);
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{64}\.txt$/);
    assert.equal(hash(fs.readFileSync(join(HERE, 'sources', name))), name.slice(0, 64));
  }
});

test('importing the tool does nothing', t => {
  const cwd = folder(t);
  const code = `await import(${JSON.stringify(pathToFileURL(TOOL).href)});`;
  for (const args of [[], [join(cwd, 'root')]]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, ...args], { cwd, encoding: 'utf8' });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  }
  assert.deepEqual(fs.readdirSync(cwd), []);
});

test('wrong arguments are refused', t => {
  const base = folder(t);
  const root = join(base, 'root');
  for (const args of [[], [''], ['--check'], ['--force', root], [root, 'more'], ['--check', root, 'more']]) {
    refused(run(args), /usage: /);
  }
  assert.deepEqual(fs.readdirSync(base), []);
});

test('a place that is taken, missing or unprintable is refused and left alone', t => {
  const base = folder(t);
  fs.mkdirSync(join(base, 'empty'));
  fs.writeFileSync(join(base, 'file'), 'mine');
  fs.symlinkSync(join(base, 'nowhere'), join(base, 'dead'));
  fs.symlinkSync(join(base, 'empty'), join(base, 'link'));
  const before = fs.readdirSync(base);
  for (const name of ['empty', 'file', 'dead', 'link']) refused(run([join(base, name)]), /is there already/);
  refused(run([join(base, 'missing', 'root')]), /ENOENT/);
  refused(run([join(base, 'two\nlines')]), /control character/);
  assert.deepEqual(fs.readdirSync(base), before);
  assert.deepEqual(fs.readdirSync(join(base, 'empty')), []);
  assert.equal(fs.readFileSync(join(base, 'file'), 'utf8'), 'mine');
});

/** A second checkout that holds only this fixture, so a case can change its data. */
function checkout(t) {
  const base = folder(t);
  const top = join(base, 'checkout');
  const readers = join(top, '.github/fixtures/readers');
  fs.cpSync(HERE, readers, { recursive: true });
  return { base, top, readers, tool: join(readers, 'stage.mjs') };
}

test('a root inside the checkout is refused, also through a link', t => {
  const { base, top, tool } = checkout(t);
  fs.symlinkSync(top, join(base, 'alias'));
  for (const place of [join(top, 'root'), join(top, '.github/root'), join(base, 'alias/root')]) {
    refused(run([place], tool), /outside this checkout/);
    assert.equal(fs.existsSync(place), false);
  }
  const root = join(base, 'root');
  assert.equal(run([root], tool).status, 0);
});

for (const [what, reason, change] of [
  ['a changed source', /does not match its name/, ({ source }) => fs.appendFileSync(source, '\n')],
  ['a missing source', /missing or unknown/, ({ source }) => fs.rmSync(source)],
  ['an unknown source', /missing or unknown/, ({ readers }) => fs.writeFileSync(join(readers, 'sources/more.txt'), '')],
  ['a linked source', /ELOOP/, ({ base, source }) => {
    fs.renameSync(source, join(base, 'moved'));
    fs.symlinkSync(join(base, 'moved'), source);
  }],
  ['a source with a second name', /one name/, ({ base, source }) => fs.linkSync(source, join(base, 'second'))],
  ['a source that is a folder', /plain file|EISDIR/, ({ source }) => {
    fs.rmSync(source);
    fs.mkdirSync(source);
  }],
  ['a lost row', /approved release ready46/, ({ edit }) => edit(lines => lines.splice(1, 1))],
  ['a repeated row', /approved release ready46/, ({ edit }) => edit(lines => lines.splice(1, 0, lines[1]))],
  ['rows in another order', /approved release ready46/, ({ edit }) => edit(lines => lines.splice(1, 2, lines[2], lines[1]))],
  ['a file of another release', /approved release ready47/, ({ edit }) => edit(lines => {
    const at = lines.findIndex(line => line.startsWith('ready47\tmodules/tasks/store.mjs\t'));
    lines[at] = lines.find(line => line.startsWith('ready49\tmodules/tasks/store.mjs\t')).replace('ready49', 'ready47');
  })],
  ['a path that leaves the folder', /bad row/, ({ edit }) => edit(lines => {
    lines[1] = lines[1].replace('\tapps/', '\t../apps/');
  })],
  ['an unknown release', /bad row/, ({ edit }) => edit(lines => {
    lines[1] = lines[1].replace('ready46', 'ready45');
  })],
  ['another header', /another format/, ({ edit }) => edit(lines => {
    lines[0] = 'release\tpath';
  })],
]) {
  test(`${what} is refused before anything is written`, t => {
    const { base, readers, tool } = checkout(t);
    const table = join(readers, 'releases.tsv');
    change({
      base,
      readers,
      source: join(readers, 'sources', rows[0][2] + '.txt'),
      edit(update) {
        const lines = fs.readFileSync(table, 'utf8').split('\n');
        update(lines);
        fs.writeFileSync(table, lines.join('\n'));
      },
    });
    const root = join(base, 'root');
    refused(run([root], tool), reason);
    assert.equal(fs.existsSync(root), false);
  });
}

for (const [what, reason, change] of [
  ['a changed file', /ready49 .* not the approved release/, ({ file }) => fs.appendFileSync(file, '\n')],
  ['a missing file', /missing or unknown/, ({ file }) => fs.rmSync(file)],
  ['an added file', /missing or unknown/, ({ root }) => fs.writeFileSync(join(root, 'ready49/lib.js'), '')],
  ['an added file beside the releases', /missing or unknown/, ({ root }) => fs.writeFileSync(join(root, 'more'), '')],
  ['an added empty folder', /empty folder/, ({ root }) => fs.mkdirSync(join(root, 'ready49/lib'))],
  ['a missing release', /missing or unknown/, ({ root }) => fs.rmSync(join(root, 'fallback'), { recursive: true })],
  ['a linked file', /ELOOP/, ({ root, file }) => {
    fs.rmSync(file);
    fs.symlinkSync(join(root, 'ready47', OPERATOR), file);
  }],
  ['a file with a second name', /one name/, ({ base, file }) => fs.linkSync(file, join(base, 'second'))],
  ['a linked folder', /missing or unknown/, ({ root }) => {
    fs.rmSync(join(root, 'ready49/shared'), { recursive: true });
    fs.symlinkSync(join(root, 'ready47/shared'), join(root, 'ready49/shared'));
  }],
  ['a root that others can read', /open to other users/, ({ root }) => fs.chmodSync(root, 0o755)],
  ['a release that others can read', /ready47 has mode 755 /, ({ root }) => fs.chmodSync(join(root, 'ready47'), 0o755)],
  ['a nested folder that its group can enter', /apps\/web has mode 710 /, ({ root }) => {
    fs.chmodSync(join(root, 'ready46/apps/web'), 0o710);
  }],
  ['a nested folder that others can write', /modules\/sync has mode 777 /, ({ root }) => {
    fs.chmodSync(join(root, 'fallback/modules/sync'), 0o777);
  }],
  ['a file that others can read', /has mode 644 instead of 600/, ({ file }) => fs.chmodSync(file, 0o644)],
  ['a file that its group can write', /has mode 620 instead of 600/, ({ file }) => fs.chmodSync(file, 0o620)],
  ['a file that can be started', /has mode 700 instead of 600/, ({ file }) => fs.chmodSync(file, 0o700)],
  ['a file that is read-only', /has mode 400 instead of 600/, ({ file }) => fs.chmodSync(file, 0o400)],
]) {
  test(`--check refuses ${what}`, t => {
    const { root } = staged(t);
    change({ root, base: dirname(root), file: join(root, 'ready49', OPERATOR) });
    refused(run(['--check', root]), reason);
  });
}

for (const [what, path, reason] of [
  ['the root', '', /open to other users/],
  ['a release', 'ready47', /ready47 belongs to another user/],
  ['a nested folder', 'ready46/apps/web', /apps\/web belongs to another user/],
  ['a file', 'ready49/' + OPERATOR, /local-release\.mjs belongs to another user/],
]) {
  test(`--check refuses ${what} of another user`, t => {
    const { root, result } = staged(t);
    const foreign = 'if (stat.ino === target) stat.uid += 1;';
    refused(run(['--check', root], TOOL, seen(t, join(root, path), foreign)), reason);
    // The same code for a folder outside the root changes nothing, so the refusal came from the owner.
    assert.equal(run(['--check', root], TOOL, seen(t, folder(t), foreign)).stdout, result.stdout);
  });
}

test('a new root is refused too if its files belong to another user', t => {
  const root = join(folder(t), 'root');
  const flags = before(t, `
    const fs = require('node:fs');
    const original = fs.fstatSync;
    fs.fstatSync = (...args) => {
      const stat = original(...args);
      if (stat.mode % 0o1000 === 0o600) stat.uid += 1;
      return stat;
    };
  `);
  refused(run([root], TOOL, flags), /belongs to another user/);
});

test('folders that inherit the set-group-ID bit are accepted, any other special bit is not', t => {
  const { root, result } = staged(t);
  const folders = 'if (stat.isDirectory()) stat.mode |= 0o2000;';
  assert.equal(run(['--check', root], TOOL, seen(t, root, folders)).stdout, result.stdout);
  // Some systems drop these bits when they are set for real, so only the view of the tool changes.
  for (const [kind, bit, reason] of [
    ['isFile', '4000', /has mode 4600 instead of 600/],
    ['isFile', '2000', /has mode 2600 instead of 600/],
    ['isDirectory', '4000', /has mode 4700 instead of 700/],
    ['isDirectory', '1000', /has mode 1700 instead of 700/],
  ]) {
    const change = `if (stat.${kind}()) stat.mode |= 0o${bit};`;
    refused(run(['--check', root], TOOL, seen(t, root, change)), reason);
  }
});

test('the modes of a root do not depend on the file mode mask', t => {
  for (const mask of ['000', '022', '077']) {
    const root = join(folder(t), 'root');
    const result = run([root], TOOL, before(t, `process.umask(0o${mask});`));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    assert.equal(list(root).length, rows.length);
    assert.equal(run(['--check', root]).stdout, result.stdout);
  }
});

test('another platform is refused before anything is read or written', t => {
  const { root, result } = staged(t);
  const base = folder(t);
  const pretend = platform => before(t, `
    Object.defineProperty(process, 'platform', { value: '${platform}' });
    if (${!['linux', 'darwin'].includes(platform)}) {
      process.getuid = undefined;
      const fs = require('node:fs');
      for (const name of ['mkdirSync', 'writeFileSync', 'readdirSync']) {
        fs[name] = () => { throw new Error(name + ' was called'); };
      }
    }
  `);
  for (const platform of ['win32', 'freebsd', 'unknown']) {
    const reason = new RegExp('only Linux and macOS are supported, not ' + platform);
    for (const args of [[join(base, 'root')], ['--check', root], []]) {
      refused(run(args, TOOL, pretend(platform)), reason);
    }
  }
  assert.deepEqual(fs.readdirSync(base), []);
  for (const platform of ['linux', 'darwin']) {
    assert.equal(run(['--check', root], TOOL, pretend(platform)).stdout, result.stdout);
  }
});

test('--check refuses a link to a good root and a root that is not there', t => {
  const { root } = staged(t);
  const link = join(dirname(root), 'link');
  fs.symlinkSync(root, link);
  refused(run(['--check', link]), /not a real folder/);
  refused(run(['--check', join(dirname(root), 'missing')]), /ENOENT/);
});
