import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openManagedLocalDevice as open,
  restoreManagedLocalDevice as restore } from '../modules/sync/local-device.mjs';

const edit = text => ({
  kind: 'note', id: 71, base: 0, changeId: 'offline-' + text, body: { text },
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'managed-flush-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function pin(name) {
    const directory = join(root, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    const { dev, ino } = fs.lstatSync(directory, { bigint: true });
    return { directory, directoryId: `${dev}:${ino}` };
  }
  const options = {
    ...pin('device'), deviceId: 'phone', source: 'current', serverId: 'linux',
    storeId: 'journal', generation: 1,
    privateKey: generateKeyPairSync('ed25519').privateKey,
    serverKey: generateKeyPairSync('ed25519').publicKey,
  };
  const owner = Object.freeze({ ...pin('vault'), scopeId: 'enrollment-01', active: () => true });
  return { root, options, owner };
}

// Include directory changes so a transient writer claim on refusal is observable.
function evidence(path) {
  const stat = fs.lstatSync(path, { bigint: true });
  const { dev, ino, mode, nlink, mtimeNs, ctimeNs } = stat;
  assert.ok(stat.isDirectory() || stat.isFile());
  const contents = stat.isDirectory()
    ? fs.readdirSync(path).sort().map(name => [name, evidence(join(path, name))])
    : createHash('sha256').update(fs.readFileSync(path)).digest('hex');
  return { dev, ino, mode, nlink, mtimeNs, ctimeNs, contents };
}

async function interruptCommit(device, owner) {
  const { renameSync, fsyncSync } = fs;
  const pending = join(owner.directory, '.pending');
  const head = join(owner.directory, 'head');
  let renamed = 0;
  let injected = 0;
  try {
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (from === pending && to === head) renamed++;
    };
    fs.fsyncSync = fd => {
      if (renamed && !injected) {
        const info = fs.fstatSync(fd, { bigint: true });
        if (info.isDirectory() && `${info.dev}:${info.ino}` === owner.directoryId) {
          injected++;
          throw Object.assign(new Error('synthetic vault flush failure'), { code: 'EIO' });
        }
      }
      return fsyncSync(fd);
    };
    // local-device imports the ESM namespace. Restore it before close or admission.
    syncBuiltinESMExports();
    await assert.rejects(device.enqueue(edit('B')), {
      message: 'Local device unavailable', code: 'LOCAL_PUBLICATION_UNCERTAIN',
    });
  } finally {
    fs.renameSync = renameSync;
    fs.fsyncSync = fsyncSync;
    syncBuiltinESMExports();
  }
  assert.equal(renamed, 1, 'B must publish the head');
  assert.equal(injected, 1, 'must interrupt the first subsequent vault directory flush');
}

async function publish(t, interrupt) {
  const f = fixture(t);
  const { options, owner } = f;
  const device = open({ ...options, initialize: true }, owner);
  try {
    assert.equal(await device.enqueue(edit('A')), 'pending');
    if (interrupt) await interruptCommit(device, owner);
    else assert.equal(await device.enqueue(edit('B')), 'pending');
  } finally {
    device.close();
  }
  assert.equal(fs.readdirSync(options.directory).some(name => name.startsWith('.writer-')), false);
  assert.equal(owner.active(), true);
  return f;
}

for (const operation of ['reopen', 'restore']) {
  test(`${operation} refuses an uncertain final vault flush after close`, async t => {
    const { root, options, owner } = await publish(t, true);
    const before = evidence(root);
    let result, failure;
    try {
      result = operation === 'reopen' ? open(options, owner) : restore(options, owner);
    } catch (error) {
      failure = error;
    }
    const admitted = operation === 'reopen' ? Boolean(result) : result === true;
    t.diagnostic(`${operation} improper admissions ${Number(admitted)}/1`);
    if (operation === 'reopen' && result) result.close();
    assert.deepEqual(evidence(root), before, 'denial must preserve both roots');
    assert.ok(failure instanceof Error, 'expected synchronous refusal');
    assert.equal(failure.message, 'Local device unavailable');
  });

  test(`${operation} accepts clean AB under the same active owner`, async t => {
    const { options, owner } = await publish(t, false);
    if (operation === 'restore') assert.equal(restore(options, owner), true);
    const device = open(options, owner);
    try {
      const { edits, since, blocked } = await device.snapshot();
      assert.equal(since, 0);
      assert.equal(blocked, false);
      assert.deepEqual(edits, ['A', 'B'].map(text => ({
        status: 'pending', delivery: { device: 'phone', source: 'current', ...edit(text) },
      })));
      assert.deepEqual(await device.changes(), []);
    } finally {
      device.close();
    }
  });
}
