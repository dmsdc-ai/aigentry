import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPlan, digestTree, runInstall } from '../modules/installer/index.mjs';

function fixture(t, name, pkg, version) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'occupied-target-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, 'prefix');
  const outside = join(root, 'outside');
  const artifactRoot = join(root, 'artifacts');
  const tree = join(artifactRoot, 'item');
  for (const dir of [prefix, outside, tree]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const valid = JSON.stringify({ name: pkg, version });
  writeFileSync(join(tree, 'package.json'), valid);
  writeFileSync(join(artifactRoot, 'index.json'), JSON.stringify({
    schema: 'aigentry.artifacts/v1',
    artifacts: [{ pkg, version, path: 'item', digest: digestTree(tree).digest }]
  }));
  return {
    input: { action: 'install', prefix, artifactRoot, only: [name], independentRoots: [outside] },
    target: join(prefix, 'node_modules', pkg),
    independent: join(outside, 'node_modules', pkg),
    valid
  };
}

function occupy(dir, metadata) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, 'keep.txt');
  const file = join(dir, 'package.json');
  writeFileSync(marker, 'original');
  if (metadata !== undefined) writeFileSync(file, metadata);
  return () => {
    assert.equal(readFileSync(marker, 'utf8'), 'original');
    if (metadata === undefined) assert.equal(existsSync(file), false);
    else assert.ok(readFileSync(file, 'utf8') === metadata, 'metadata changed');
  };
}

function checkPlan(input, target, state, writes, verdict) {
  const plan = buildPlan(input);
  assert.equal(plan.steps.length, 1);
  const [step] = plan.steps;
  assert.equal(step.target, target);
  assert.deepEqual([step.state, plan.writes, plan.verdict, plan.exitCode],
    [state, writes, verdict, verdict === 'blocked' ? 1 : 0]);
  if (verdict === 'blocked') assert.deepEqual(plan.blocking, input.only);
}

for (const [name, pkg, version] of [
  ['brain', '@dmsdc-ai/aigentry-brain', '0.3.1'],
  ['telepty', '@dmsdc-ai/aigentry-telepty', '0.8.5']
]) {
  const setup = t => fixture(t, name, pkg, version);
  test(`${name}: missing directory permits a fresh install`, t => {
    const { input, target } = setup(t);
    checkPlan(input, target, 'install', 1, 'pass');
    assert.equal(existsSync(target), false);
  });

  for (const [label, metadata] of [
    ['missing', undefined],
    ['malformed', '{"name":'],
    ['oversized', JSON.stringify({ name: pkg, version }).padEnd(1024 * 1024 + 1)],
    ['wrong name', JSON.stringify({ name: 'unrelated', version })]
  ]) {
    test(`${name}: occupied managed target with ${label} metadata blocks replacement`, t => {
      const { input, target } = setup(t);
      const unchanged = occupy(target, metadata);
      checkPlan(input, target, 'blocked', 0, 'blocked');
      // Only exercise the refusal path after confirming a blocked plan.
      assert.throws(() => runInstall({ ...input, apply: true, force: true, skipPreflight: true }),
        /plan is blocked/);
      unchanged();
    });

    test(`${name}: ${label} metadata outside the prefix permits separate placement`, t => {
      const { input, target, independent } = setup(t);
      const unchanged = occupy(independent, metadata);
      checkPlan(input, target, 'install', 1, 'pass');
      assert.equal(existsSync(target), false);
      unchanged();
    });
  }
}

test('compatible independent telepty avoids a duplicate install', t => {
  const { input, target, independent, valid } = fixture(t, 'telepty', '@dmsdc-ai/aigentry-telepty', '0.8.5');
  const unchanged = occupy(independent, valid);
  checkPlan(input, target, 'independent', 0, 'pass');
  assert.equal(existsSync(target), false);
  unchanged();
});
