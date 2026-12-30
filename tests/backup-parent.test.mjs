import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../modules/tasks/store.mjs';
import { backup, restore } from '../modules/recovery/backup.mjs';

// Each case builds its own store in a private folder and is its only writer, so
// it holds the offline window. It takes the pinned state itself, from a snapshot
// made when writing stopped.
const WINDOW = 'test:backup-parent';
const pinned = ({ slots, bytes }) => ({ window: WINDOW, sourceState: { slots, bytes } });

// A copy can return without being verified, so one that must succeed says so.
function verified(receipt) {
  assert.equal(receipt.verified, true, receipt.reason ?? '');
  return receipt;
}

function fixture(t) {
  assert.notEqual(process.getuid(), 0, 'run unprivileged');
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'backup-parent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o700);
  const store = openStore(join(root, 'store'));
  store.apply({ changeId: 'c1', source: 'current', kind: 'task', id: '1',
    base: 0, body: { title: 'synthetic', state: 'open' } });
  const archive = join(root, 'archive');
  const held = pinned(store.snapshot());
  assert.equal(verified(backup(store, archive, held)).slots, 1);
  return { root, store, held, archive };
}

function directory(path, mode) {
  fs.mkdirSync(path);
  fs.chmodSync(path, mode);
  assert.equal(fs.lstatSync(path).mode & 0o7777, mode);
  return path;
}

function state(path) {
  const { ino, mode, ctimeNs } = fs.lstatSync(path, { bigint: true });
  return { ino, mode, ctimeNs, entries: fs.readdirSync(path).sort() };
}

for (const existing of [false, true]) {
  const kind = existing ? 'empty' : 'absent';
  test(`private parents allow backup and restore to ${kind} destinations`, t => {
    const { root, store, held } = fixture(t);
    const parent = directory(join(root, 'private'), 0o700);
    const copy = join(parent, 'copy');
    const dest = join(parent, 'dest');
    if (existing) for (const path of [copy, dest]) directory(path, 0o700);
    assert.equal(backup(store, copy, held).verified, true);
    assert.equal(verified(restore(copy, dest, { window: WINDOW })).slots, 1);
    assert.deepEqual(openStore(dest).snapshot(), store.snapshot());
  });

  for (const operation of [backup, restore]) {
    for (const nested of [false, true]) {
      const location = nested ? 'ancestor' : 'parent';
      const mode = nested ? 0o770 : 0o777;
      test(`${operation.name} refuses ${kind} destination with shared ${location}`, t => {
        const { root, store, held, archive } = fixture(t);
        const shared = directory(join(root, 'shared'), mode);
        const parent = nested ? directory(join(shared, 'private'), 0o700) : shared;
        const dest = join(parent, 'dest');
        const paths = nested ? [shared, parent] : [parent];
        if (existing) paths.push(directory(dest, 0o700));
        const before = paths.map(state);
        const source = operation === backup ? store : archive;
        const options = operation === backup ? held : { window: WINDOW };
        try {
          // The shared folder has to be the reason. Any other error, such as an
          // unstated window, would leave the folder untouched as well.
          assert.throws(() => operation(source, dest, options),
            { name: 'Error', message: 'Unsafe backup destination parent or symlink: ' + shared });
        } finally {
          assert.deepEqual(paths.map(state), before, 'publication changed the destination tree');
        }
      });
    }
  }
}
