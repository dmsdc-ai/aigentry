// Cases for stage-telepty.mjs. Offline: the archive is a synthetic one packed here, and the
// registry is a function that answers from memory.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FILES, PACKAGE, cli, destination, download, integrityOf, stage } from './stage-telepty.mjs';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stage-telepty-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const fresh = (label) => path.join(TMP, `${label}-${seq += 1}`);
const write = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};

/** An archive laid out the way the registry serves one: every member under package/. */
function pack({ without = [], version = PACKAGE.version } = {}) {
  const root = fresh('pack');
  const files = {
    'package.json': JSON.stringify({ name: PACKAGE.name, version }),
    'src/bin-ownership.js': '// synthetic ownership\n',
    'src/routes/coordination.js': '// synthetic routes\n',
    'mcp-server/index.mjs': '// synthetic server\n',
    'install.js': '// never staged\n',
  };
  for (const [file, text] of Object.entries(files)) {
    if (!without.includes(file)) write(path.join(root, 'package'), file, text);
  }
  const tar = spawnSync('tar', ['-czf', 'out.tgz', 'package'], { cwd: root, encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  return fs.readFileSync(path.join(root, 'out.tgz'));
}

function fixtures() {
  const root = fresh('fixtures');
  write(root, 'hub/package.json', '{}\n');
  return root;
}

/** Everything beside `dest` that carries its name. */
const beside = (dest) => fs.readdirSync(path.dirname(dest)).filter((name) => name.startsWith(`${path.basename(dest)}.`));

const walk = (dir, rel = '') => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(dir, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)]))
  .sort();

describe('stage-telepty: what is pinned', () => {
  it('names one exact version on the public registry and a SHA-512', () => {
    assert.match(PACKAGE.version, /^\d+\.\d+\.\d+$/);
    assert.ok(PACKAGE.url.startsWith('https://registry.npmjs.org/'));
    assert.ok(PACKAGE.url.endsWith(`-${PACKAGE.version}.tgz`));
    assert.equal(Buffer.from(PACKAGE.integrity.replace(/^sha512-/, ''), 'base64').length, 64);
  });

  it('is the package the stdio metadata is taken from', () => {
    const { packages } = JSON.parse(fs.readFileSync(new URL('../fixtures/stdio/pins.json', import.meta.url), 'utf8'));
    const { name, version, integrity, tarball } = packages.find((pin) => pin.name === PACKAGE.name);
    assert.deepEqual({ name, version, integrity, url: tarball }, { ...PACKAGE });
  });
});

describe('stage-telepty: the staged root', () => {
  it('holds the source tree plus exactly the files the suites read', () => {
    const archive = pack();
    const dest = fresh('dest');
    stage({ source: fixtures(), dest, archive, integrity: integrityOf(archive) });
    const added = Object.entries(FILES).flatMap(([root, files]) => files.map((f) => `${root}/${f}`));
    assert.deepEqual(walk(dest), ['hub/package.json', ...added].sort());
    assert.deepEqual(beside(dest), [], 'something was left behind');
  });

  it('refuses an archive that is not the pinned one, and writes nothing', () => {
    const dest = fresh('dest');
    assert.throws(() => stage({ source: fixtures(), dest, archive: pack() }), /not the pinned one/);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(beside(dest), []);
  });

  it('refuses an archive that lacks a file a suite reads', () => {
    const archive = pack({ without: ['src/routes/coordination.js'] });
    const dest = fresh('dest');
    assert.throws(() => stage({ source: fixtures(), dest, archive, integrity: integrityOf(archive) }),
      /lacks a file the suites read/);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(beside(dest), []);
  });

  it('leaves no half-made root when it fails after the copy has begun', () => {
    const archive = pack();
    const source = fixtures();
    write(source, 'pty', 'a file where the withheld folder goes\n');
    const dest = fresh('dest');
    assert.throws(() => stage({ source, dest, archive, integrity: integrityOf(archive) }));
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(beside(dest), []);
  });

  it('refuses another version, even under a digest that matches', () => {
    const archive = pack({ version: '0.0.1' });
    assert.throws(() => stage({ source: fixtures(), dest: fresh('dest'), archive, integrity: integrityOf(archive) }),
      /holds .* 0\.0\.1/);
  });
});

describe('stage-telepty: where it may write', () => {
  const root = fresh('checkout');
  fs.mkdirSync(path.join(root, 'fixtures'), { recursive: true });

  it('refuses a destination inside the checkout', () => {
    const r = destination(path.join(root, 'fixtures', 'staged'), root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /inside the checkout/);
  });

  it('refuses one that already exists', () => {
    assert.match(destination(TMP, root).reason, /already exists/);
  });

  it('accepts a new directory beside the checkout', () => {
    assert.equal(destination(path.join(TMP, 'beside'), root).ok, true);
  });

  it('refuses one inside the checkout that is reached through a link', () => {
    const link = fresh('link');
    fs.symlinkSync(path.join(root, 'fixtures'), link);
    assert.match(destination(path.join(link, 'staged'), root).reason, /inside the checkout/);
  });

  // On a disk that ignores case this is the checkout. On any other it is a folder that is not there.
  it('refuses the checkout spelled in capitals', () => {
    const capitals = path.join(path.dirname(root), path.basename(root).toUpperCase());
    const { ok, reason } = destination(path.join(capitals, 'staged'), root);
    assert.equal(ok, false);
    assert.match(reason, fs.existsSync(capitals) ? /inside the checkout/ : /does not exist/);
  });

  it('refuses its own checkout when the caller names only a folder of it', () => {
    const own = fileURLToPath(new URL('../..', import.meta.url));
    const { reason } = destination(path.join(own, '.github', 'never-staged'), path.join(own, '.github', 'ci'));
    assert.match(reason, /inside the checkout/);
  });

  it('refuses a dead link, wherever it points, and leaves it alone', () => {
    for (const target of [path.join(root, 'not-there'), path.join(TMP, 'not-there')]) {
      const link = fresh('dead');
      fs.symlinkSync(target, link);
      assert.match(destination(link, root).reason, /already exists/);
      assert.equal(fs.readlinkSync(link), target);
      assert.equal(fs.existsSync(target), false);
    }
  });
});

describe('stage-telepty: the download', () => {
  const answer = (bytes) => ({ ok: true, status: 200, arrayBuffer: async () => bytes });

  it('retries a dropped connection and returns the bytes', async () => {
    let calls = 0;
    const get = async () => {
      calls += 1;
      if (calls === 1) throw new Error('dropped');
      return answer(new Uint8Array([1, 2, 3]));
    };
    assert.deepEqual([...await download('https://example.invalid/x', { get })], [1, 2, 3]);
    assert.equal(calls, 2);
  });

  it('gives up after the last attempt and says what the registry answered', async () => {
    const get = async () => ({ ok: false, status: 503 });
    await assert.rejects(download('https://example.invalid/x', { get, attempts: 2 }), /503 \(2 attempts\)/);
  });

  it('the command line fails when the registry serves other bytes', async () => {
    const root = fresh('repo');
    write(root, 'fixtures/hub/package.json', '{}\n');
    const dest = fresh('staged');
    const bytes = pack();
    let calls = 0;
    const get = async () => { calls += 1; return answer(bytes); };
    const code = await cli([path.join(root, 'fixtures'), dest], { root, get, inCi: true });
    assert.equal(code, 1);
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(beside(dest), []);
  });

  it('outside CI nothing is asked of the registry and nothing is written', async () => {
    const root = fresh('repo');
    write(root, 'fixtures/hub/package.json', '{}\n');
    const dest = fresh('staged');
    const get = async () => assert.fail('the registry was asked');
    assert.equal(await cli([path.join(root, 'fixtures'), dest], { root, get, inCi: false }), 1);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(beside(dest), []);
  });

  it('a refused destination is refused before the registry is asked', async () => {
    const root = fresh('repo');
    write(root, 'fixtures/hub/package.json', '{}\n');
    const link = fresh('dead');
    fs.symlinkSync(path.join(root, 'not-there'), link);
    const get = async () => assert.fail('the registry was asked');
    for (const dest of [link, path.join(root, 'staged')]) {
      assert.equal(await cli([path.join(root, 'fixtures'), dest], { root, get, inCi: true }), 3, dest);
      assert.deepEqual(beside(dest), []);
    }
    assert.deepEqual(walk(root), ['fixtures/hub/package.json']);
  });

  it('a destination that is taken during the download is refused and left as it is', async () => {
    const root = fresh('repo');
    write(root, 'fixtures/hub/package.json', '{}\n');
    const dest = fresh('staged');
    const get = async () => { write(dest, 'theirs', 'kept\n'); return answer(pack()); };
    assert.equal(await cli([path.join(root, 'fixtures'), dest], { root, get, inCi: true }), 1);
    assert.deepEqual(walk(dest), ['theirs']);
    assert.deepEqual(beside(dest), []);
  });

  it('and the usage error has its own code', async () => {
    assert.equal(await cli([]), 2);
  });
});
