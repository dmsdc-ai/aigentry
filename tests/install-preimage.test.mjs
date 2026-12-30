import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPlan, buildPlan, digestTree, verifyArtifact } from '../modules/installer/index.mjs';

const pkg = '@dmsdc-ai/aigentry-brain';
const version = '0.3.2';
const prior = JSON.stringify({ name: pkg, version: '0.3.1' });

for (const change of ['appeared', 'wrong name', 'invalid JSON', 'same declaration, different directory']) {
  test(`commit refuses a target changed during staging: ${change}`, t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'install-preimage-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const prefix = join(root, 'prefix');
    const artifactRoot = join(root, 'artifacts');
    const tree = join(artifactRoot, 'item');
    const target = join(prefix, 'node_modules', pkg);
    const file = join(target, 'package.json');
    mkdirSync(prefix, { mode: 0o700 });
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name: pkg, version }));
    writeFileSync(join(artifactRoot, 'index.json'), JSON.stringify({
      schema: 'aigentry.artifacts/v1',
      artifacts: [{ pkg, version, path: 'item', digest: digestTree(tree).digest }]
    }));
    const fresh = change === 'appeared';
    if (!fresh) {
      mkdirSync(target, { recursive: true });
      writeFileSync(file, prior);
    }
    const plan = buildPlan({ prefix, artifactRoot, only: ['brain'], action: fresh ? 'install' : 'update' });
    assert.equal(plan.steps[0].state, fresh ? 'install' : 'update');
    const metadata = change === 'wrong name' ? JSON.stringify({ name: 'other', version })
      : change === 'invalid JSON' ? '{' : prior;
    function verify(entry) {
      const trusted = verifyArtifact(entry);
      if (change === 'same declaration, different directory') renameSync(target, join(root, 'original'));
      mkdirSync(target, { recursive: true });
      writeFileSync(file, metadata);
      writeFileSync(join(target, 'keep.txt'), 'untouched');
      return trusted;
    }
    assert.throws(() => applyPlan({ plan, prefix, verify }), { name: 'TransactionError', rolledBack: true });
    assert.equal(readFileSync(file, 'utf8'), metadata);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'untouched');
  });
}
