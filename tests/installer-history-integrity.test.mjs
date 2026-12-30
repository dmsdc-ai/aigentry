import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPlan, buildPlan, digestTree, listTransactions, loadTransaction,
  revertTransaction, targetPath, TransactionError
} from '../modules/installer/index.mjs';

const brain = '@dmsdc-ai/aigentry-brain';
const devkit = '@dmsdc-ai/aigentry-devkit';
const terminal = '@dmsdc-ai/aterm';

function tree(path, name, version) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(path, 'payload'), name + '@' + version);
  return digestTree(path).digest;
}

function fixture(t, update = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'installer-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, 'prefix');
  const artifactRoot = join(root, 'artifacts');
  mkdirSync(prefix, { mode: 0o700 });
  const prior = update && tree(targetPath(prefix, brain), brain, '0.1.0');
  const artifacts = [[devkit, '0.1.14', 'devkit'], [brain, '0.3.2', 'brain']]
    .map(([pkg, version, path]) => ({
      pkg, version, path, digest: tree(join(artifactRoot, path), pkg, version)
    }));
  writeFileSync(join(artifactRoot, 'index.json'), JSON.stringify({
    schema: 'aigentry.artifacts/v1', artifacts
  }));
  const plan = buildPlan({
    prefix, artifactRoot, action: 'install', only: ['devkit', 'brain']
  });
  assert.equal(plan.writes, 2);
  const receipt = applyPlan({ prefix, plan });
  assert.equal(receipt.committed, true);
  assert.equal(receipt.verified, true);
  assert.deepEqual(receipt.placed.map(p => p.pkg).sort(), [brain, devkit]);
  assert.equal(receipt.displaced.length, update ? 1 : 0);
  const records = [...loadTransaction(prefix, receipt.id).records];
  assert.equal(records[0].schema, 'aigentry.installer.tx/v1');
  assert.equal(records.at(-1).step, 'committed');
  assert.equal(records.at(-1).placed, 2);
  return { ...receipt, records, prior };
}

// Include directory timestamps and file identities to catch moves undone after a late failure.
function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const data = stat.isDirectory()
    ? readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])
    : readFileSync(path);
  return [stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, data];
}

function refuse({ prefix, id, journal, records }, force, reason) {
  writeFileSync(journal, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const before = snapshot(prefix);
  let error;
  try {
    revertTransaction({ prefix, id, force });
  } catch (caught) {
    error = caught;
  }
  assert.deepEqual(snapshot(prefix), before, 'revert changed the prefix or transaction history');
  assert.ok(error instanceof TransactionError, 'expected a transaction refusal');
  assert.equal(error.rolledBack, false);
  if (reason) assert.match(error.message, reason);
}

const corruptions = [
  ['lost placement with intact commit', (rows, first) => rows.splice(rows.indexOf(first), 1)],
  ['short commit count', rows => { rows.at(-1).placed = 1; }],
  ['missing commit count', rows => { delete rows.at(-1).placed; }],
  ['non-numeric commit count', rows => { rows.at(-1).placed = '2'; }],
  ['wrong commit id', rows => { rows.at(-1).id = 'tx-20000101T000000Z-000000000000'; }],
  ['duplicate placement with matching count', (rows, first) => {
    rows.splice(-1, 0, { ...first });
    rows.at(-1).placed++;
  }],
  ['duplicate target in distinct slots', (rows, first, second) => {
    Object.assign(second, first, { slot: second.slot });
  }],
  ['duplicate slot across targets', (rows, first, second) => { second.slot = first.slot; }],
  ['missing stage', rows => rows.splice(rows.findIndex(r => r.step === 'staged'), 1)],
  ['conflicting stage digest', (rows, first, second) => {
    rows.find(r => r.step === 'staged' && r.slot === first.slot).digest = second.digest;
  }],
  ['missing component declaration', rows => rows[0].components.pop()],
  ['bogus precommit record', rows => rows.splice(-1, 0, { ...rows[1], step: 'bogus' })],
  ['placement after commit', rows => rows.push(rows.splice(-2, 1)[0])],
  ['missing displacement', rows => rows.splice(rows.findIndex(r => r.step === 'displaced'), 1), true],
  ['duplicate displacement', rows => {
    const index = rows.findIndex(r => r.step === 'displaced');
    rows.splice(index, 0, { ...rows[index] });
  }, true]
];

for (const force of [false, true]) {
  for (const [label, corrupt, update] of corruptions) {
    test(`reject ${label} before any change (force=${force})`, t => {
      const tx = fixture(t, update);
      corrupt(tx.records, ...tx.records.filter(r => r.step === 'placed'));
      refuse(tx, force);
    });
  }

  test(`fresh supported v1 install can be reverted (force=${force})`, t => {
    const { prefix, id } = fixture(t);
    const result = revertTransaction({ prefix, id, force });
    assert.equal(result.reverted, true);
    assert.deepEqual([...result.removed].sort(), [brain, devkit]);
    assert.deepEqual(result.restored, []);
    for (const pkg of [brain, devkit]) assert.equal(existsSync(targetPath(prefix, pkg)), false);
  });

  test(`supported v1 rollback restores the backup and removes the new package (force=${force})`, t => {
    const { prefix, id, prior } = fixture(t, true);
    const legacy = targetPath(prefix, terminal);
    tree(legacy, terminal, '0.2.14');
    const before = snapshot(legacy);
    const result = revertTransaction({ prefix, id, force });
    assert.equal(result.reverted, true);
    assert.deepEqual([...result.removed].sort(), [brain, devkit]);
    assert.deepEqual(result.restored, [{ pkg: brain, version: '0.1.0' }]);
    assert.equal(digestTree(targetPath(prefix, brain)).digest, prior);
    assert.equal(existsSync(targetPath(prefix, devkit)), false);
    assert.deepEqual(snapshot(legacy), before);
    assert.equal(loadTransaction(prefix, id).records.at(-1).step, 'reverted');
  });

  test(`legacy mixed v1 history remains readable and indivisible (force=${force})`, t => {
    const tx = fixture(t, true);
    // Reconstruct the retired v1 install slot alongside a real supported update.
    const target = targetPath(tx.prefix, terminal);
    renameSync(targetPath(tx.prefix, devkit), target);
    const version = '0.2.14';
    const digest = tree(target, terminal, version);
    const component = tx.records[0].components.find(c => c.pkg === devkit);
    Object.assign(component, { pkg: terminal, to: version });
    for (const row of tx.records.filter(r => r.pkg === devkit)) {
      Object.assign(row, { pkg: terminal, version, digest });
      if (row.step === 'placed') row.target = target;
    }
    refuse(tx, force, /aterm|archiv/i);
    assert.deepEqual(listTransactions(tx.prefix), [tx.id]);
    assert.deepEqual(loadTransaction(tx.prefix, tx.id).records, tx.records);
  });
}
