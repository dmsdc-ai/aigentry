import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync
} from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ArtifactError, TransactionError, digestTree, loadTransaction, revertTransaction, runInstall, targetPath
} from '../modules/installer/index.mjs';

const brain = '@dmsdc-ai/aigentry-brain';
const archived = '@dmsdc-ai/aterm';
const unrelated = '@dmsdc-ai/helper';

function putPackage(path, name, version) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version }));
  writeFileSync(join(path, 'payload.txt'), name + '@' + version);
}

function fixture(t, force) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'nested-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, 'prefix');
  mkdirSync(prefix, { mode: 0o700 });
  const target = targetPath(prefix, brain);

  function prepare(action, nested = unrelated) {
    const version = action === 'install' ? '0.3.1' : '0.3.2';
    const artifactRoot = join(root, action);
    const source = join(artifactRoot, 'brain');
    putPackage(source, brain, version);
    putPackage(targetPath(source, nested), nested, '0.2.14');
    const digest = digestTree(source).digest;
    writeFileSync(join(artifactRoot, 'index.json'), JSON.stringify({
      schema: 'aigentry.artifacts/v1', artifacts: [{ pkg: brain, version, path: 'brain', digest }]
    }));
    const apply = () => runInstall({
      action, artifactRoot, prefix, only: ['brain'], apply: true, force, skipPreflight: true
    });
    return { apply, digest, source };
  }

  function commit(artifact) {
    const result = artifact.apply();
    assert.equal(result.exitCode, 0);
    assert.equal(result.receipt.committed, true);
    assert.deepEqual(result.receipt.placed.map(p => p.pkg), [brain]);
    assert.equal(digestTree(target).digest, artifact.digest);
    return result.receipt;
  }

  return { root, prefix, target, prepare, commit };
}

// Include the source, all transaction paths and directory metadata to catch rollback after writes.
function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const data = stat.isDirectory()
    ? readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])
    : readFileSync(path);
  return [stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, data];
}

function expectDenied(t, root, operation) {
  const before = snapshot(root);
  let error;
  try {
    operation();
  } catch (caught) {
    error = caught;
  }
  const after = snapshot(root);
  t.diagnostic(JSON.stringify({
    scenario: t.name, forbiddenTreeModifications: Number(!isDeepStrictEqual(before, after)),
    reason: error?.message ?? 'returned normally'
  }));
  assert.deepEqual(after, before, 'forbidden tree or journal modification');
  assert.ok(error instanceof TransactionError || error instanceof ArtifactError,
    'expected installer refusal before writes');
  assert.match(error.message, /aterm|archiv/i);
}

for (const force of [false, true]) {
  test(`deny nested aterm in install artifact (force=${force})`, t => {
    const { root, prepare } = fixture(t, force);
    expectDenied(t, root, prepare('install', archived).apply);
  });

  test(`deny nested aterm in upgrade preimage (force=${force})`, t => {
    const { root, target, prepare } = fixture(t, force);
    putPackage(target, brain, '0.3.1');
    putPackage(targetPath(target, archived), archived, '0.2.14');
    expectDenied(t, root, prepare('update').apply);
  });

  for (const location of ['backup', 'installed']) {
    test(`deny revert with nested aterm in ${location} tree (force=${force})`, t => {
      const { root, prefix, target, prepare, commit } = fixture(t, force);
      const old = prepare('install');
      commit(old);
      const next = prepare('update');
      const receipt = commit(next);
      assert.equal(receipt.displaced.length, 1);
      const { backup } = receipt.displaced[0];
      assert.equal(digestTree(backup).digest, old.digest);
      const tree = location === 'backup' ? backup : target;
      putPackage(targetPath(tree, archived), archived, '0.2.14');

      if (location === 'installed') {
        // Model a pre-retirement placement without requiring the new installer to accept it.
        // Keep both journal digests and the original artifact index consistent with those bytes.
        putPackage(targetPath(next.source, archived), archived, '0.2.14');
        const digest = digestTree(next.source).digest;
        assert.equal(digestTree(target).digest, digest);
        const indexFile = join(root, 'update', 'index.json');
        const index = JSON.parse(readFileSync(indexFile, 'utf8'));
        index.artifacts[0].digest = digest;
        writeFileSync(indexFile, JSON.stringify(index));
        const { records } = loadTransaction(prefix, receipt.id);
        const entries = records.filter(r => ['staged', 'placed'].includes(r.step));
        assert.deepEqual(entries.map(r => r.digest), [next.digest, next.digest]);
        // The journal also announces the placing move ahead of it, with the same digest.
        const announced = records.filter(r => r.step === 'intent' && r.move === 'placed');
        assert.deepEqual(announced.map(r => r.digest), [next.digest]);
        for (const entry of [...entries, ...announced]) entry.digest = digest;
        writeFileSync(receipt.journal, records.map(r => JSON.stringify(r) + '\n').join(''));
      }
      expectDenied(t, root, () => revertTransaction({ prefix, id: receipt.id, force }));
    });
  }

  test(`unrelated nested dependency survives install, upgrade and revert (force=${force})`, t => {
    const { prefix, target, prepare, commit } = fixture(t, force);
    const old = prepare('install');
    commit(old);
    const receipt = commit(prepare('update'));
    assert.equal(digestTree(receipt.displaced[0].backup).digest, old.digest);
    const result = revertTransaction({ prefix, id: receipt.id, force });
    assert.equal(result.reverted, true);
    assert.deepEqual(result.restored, [{ pkg: brain, version: '0.3.1' }]);
    assert.equal(digestTree(target).digest, old.digest);
  });
}
