import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = join(project, 'modules/installer/local-release.mjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function clean(path) {
  if (!fs.lstatSync(path).isDirectory()) return fs.unlinkSync(path);
  fs.chmodSync(path, 0o700);
  for (const name of fs.readdirSync(path)) clean(join(path, name));
  fs.rmdirSync(path);
}

function snapshot(path) {
  const info = fs.lstatSync(path, { bigint: true });
  const metadata = [info.ino, info.mode, info.ctimeNs];
  if (info.isDirectory()) {
    return [...metadata, fs.readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
  }
  assert.ok(info.isFile());
  return [...metadata, hash(fs.readFileSync(path))];
}

function fixture(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'reader-'));
  t.after(() => clean(root));
  const source = join(root, 'source');
  const prefix = join(root, 'prefix');
  const target = join(prefix, 'bin/aigentry');
  fs.mkdirSync(source);
  for (const name of ['package.json', 'ecosystem.json', 'bin', 'lib', 'shared', 'modules', 'apps', 'runtime/adapter']) {
    fs.cpSync(join(project, name), join(source, name), {
      recursive: true,
      filter(path) {
        const stat = fs.lstatSync(path);
        return !path.split('/').at(-1).startsWith('.') &&
          (stat.isDirectory() || (stat.isFile() && /\.(?:[cm]?js|json|svg|webmanifest|html|css)$/.test(path)));
      }
    });
  }

  function run(action, digest, previous, refuse = false) {
    const args = [operator, action];
    if (action !== 'digest') args.push('--prefix', prefix, '--digest', digest);
    if (['digest', 'install', 'plan-update', 'update'].includes(action)) args.push('--source', source);
    if (previous === null) args.push('--remove-initial');
    else if (previous) args.push('--previous-digest', previous);
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { HOME: root, PATH: '' }, encoding: 'utf8'
    });
    assert.equal(result.status, refuse ? 1 : 0, result.stderr);
    if (refuse) {
      assert.equal(result.stdout, '');
      return assert.equal(result.stderr.trim(), 'Local release refused. Failed at task store compatibility.');
    }
    return JSON.parse(result.stdout);
  }

  function refused(action, current, candidate) {
    const state = () => [snapshot(join(prefix, 'bin')), snapshot(join(prefix, 'share'))];
    const before = state();
    run(action, action === 'install' ? candidate : current.digest,
      action === 'rollback' ? candidate : undefined, true);
    assert.deepEqual(state(), before);
    assert.equal(fs.existsSync(join(prefix, '.aigentry-release.lock')), false);
    assert.equal(run('verify', current.digest).receipt, current.receipt);
  }

  const changeReader = () => fs.appendFileSync(join(source, 'modules/tasks/store.mjs'), '\n');
  const install = () => run('install', run('digest').digest);
  return { root, source, prefix, target, run, refused, changeReader, install };
}

const storePath = 'modules/tasks/store.mjs';
const currentRank = 3;
const tableStart = 'const storeReaders = new Map([\n';
const open = { forward: true, rollback: true, reversible: true };
const closed = { forward: false, rollback: false, reversible: false };

// The operator knows a store only by a row for its exact bytes. Without that row the other tests here still pass,
// because they compare the store with itself or expect a refusal, but every installed copy would refuse the update.
// So this asks for a plan to a made-up later store. A private copy of the operator gets a row for that one, with the
// current rank. The way there and the way back are both open only if the store of this tree has the same rank.
function currentReader(t, alter = () => {}) {
  const { root, source, prefix, run, changeReader, install } = fixture(t);
  const path = join(source, storePath);
  alter(path);
  const own = hash(fs.readFileSync(path));
  const first = install();
  const previous = first.digest;
  changeReader();
  const later = hash(fs.readFileSync(path));
  const { digest } = run('digest');
  const original = fs.readFileSync(operator, 'utf8');
  assert.equal(original.split(tableStart).length, 2, 'The operator has no single table of stores');
  const rows = [...original.matchAll(/^  \['([a-f0-9]{64})', (\d+)\],?\n/gm)].filter(row => row[1] === own);

  // Runs one action with a private copy of the operator. A refused action reports the reason and nothing else.
  const pins = { source, digest, 'previous-digest': previous };
  function ask(text, action = 'plan-update', options = pins, refused = false) {
    const tool = join(root, 'operator-copy.mjs');
    fs.writeFileSync(tool, text);
    const flags = Object.entries({ prefix, ...options }).flatMap(([key, value]) =>
      value === true ? ['--' + key] : ['--' + key, value]);
    const result = spawnSync(process.execPath, [tool, action, ...flags], {
      cwd: root, env: { HOME: root, PATH: '' }, encoding: 'utf8'
    });
    assert.ifError(result.error);
    if (refused) {
      return assert.deepEqual([result.status, result.stdout, result.stderr.trim()],
        [1, '', 'Local release refused. Failed at task store compatibility.']);
    }
    assert.notEqual(result.stdout, '', result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, action !== 'plan-update' || report.reversible ? 0 : 1);
    return report;
  }

  // Nobody has measured what the made-up store can read, so only the ways are compared.
  function plan(edit = text => text) {
    const { forward, rollback, reversible } =
      ask(edit(original).replace(tableStart, start => `${start}  ['${later}', ${currentRank}],\n`));
    return { forward, rollback, reversible };
  }

  // Two known stores without their files. The private copy of the operator takes the installed bytes for the store
  // `from` and the later bytes for the store `to`, wherever it names them.
  function named(from, to) {
    const digests = new Map([[own, '0'.repeat(64)], [from, own], [to, later]]);
    return original.replace(/[a-f0-9]{64}/g, name => digests.get(name) ?? name);
  }

  // The whole report of a plan must match.
  function between(from, to, ways) {
    const report = ask(named(from, to));
    assert.deepEqual(report, { currentDigest: previous, digest, ...ways, changed: false }, `${from} to ${to}`);
  }

  // So must the whole result of a completed action. Here `update` and `install` go to the later release, and `rollback`
  // returns from it.
  const linked = hash(JSON.stringify({ digest, previous: first.receipt }));
  function act(from, to, action, unchecked) {
    const back = action === 'rollback';
    const options = {
      update: pins, install: { source, digest }, rollback: { digest, 'previous-digest': previous },
    }[action];
    assert.deepEqual(facts(ask(named(from, to), action, options)), {
      digest: back ? previous : digest, receipt: back ? first.receipt : linked, changed: true,
      ...(unchecked ? { unchecked } : {}),
    }, `${action} between ${from} and ${to}`);
  }
  const refuse = (from, to, action) => ask(named(from, to), action,
    action === 'update' ? pins : { digest, 'previous-digest': previous }, true);
  return { own, rows, first, source, digest, linked, plan, ask, named, between, act, refuse };
}

// Everything that an action reports, except the health of the installed command.
const facts = ({ missing, statusExit, doctor, doctorExit, ...report }) => report;

test('the store of this tree has exactly one row in the operator, with the current rank', t => {
  const { own, rows, plan } = currentReader(t);
  assert.equal(own, hash(fs.readFileSync(join(project, storePath))));
  assert.deepEqual(rows.map(row => Number(row[2])), [currentRank],
    `${storePath} ${own} needs one reviewed row of rank ${currentRank} in the operator`);
  assert.deepEqual(plan(), open);
});

test('a missing, hidden, lower or higher row for the store of this tree closes the way', t => {
  const { own, rows, plan } = currentReader(t);
  assert.equal(rows.length, 1, `${storePath} ${own} has no single row in the operator`);
  const [line] = rows[0];
  const ranked = rank => `  ['${own}', ${rank}],\n`;
  for (const [what, replacement, expected] of [
    ['missing', '', closed],
    ['in a comment', line.replace('[', '// ['), closed],
    ...[0, 1, 2].map(rank => ['rank ' + rank, ranked(rank), { ...closed, forward: true }]),
    ['rank 4', ranked(4), { ...closed, rollback: true }],
    ['current rank', ranked(currentRank), open],
  ]) {
    assert.deepEqual(plan(text => text.replace(line, () => replacement)), expected, what);
  }
});

test('a store that differs only in a comment needs a row of its own', t => {
  const { own, rows, plan } = currentReader(t, path => fs.appendFileSync(path, '// Only a comment.\n'));
  assert.notEqual(own, hash(fs.readFileSync(join(project, storePath))));
  assert.deepEqual(rows, []);
  assert.deepEqual(plan(), closed);
});

// A rank does not cover two kinds of data. This was measured with real folders of each store:
// - A `decision-link` record is written and read by the exact stores and by the store of this tree. The other
//   measured stores refuse the whole folder.
// - An integer above 2^53-1 makes an exact store refuse the whole folder. The other measured stores read it, and the
//   store of this tree must read it too.
// The operator names such data and never opens it. It does not say whether a saved change can be sent again.
const lowerStores = [
  '90e9f6dba3c659da633a5aabebbb43f51b2957ede60ab0a73e8025f47973c790',
  'f144e4f306cc86e5b76fee875e79c57b2516e78cab943385cd205f45a5302774',
  'fddb27ed2820384d3db2b7dddee06292a3dafa0e4da6376833c5cd3b5a722a3b',
  '2021e64da460095a5c8f6ec551259ee681bf65eee0620891fee9c1ee94fc1653',
];
const lowerRanks = [0, 1, 1, 2];
const fallbackStore = '2258f71321f49a1772d3fb8f9ef4f2dd2f032755cd70257311fb8fb89c17b79e';
// It has the rank of the fallback store and reads the same data.
const siblingStore = '601036a0db5de2ef107bd7e813dc2bb2d39c19f46099d0f1b4ad6254cf50b50e';
const exactStores = [
  '2c99d70d4b9304d7a4ba5e464797ad5164f7280cd37aaf0b38160742abbbf4b4',
  '0d3eff9d55a83f4a87052a0bba24f51866be1a0e14888a4af9cd9997a4cd8c80',
  '78dfb78442c170f04a8dd1870521de4bff6de283f13f9988e011696c2793cd83',
  '92039a5d3bb092d761cc96be39ee452d07dde59ae65f69409dcdf594c12c7ea1',
];
const forwardOnly = { ...closed, forward: true };
const rollbackOnly = { ...closed, rollback: true };
const link = ['decision-link'];
const large = ['large-integer'];

test('the operator has one row for each measured store and for the store of this tree, and no other', () => {
  const rows = [...fs.readFileSync(operator, 'utf8').matchAll(/^  \['([a-f0-9]{64})', (\d+)\],?$/gm)]
    .map(([, store, rank]) => `${store} ${rank}`);
  assert.deepEqual(rows.sort(), [
    ...lowerStores.map((store, i) => `${store} ${lowerRanks[i]}`),
    ...[fallbackStore, siblingStore, ...exactStores, hash(fs.readFileSync(join(project, storePath)))]
      .map(store => `${store} ${currentRank}`),
  ].sort());
});

test('a plan between this store and each measured one names the data that an allowed way may lose', t => {
  const { own, between } = currentReader(t);
  for (const store of lowerStores) {
    between(store, own, forwardOnly);
    // The way forward would lose decision links, but it is refused. So nothing is named.
    between(own, store, rollbackOnly);
  }
  for (const store of [fallbackStore, siblingStore]) {
    between(store, own, { ...open, unchecked: { rollback: link } });
    between(own, store, { ...open, unchecked: { forward: link } });
  }
  for (const store of exactStores) {
    between(store, own, { ...open, unchecked: { rollback: large } });
    between(own, store, { ...open, unchecked: { forward: large } });
  }
});

test('a plan between two earlier stores names each kind of data only for the way that may lose it', t => {
  const { between } = currentReader(t);
  const exact = exactStores.at(-1);
  for (const store of lowerStores) {
    for (const newer of [fallbackStore, siblingStore]) {
      between(store, newer, forwardOnly);
      between(newer, store, rollbackOnly);
    }
    between(store, exact, { ...forwardOnly, unchecked: { forward: large } });
    between(exact, store, { ...rollbackOnly, unchecked: { rollback: large } });
  }
  for (const store of [fallbackStore, siblingStore]) {
    between(store, exact, { ...open, unchecked: { forward: large, rollback: link } });
    between(exact, store, { ...open, unchecked: { forward: link, rollback: large } });
  }
  between(exactStores[0], exact, open);
  between(fallbackStore, siblingStore, open);
  between(siblingStore, fallbackStore, open);
  // The ranks below the current one, against each other.
  const [rank0, rank1, otherRank1, rank2] = lowerStores;
  between(rank0, rank1, forwardOnly);
  between(rank1, rank0, rollbackOnly);
  between(rank1, otherRank1, open);
  for (const store of [rank0, rank1, otherRank1]) {
    between(store, rank2, forwardOnly);
    between(rank2, store, rollbackOnly);
  }
  // With these, the stores 2021e64d and 601036a0 are compared with every other one, both ways.
  for (const strict of exactStores.slice(0, -1)) {
    between(rank2, strict, { ...forwardOnly, unchecked: { forward: large } });
    between(strict, rank2, { ...rollbackOnly, unchecked: { rollback: large } });
    between(siblingStore, strict, { ...open, unchecked: { forward: large, rollback: link } });
    between(strict, siblingStore, { ...open, unchecked: { forward: link, rollback: large } });
  }
});

test('a completed update, install or rollback names the same data as the plan', t => {
  const { own, act } = currentReader(t);
  const exact = exactStores.at(-1);
  for (const [from, to, unchecked] of [
    [fallbackStore, own, { rollback: link }],
    [own, fallbackStore, { forward: link }],
    [siblingStore, own, { rollback: link }],
    [own, siblingStore, { forward: link }],
    [exact, own, { rollback: large }],
    [own, exact, { forward: large }],
    [siblingStore, exact, { forward: large, rollback: link }],
    [exact, siblingStore, { forward: link, rollback: large }],
    [siblingStore, fallbackStore],
  ]) {
    // The way forward is over when a rollback starts, so the rollback names only its own way.
    const back = unchecked?.rollback && { rollback: unchecked.rollback };
    for (const action of ['update', 'install']) {
      act(from, to, action, unchecked);
      act(from, to, 'rollback', back);
    }
  }
});

test('an install without a way back names only the way forward, and a refused action reports nothing', t => {
  const { own, act, refuse } = currentReader(t);
  const exact = exactStores.at(-1);
  for (const store of lowerStores.slice(-2)) {
    for (const [to, unchecked] of [[own], [exact, { forward: large }]]) {
      refuse(store, to, 'update');
      act(store, to, 'install', unchecked);
      refuse(store, to, 'rollback');
      // Return for the next pair, as two stores without a difference.
      act(exactStores[0], exact, 'rollback');
    }
  }
});

test('a first, repeated or removed installation has nothing to name', t => {
  const { own, first, source, digest, linked, ask, named, act } = currentReader(t);
  const text = named(fallbackStore, own);
  const same = { digest, receipt: linked, changed: false };
  assert.deepEqual(facts(first),
    { digest: first.digest, receipt: hash(JSON.stringify({ digest: first.digest, previous: null })), changed: true });
  act(fallbackStore, own, 'update', { rollback: link });
  assert.deepEqual(facts(ask(text, 'install', { source, digest })), same);
  assert.deepEqual(facts(ask(text, 'update', { source, digest, 'previous-digest': digest })), same);
  act(fallbackStore, own, 'rollback', { rollback: link });
  assert.deepEqual(ask(text, 'rollback', { digest: first.digest, 'remove-initial': true }),
    { digest: null, restoredFrom: first.receipt, changed: true });
  assert.deepEqual(facts(ask(text, 'install', { source, digest })),
    { digest, receipt: hash(JSON.stringify({ digest, previous: null })), changed: true });
});

for (const active of ['current', 'unknown']) {
  test('install refuses a different unknown reader before publication from ' + active, t => {
    const { run, refused, changeReader, install } = fixture(t);
    if (active === 'unknown') changeReader();
    const current = install();
    changeReader();
    const candidate = run('digest').digest;
    assert.notEqual(candidate, current.digest);
    refused('install', current, candidate);
  });
}

test('rollback refuses a correctly pinned predecessor with an unknown reader', t => {
  const { source, prefix, target, run, refused, changeReader, install } = fixture(t);
  const store = join(source, 'modules/tasks/store.mjs');
  const original = fs.readFileSync(store);
  changeReader();
  const previous = install();
  run('rollback', previous.digest, null);
  fs.writeFileSync(store, original);
  const current = install();
  assert.notEqual(previous.digest, current.digest);

  // Model pre-guard history without requiring a forbidden upgrade during setup.
  // Both releases were sealed by the operator. Keep both initial receipts intact.
  const record = JSON.stringify({ digest: current.digest, previous: previous.receipt });
  const receipt = hash(record);
  fs.writeFileSync(join(prefix, 'share/aigentry/receipts', receipt), record, { flag: 'wx', mode: 0o400 });
  const launcher = fs.readFileSync(target, 'utf8').replace(current.receipt, receipt);
  fs.unlinkSync(target);
  fs.writeFileSync(target, launcher, { flag: 'wx', mode: 0o500 });
  assert.equal(run('verify', current.digest).receipt, receipt);
  refused('rollback', { digest: current.digest, receipt }, previous.digest);
});

for (const reader of ['current', 'unknown']) {
  test('install and rollback allow an unchanged ' + reader + ' reader across distinct releases', t => {
    const { source, target, run, changeReader, install } = fixture(t);
    if (reader === 'unknown') changeReader();
    const first = install();
    const launcher = fs.readFileSync(target);
    fs.appendFileSync(join(source, 'apps/web/index.html'), '\n');
    const second = install();
    assert.notEqual(second.digest, first.digest);
    assert.equal(second.changed, true);
    assert.equal(run('verify', second.digest).receipt, second.receipt);
    const restored = run('rollback', second.digest, first.digest);
    assert.equal(restored.changed, true);
    assert.equal(restored.receipt, first.receipt);
    assert.deepEqual(fs.readFileSync(target), launcher);
    assert.equal(run('verify', first.digest).receipt, first.receipt);
    // Equal bytes read equal data, even if nobody knows the reader. So no way has a condition.
    assert.deepEqual(run('plan-update', second.digest, first.digest),
      { currentDigest: first.digest, digest: second.digest, ...open, changed: false });
    const updated = run('update', second.digest, first.digest);
    assert.equal(updated.receipt, second.receipt);
    for (const result of [first, second, restored, updated]) assert.equal(Object.hasOwn(result, 'unchecked'), false);
  });
}
