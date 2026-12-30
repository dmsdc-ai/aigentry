import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openJournal } from '../modules/sync/journal.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
const keys = () => generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function fixture(t, count = 2) {
  const work = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'uncertain-')));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const root = join(work, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  const { dev, ino } = fs.statSync(root, { bigint: true });
  const devices = ['phone', 'tablet'].slice(0, count).map(deviceId =>
    ({ deviceId, source: 'current', publicKey: keys().publicKey }));
  const config = { directoryId: dev + ':' + ino, serverId: 'desktop', storeId: 'journal',
    generation: 1, privateKey: keys().privateKey, devices };
  return { work, root, config };
}

// Serialized into the initializing child only. Record hits outside the protected root.
function inject(fs, join, fault) {
  const root = join(process.cwd(), 'root');
  const journal = join(root, 'device-sync');
  const receipt = fault.startsWith('receipt');
  const witness = join(root, receipt ? '.peer-init' : '.device-sync.initialized');
  const { renameSync, openSync, fsyncSync } = fs;
  let committed = 0, interrupted = false, fired = false;
  function hit(event) {
    fs.appendFileSync(join(process.cwd(), 'hits'), event + '\n', { mode: 0o600 });
  }
  function fail(event) {
    hit(event);
    throw Object.assign(new Error('synthetic I/O failure'), { code: 'EIO' });
  }
  fs.renameSync = (from, to) => {
    if (receipt && committed === 1 && !interrupted && to === join(journal, 'change-2')) {
      interrupted = true;
      fail('before change-2');
    }
    const result = renameSync(from, to);
    if (to === join(journal, 'change-' + (committed + 1))) hit('renamed ' + ++committed);
    return result;
  };
  fs.openSync = (path, flags, ...args) => {
    if (!fired && fault.endsWith('open') && path === witness && flags === 'wx' &&
        (receipt ? interrupted : committed === 2)) {
      fired = true;
      fail(fault);
    }
    return openSync(path, flags, ...args);
  };
  fs.fsyncSync = fd => {
    const parent = fault === 'parent fsync';
    if (!fired && fault.endsWith('fsync') &&
        (parent ? committed === 1 : receipt ? interrupted : committed === 2)) {
      const target = parent ? journal : witness;
      if (fs.existsSync(target)) {
        const expected = fs.statSync(target, { bigint: true });
        const actual = fs.fstatSync(fd, { bigint: true });
        if (actual.dev === expected.dev && actual.ino === expected.ino) {
          fired = true;
          fail(fault);
        }
      }
    }
    return fsyncSync(fd);
  };
}

async function peer(f, options, refuse, fault) {
  const args = [];
  if (fault) {
    const source = `import fs from 'node:fs';
      import { join } from 'node:path';
      import { syncBuiltinESMExports } from 'node:module';
      (${inject})(fs, join, ${JSON.stringify(fault)});
      syncBuiltinESMExports();`;
    args.push('--import', 'data:text/javascript,' + encodeURIComponent(source));
  }
  const child = spawn(process.execPath, [...args, cli, 'peer', 'serve', '--dir', f.root], {
    cwd: f.work, env: { HOME: f.work, TMPDIR: f.work }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let error, stdout = '', stderr = '';
  for (const stream of [child, ...child.stdio]) stream.on('error', e => { error = e; });
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.stdio[3].end(JSON.stringify({ ...f.config, ...options }));
  child.stdin.end();
  const result = await done;
  assert.ifError(error);
  assert.deepEqual(result, { code: refuse ? 1 : 0, signal: null }, fault || (options.initialize ? 'exact retry' : options.devices ? 'existing prefix' : 'existing full registry'));
  assert.ok(stdout === '', 'unexpected peer frame');
  assert.ok(stderr === (refuse ? '  aigentry peer: operation refused\n' : ''), 'unexpected diagnostic');
}

function snapshot(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  assert.ok(stat.isDirectory() || stat.isFile());
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.isFile()
    ? [stat.mtimeNs, createHash('sha256').update(fs.readFileSync(path)).digest('hex')]
    : fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
}

function checkApproved(f, count) {
  const journal = openJournal(join(f.root, 'device-sync'), undefined, 'existing');
  const { devices } = journal.read();
  assert.equal(journal.head(), count);
  assert.equal(Object.keys(devices).length, count);
  for (const { deviceId } of f.config.devices.slice(0, count)) {
    assert.equal(devices['d:' + deviceId].deviceId, deviceId);
    assert.equal(devices['d:' + deviceId].status, 'approved');
  }
}

const first = { initialize: true };
for (const fault of ['parent fsync', 'receipt open', 'receipt fsync', 'marker open', 'marker fsync']) {
  test('uncertain enrollment refuses existing approved prefix after ' + fault, async t => {
    const f = fixture(t);
    await peer(f, first, true, fault);
    const marker = fault.startsWith('marker');
    const hits = ['renamed 1'];
    if (marker) hits.push('renamed 2');
    if (fault.startsWith('receipt')) hits.push('before change-2');
    hits.push(fault);
    assert.deepEqual(fs.readFileSync(join(f.work, 'hits'), 'utf8').trimEnd().split('\n'), hits);
    t.diagnostic(hits.join(' -> '));
    const before = snapshot(f.root);
    checkApproved(f, marker ? 2 : 1);
    // No cleanup or evidence removal between the failure and these fresh processes.
    await peer(f, { devices: f.config.devices.slice(0, 1) }, true);
    assert.deepEqual(snapshot(f.root), before);
    await peer(f, {}, true);
    assert.deepEqual(snapshot(f.root), before);
    await peer(f, first, true);
    assert.deepEqual(snapshot(f.root), before);
  });
}

for (const count of [1, 2]) {
  test('completed approved registry opens with ' + count + ' device(s)', async t => {
    const f = fixture(t, count);
    await peer(f, first, false);
    checkApproved(f, count);
    const before = snapshot(f.root);
    await peer(f, {}, false);
    assert.deepEqual(snapshot(f.root), before);
  });
}
