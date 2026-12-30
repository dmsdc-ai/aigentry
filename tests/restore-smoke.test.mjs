import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openStore } from '../modules/tasks/store.mjs';
import { enginePath } from '../runtime/adapter/cli.mjs';

const cli = fileURLToPath(new URL('../bin/aigentry.js', import.meta.url));
// A built engine decides the copy and names the refusal; without one the recovery module does.
const refusal = fs.existsSync(enginePath(fileURLToPath(new URL('..', import.meta.url))))
  ? { incomplete: /refused \(source_unverifiable\)/, truncated: /refused \(source_unverifiable\)/ }
  : { incomplete: /backup\/source_incomplete/, truncated: /Backup manifest slot count does not match/ };

/** What the operator states about a store whose writers have stopped. */
const held = ({ slots, bytes }) => ['--window', 'the only writer has returned',
  '--source-slots', String(slots), '--source-bytes', String(bytes)];

test('CLI restores checkpoint and tail history and rejects a missing last slot', () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'restore-smoke-'));
  const [source, archive, restored, broken, rejected] =
    ['source', 'archive', 'restored', 'broken', 'rejected'].map(name => join(root, name));

  function backup(expected, ...args) {
    const result = spawnSync(process.execPath, [cli, 'backup', ...args], {
      cwd: root, env: { HOME: root, TMPDIR: root }, encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result.stderr;
  }

  try {
    const store = openStore(source);
    for (let base = 0; base < 4; base++) {
      if (base === 3) assert.equal(store.compact().checkpoint, 2);
      const receipt = store.apply({
        changeId: 'edit-' + base, source: 'current', kind: 'task', id: '1369', base,
        body: { title: 'synthetic ' + base, state: base === 3 ? 'done' : 'open' },
      });
      assert.equal(receipt.status, 'applied');
    }
    const before = store.snapshot();
    assert.equal(before.checkpoint, 2);
    assert.deepEqual(before.history.map(h => h.changeId), ['edit-0', 'edit-1', 'edit-2', 'edit-3']);

    assert.equal(before.slots, 4);

    // The window: `store` is the only writer and does not write again. Checked after the copy.
    assert.match(backup(1, source, archive), /--window, --source-slots, --source-bytes required/);
    assert.match(backup(1, source, archive, ...held({ ...before, slots: 5 })), refusal.incomplete);
    assert.equal(fs.existsSync(archive), false, 'a refused backup left a copy');
    backup(0, source, archive, ...held(before));
    assert.deepEqual(openStore(source, { openMode: 'existing' }).snapshot(), before);
    backup(0, '--restore', archive, restored, ...held(before));
    assert.deepEqual(openStore(restored, { openMode: 'existing' }).snapshot(), before);

    fs.cpSync(archive, broken, { recursive: true });
    fs.rmSync(join(broken, 'change-4'), { recursive: true });
    const entries = fs.readdirSync(root).sort();
    const error = backup(1, '--restore', broken, rejected, ...held(before));
    assert.match(error, refusal.truncated);
    assert.equal(fs.lstatSync(rejected, { throwIfNoEntry: false }), undefined);
    assert.deepEqual(fs.readdirSync(root).sort(), entries);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
