/**
 * REC characterization for the offline backup/restore contract.
 *
 * Every case is file-only and fully synthetic: a fresh owner-only directory
 * in the system temp dir, literal dummy changes, no service, network,
 * install, real user or real data. The module under characterization is
 * loaded from the read-only tree named by AIGENTRY_WORK_FIXTURE, which this
 * suite never writes to.
 *
 * These cases describe the behaviour the preserved module actually has. Where
 * an observed behaviour falls short of a 12-recovery.md goal the assertion
 * records what happens today and the gap is listed in Evidence.md instead of
 * being asserted as if the goal were met.
 */
import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join as hostJoin } from 'node:path';
import { pathToFileURL } from 'node:url';

import { asOtherUser } from './support/legacy-posix.mjs';
import { privateRoot } from './support/private-root.mjs';
import { windowsEvidence } from './support/windows-evidence.mjs';

const evidence = windowsEvidence('recovery', nodeTest);
const { test } = evidence; // node:test itself, except on Windows

const WORK = process.env.AIGENTRY_WORK_FIXTURE;
assert.ok(
  WORK && existsSync(WORK),
  'AIGENTRY_WORK_FIXTURE must point at the WORK tree that contains modules/recovery/backup.mjs',
);
// On Windows the captured modules run inside one private directory that they see
// as /; elsewhere these are node:fs, the system temp dir and the fixture itself.
const { fs, join, scratchRoot, workModule, hostPath } = privateRoot(realpathSync.native(WORK));

const { backup, restore } = await import(workModule('modules/recovery/backup.mjs'));
const { openStore } = await import(workModule('modules/tasks/store.mjs'));

// Scratch lives in the system temp dir only: the staged WORK tree is read-only.
const SCRATCH_ROOT = scratchRoot;

/** A fresh owner-only scratch root per test, removed afterwards. */
function scratch(t) {
  const base = fs.mkdtempSync(join(SCRATCH_ROOT, 'recovery-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return path => join(base, path);
}

const change = (changeId, id, base, body) =>
  ({ changeId, source: 'current', kind: 'task', id, base, body });

/** Three slots over two records plus one note - all literal dummy values. */
function seedStore(path) {
  const store = openStore(path);
  store.apply(change('c1', '1384', 0, { title: 'baseline', state: 'open' }));
  store.apply(change('c2', '1384', 1, { title: 'baseline', state: 'done' }));
  store.apply({ ...change('c3', 'rec-note', 0, { note: 'seeded' }), kind: 'note' });
  return store;
}

const read = path => fs.readFileSync(path, 'utf8');
const entries = root => fs.readdirSync(root).sort();

// REC06 / G03-X: the last confirmed change is gone, the manifest is intact.
test('REC06 a backup missing its last confirmed change is refused, destination unpublished', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const before = store.snapshot();
  backup(store, at('backup'));

  fs.rmSync(at('backup/change-3'), { recursive: true });
  assert.deepEqual(entries(at('backup')), ['change-1', 'change-2', 'manifest']);

  assert.throws(() => restore(at('backup'), at('restored')), /slot count does not match/);
  // The shortened replay is not accepted and nothing is published.
  assert.equal(fs.existsSync(at('restored')), false);
  // Source store and the remaining backup bytes are untouched.
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(entries(at('backup')), ['change-1', 'change-2', 'manifest']);
});

// REC05 / G09-X: checkpoint body damage must fail the check, never truncate.
test('REC05 a damaged checkpoint body fails verification instead of being dropped', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  store.compact();
  store.apply(change('c4', '1384', 2, { title: 'after-compaction', state: 'open' }));
  backup(store, at('backup'));

  const checkpoint = entries(at('backup')).find(name => name.startsWith('checkpoint-'));
  assert.ok(checkpoint, 'the backup carries an active checkpoint');
  const body = at(`backup/${checkpoint}/entry`);
  const raw = read(body);
  const damaged = raw.slice(0, 64) + raw.slice(64).replace('baseline', 'DAMAGED!');
  assert.notEqual(damaged, raw);
  fs.writeFileSync(body, damaged, { mode: 0o600 });

  assert.throws(() => restore(at('backup'), at('restored')), /digest check/);
  assert.equal(fs.existsSync(at('restored')), false);
  // No silent substitution with empty data and no automatic truncation.
  assert.equal(read(body), damaged);
  assert.ok(entries(at('backup')).includes(checkpoint));
});

// REC09 / G07-B: changes made after the baseline must stay identifiable and
// must not be folded into, or erased by, a restore of that baseline.
test('REC09 post-baseline changes are preserved separately from the restored baseline', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  const receipt = backup(store, at('backup'));
  assert.equal(receipt.slots, 3);

  store.apply(change('c5', '1384', 2, { title: 'post-baseline edit', state: 'open' }));
  store.apply({ ...change('c6', 'rec-note', 1, { note: 'post-baseline note' }), kind: 'note' });
  const live = store.snapshot();
  assert.equal(live.slots, 5);

  // Restoring the baseline into an empty location yields the baseline only.
  const restored = restore(at('backup'), at('restored'));
  assert.equal(restored.slots, 3);
  assert.equal(openStore(at('restored'), { openMode: 'existing' }).snapshot().slots, 3);
  // The live store keeps every post-baseline change; both copies coexist.
  assert.deepEqual(store.snapshot(), live);
  // Restore refuses to touch the active store directly (overlap/non-empty).
  assert.throws(() => restore(at('backup'), at('store')), /not empty, refusing to overwrite/);
  assert.deepEqual(store.snapshot(), live);
});

// REC11 / G06-R: the same restore repeated into an occupied destination.
test('REC11 a repeated restore into an occupied destination preserves existing bytes', t => {
  const at = scratch(t);
  const store = seedStore(at('store'));
  backup(store, at('backup'));
  const first = restore(at('backup'), at('restored'));

  const names = entries(at('restored'));
  const bytes = names.map(name => read(at(`restored/${name}/entry`)));

  assert.throws(() => restore(at('backup'), at('restored')), /not empty, refusing to overwrite/);
  // Zero additional writes: the destination is byte-identical to the first run.
  assert.deepEqual(entries(at('restored')), names);
  assert.deepEqual(names.map(name => read(at(`restored/${name}/entry`))), bytes);
  assert.equal(first.verified, true);
});

// REC12 / G09-N: composed and decomposed Hangul, spaces, emoji and large safe
// integers must survive byte-exact; the two Hangul forms stay distinct records.
test('REC12 Unicode bodies round-trip byte-exact and keep NFC/NFD apart', t => {
  const at = scratch(t);
  const composed = '\uAC00\uB098';          // NFC 가나
  const decomposed = '\u1100\u1161\u1102\u1161'; // NFD 가나
  assert.notEqual(composed, decomposed);

  const store = openStore(at('store'));
  store.apply(change('u1', 'nfc', 0, { title: composed, state: 'open' }));
  store.apply(change('u2', 'nfd', 0, { title: decomposed, state: 'open' }));
  store.apply(change('u3', 'mixed', 0,
    { title: '  spaced \t tab \u2028 line ', state: 'open', count: Number.MAX_SAFE_INTEGER }));
  const before = store.snapshot();

  backup(store, at('backup'));
  restore(at('backup'), at('restored'));

  for (const name of entries(at('store')).filter(n => n.startsWith('change-'))) {
    assert.equal(read(at(`restored/${name}/entry`)), read(at(`store/${name}/entry`)), name);
  }
  const after = openStore(at('restored'), { openMode: 'existing' }).snapshot();
  assert.deepEqual(after, before);
  assert.equal(after.slots, 3);
});

// Windows only: what the host itself answers, and what the model must refuse.
if (evidence.onWindows) {
  evidence.platformCases({
    root: () => hostPath('/'),
    made: () => hostPath(openStore('/native-store').dir),
  });

  evidence.nativeCase('the captured backup as it is copies nothing', async (native) => {
    const asItIs = await import(pathToFileURL(hostJoin(WORK, 'modules/recovery/backup.mjs')).href);
    const [source, target] = ['source', 'target'].map(name => hostJoin(hostPath('/'), `as-it-is-${name}`));
    mkdirSync(source, { mode: 0o700 });
    native('as it is: source refused without a numeric owner', () =>
      assert.throws(() => asItIs.backup(source, target), /getuid is not a function/));
    native('as it is: nothing is stored', () => {
      assert.equal(existsSync(target), false);
      assert.deepEqual(readdirSync(source), []);
    });
  });

  evidence.modelCase('a destination under an unsafe parent is refused', (modelled, t) => {
    const at = scratch(t);
    const store = seedStore(at('store'));
    const refused = parent => () =>
      assert.throws(() => backup(store, at(`${parent}/backup`)), /Unsafe backup destination parent/);
    asOtherUser(() => fs.mkdirSync(at('foreign'), { mode: 0o700 }));
    modelled('control: foreign parent refused', refused('foreign'));
    mkdirSync(hostPath(at('unrecorded')), { mode: 0o700 });
    modelled('control: unrecorded parent refused', refused('unrecorded'));
    fs.mkdirSync(at('loose'), { mode: 0o777 });
    modelled('control: loose parent refused', refused('loose'));
  });

  evidence.close();
}
