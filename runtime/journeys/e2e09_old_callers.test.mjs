// E2E09 — an installed old caller calls a new candidate and an old path;
// CLI/MCP/SDK/HTTP-01–10 are compared.
//
// Spec: output channel, exit, tool, synchronicity, fields, errors and durable
// results match the list of allowed differences (B03-B, B04-X, B05-N, B07-R,
// B08-X).
//
// Highest surface that exists: the `cli-route` op (the B02 route kernel) for
// channel/exit/runs, and the product CLI for the exit-code contract. The MCP,
// SDK and HTTP halves are covered by the tree's own compat suite against the
// recorded fixtures; a live MCP server, a live SDK consumer and a real HTTP
// origin are not reachable offline and are not simulated here.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { answered, cli, load, op, store, tmp, TREE, RUNTIME } from './_harness.mjs';

const route = (words, terminal) => op('cli-route', { words, terminal }).result;

/** Every entry below `dir` with its bytes, so any change to a caller's data shows. */
const contents = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort()
  .map((rel) => {
    const at = path.join(dir, rel);
    return [rel, fs.statSync(at).isDirectory() ? 'directory' : fs.readFileSync(at, 'hex')];
  });

test('E2E09 step 1 — channel, exit and "runs" are decided together, not guessed', () => {
  const good = route(['status'], true);
  assert.equal(good.channel, 'stdout');
  assert.equal(good.exit, 0);
  assert.equal(good.runs, 'nothing', 'a route decision started something');
  assert.equal(good.usage_error, false);

  const bad = route(['nosuchverb-dummy'], true);
  assert.equal(bad.channel, 'stderr', 'a refusal was sent to stdout');
  assert.equal(bad.exit, 2);
  assert.equal(bad.runs, 'nothing');
  assert.equal(bad.usage.refusal, 'UnknownCommand');
  assert.equal(bad.usage.offending, 'nosuchverb-dummy');
});

test('E2E09 step 2 — attachment is not one of the allowed differences', () => {
  // The same words from a terminal and from a pipe must decide the same route;
  // only the surface may differ, never the decision.
  for (const words of [['status'], ['help'], ['nosuchverb-dummy'], []]) {
    assert.deepEqual(
      route(words, true),
      route(words, false),
      `attachment changed the decision for ${JSON.stringify(words)}`,
    );
  }
});

// A measured difference, not a failure of either side: the engine's B02 route
// kernel and the product CLI are two vocabularies, and the journey step that
// needs one vocabulary is still not reachable. The verb `backup` shows it: the
// product offers it and answers it, and the kernel refuses the same word.
test('E2E09 (gap) — the engine router and the product CLI are different vocabularies', () => {
  const kernelSyntax = route(['status'], true);
  assert.ok(kernelSyntax, 'the kernel answered nothing');
  const refusal = route(['backup'], true);
  assert.equal(refusal.usage.refusal, 'UnknownCommand', JSON.stringify(refusal));
  const help = cli(['help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /^ *aigentry backup\b/m,
    'the product CLI does not offer backup: re-measure this row against that verb');
  // An offer is a verb that answers, not only a line of help.
  answered(cli(['backup']));
  // The kernel does route words of its own, so its refusal above is about the verb.
  const known = route(['doctor'], true);
  assert.equal(known.usage_error, false, 'the kernel stopped routing doctor');
  assert.equal(known.route, 'query');
});

test('E2E09 step 3 — the product exit-code contract holds for an old caller', async () => {
  const usage = cli(['nosuchverb-dummy']);
  // Measured: the product CLI answers an unknown verb with FAILED (1) while the
  // engine's route kernel answers the same words with USAGE (2). Both refuse
  // and both are stable, but they are not the same exit — a difference the
  // allowed-difference list has to cover. Pinned here, not judged.
  assert.equal(usage.code, 1, `${usage.code}: ${usage.stderr}`);
  assert.match(usage.stderr + usage.stdout, /Unknown command: nosuchverb-dummy/);
  const bare = cli([]);
  assert.ok([0, 2].includes(bare.code), `bare invocation exited ${bare.code}`);
  // 7 (inconclusive) must exist as its own code and never be folded into 0.
  // The re-home moved the exit table out of the entry into `lib/registry.js`,
  // so the entry alone is no longer where to look: read the entry and every
  // `lib/` module it delegates to, and require exactly one declaration.
  const sources = [path.join(TREE, 'bin', 'aigentry.js')].concat(
    fs.existsSync(path.join(TREE, 'lib'))
      ? fs.readdirSync(path.join(TREE, 'lib')).filter((f) => f.endsWith('.js'))
        .map((f) => path.join(TREE, 'lib', f))
      : [],
  );
  const declaring = sources.filter((f) => /INCONCLUSIVE:\s*7/.test(fs.readFileSync(f, 'utf8')));
  assert.equal(
    declaring.length, 1,
    `the inconclusive code is declared ${declaring.length} times: ${declaring.join(', ')}`,
  );

  // An old caller asks for a backup in its old words. A real verb answers,
  // names what is missing and leaves everything the caller owns as it was, so
  // the caller can ask again. Nobody states the offline window on its behalf.
  const dir = fs.realpathSync(tmp('old-caller'));
  const source = path.join(dir, 'source');
  const copy = path.join(dir, 'copy');
  const occupied = path.join(dir, 'occupied');
  fs.mkdirSync(source, { mode: 0o700 });
  const { slots, bytes } = (await store(source, 2)).snapshot();
  fs.mkdirSync(occupied, { mode: 0o700 });
  fs.writeFileSync(path.join(occupied, 'note.txt'), 'dummy\n', { mode: 0o600 });
  const before = contents(dir);

  const topic = cli(['help', 'backup']);
  assert.equal(topic.code, 0, topic.stderr);
  assert.match(topic.stdout, /aigentry backup\b/);
  const bareBackup = answered(cli(['backup']));
  assert.equal(bareBackup.code, 2, `${bareBackup.code}: ${bareBackup.stderr}`);
  const noWindow = answered(cli(['backup', source, copy]));
  const ontoData = answered(cli(['backup', source, occupied]));
  for (const refused of [bareBackup, noWindow, ontoData]) {
    assert.ok([1, 2].includes(refused.code), `${refused.code}: ${refused.stderr}`);
    assert.equal(refused.stdout, '', 'a refused backup reported something as done');
  }
  assert.match(noWindow.stderr, /offline[_ -]window/i, 'the caller was not told what is missing');
  assert.deepEqual(contents(dir), before, 'a refused backup changed something');

  // The window was all that was missing: once the caller states it, the same
  // store is copied and verified.
  const { backup } = await load('modules/recovery/backup.mjs');
  const stated = backup(source, copy, { window: 'dummy-window', sourceState: { slots, bytes } });
  assert.equal(stated.verified, true, String(stated.reason));
});

test('E2E09 step 4 — the allowed-difference evidence is the recorded fixtures', () => {
  // The four non-CLI surfaces are only reachable through the tree's recorded
  // fixtures. This case asserts they are present and named, so the journey row
  // points at real evidence rather than at an absent suite.
  const compat = path.join(RUNTIME, 'compat');
  const here = fs.existsSync(compat) ? fs.readdirSync(compat).sort() : [];
  assert.ok(here.length > 0, 'the compat suite is not in this tree');
  // Measured on cand2: cli, sdk, http, stdio **and mcp** are each named here.
  // The MCP half of E2E09 had no offline evidence in this tree until u6mcp
  // landed `compat/mcp/`; the canary that said so has fired and is replaced by
  // the positive assertion below.
  for (const surface of ['cli', 'sdk', 'http', 'stdio']) {
    assert.ok(
      here.some((entry) => entry.includes(surface)),
      `no compat entry for ${surface}: ${here.join(', ')}`,
    );
  }
  // The MCP surface now has offline evidence of its own: a suite and a runner.
  // Both must be there, or the row goes back to having none.
  assert.ok(here.includes('mcp'), `no MCP compat entry: ${here.join(', ')}`);
  for (const file of ['aigentry-mcp.test.mjs', 'run-mcp.sh']) {
    assert.ok(
      fs.existsSync(path.join(compat, 'mcp', file)),
      `compat/mcp is present but carries no ${file}`,
    );
  }
});
