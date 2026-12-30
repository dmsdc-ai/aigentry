// E2E13 — the same observation moment is compared in the GUI and in the CLI;
// a real screen size, scale, keyboard and screen reader click and cancel.
//
// Spec: the target and the error cause agree across surfaces; Korean line
// breaking, focus return, accessible names, reachability of the required
// buttons and measured contrast are recorded (A08-N, F08-N, F09-X, F10-R).
//
// Highest surface that exists: the window's own files under `apps/`, as files,
// and the CLI's `preflight` as the other half. No browser, Electron shell or
// Obsidian runs here, and a real screen, keyboard and screen reader are
// external systems, so no GUI behaviour is asserted and none is simulated.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { answered, cli, load, TREE } from './_harness.mjs';

test('E2E13 — the package now ships GUI surfaces, and the CLI half still cannot be compared with them', async () => {
  // What is still out of reach is the *comparison*: every surface below needs a
  // browser, an Electron shell or Obsidian to show anything.
  const apps = path.join(TREE, 'apps');
  const present = fs.existsSync(apps) ? fs.readdirSync(apps).sort() : [];
  for (const surface of ['web', 'desktop', 'server']) {
    assert.ok(present.includes(surface), `no apps/${surface}: ${present.join(', ')}`);
  }
  // The window's real contents: every file the server's own route table serves.
  const { STATIC_ROUTES } = await load('apps/server/static.mjs');
  const served = [...new Set(Object.values(STATIC_ROUTES).map((route) => route.file))];
  assert.ok(served.includes('index.html'), 'the web surface has no document');
  for (const file of served) {
    const stat = fs.lstatSync(path.join(apps, 'web', file), { throwIfNoEntry: false });
    assert.ok(stat?.isFile() && stat.size > 0, `apps/web/${file} is served but is not a file with content`);
  }
  assert.ok(
    fs.existsSync(path.join(apps, 'desktop', 'launcher.mjs')),
    'the desktop surface has no launcher',
  );

  // Shipped, not merely present: `apps/` is one of the package roots.
  const pkg = JSON.parse(fs.readFileSync(path.join(TREE, 'package.json'), 'utf8'));
  assert.ok((pkg.files ?? []).includes('apps/'), `apps/ is not shipped: ${pkg.files}`);

  // And the entry agrees: preflight reports the runtime as present.
  const answer = answered(cli(['preflight']));
  assert.match(answer.stdout, /apps\/server\/main\.mjs is present/, answer.stdout);
  assert.doesNotMatch(answer.stdout, /apps\/server\/main\.mjs is not part of this package/);

  // The one thing this journey set cannot do: drive any of them. No renderer is
  // started here, so nothing below asserts GUI behaviour.
  assert.equal(
    present.some((entry) => /electron|renderer/i.test(entry)),
    false,
    `an embedded renderer appeared — E2E13's comparison may now be reachable: ${present.join(', ')}`,
  );
});

test('E2E13 (gap) — the CLI half alone cannot be compared with anything', () => {
  // The CLI half of the comparison: one moment, asked for twice, reads the
  // same. The window half exists as files only (the case above).
  const first = answered(cli(['preflight'])).stdout;
  const second = answered(cli(['preflight'])).stdout;
  assert.equal(first, second, 'the CLI view of one moment is not stable');
  assert.ok(first.length > 0, 'the CLI printed nothing to compare');
});

// Missing, named exactly: something that renders the window, an accessibility
// tree to read accessible names and focus from, a contrast measurement, and a
// real screen, keyboard and screen reader (external systems, never simulated).
