// E2E13 — the same observation moment is compared in the GUI and in the CLI;
// a real screen size, scale, keyboard and screen reader click and cancel.
//
// Spec: the target and the error cause agree across surfaces; Korean line
// breaking, focus return, accessible names, reachability of the required
// buttons and measured contrast are recorded (A08-N, F08-N, F09-X, F10-R).
//
// Highest surface that exists: none for the GUI half. There is no GUI binary,
// no window, no renderer and no accessibility tree in this tree, and a real
// screen, a real keyboard and a real screen reader are external systems. The
// whole id is recorded as not reachable offline; the two cases below measure
// the absence rather than simulating any of it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, TREE } from './_harness.mjs';

test('E2E13 — the package now ships GUI surfaces, and the CLI half still cannot be compared with them', () => {
  // The gap closed on cand2, shown by this runner: `apps/` is in `files` and
  // the tree carries a web surface, a desktop launcher and an Obsidian plugin,
  // where before it carried none and preflight said `apps/server/main.mjs is
  // not part of this package`. What is still out of reach is the *comparison*:
  // every one of these needs a browser, an Electron shell or Obsidian to show
  // anything, none of which exists offline here.
  const apps = path.join(TREE, 'apps');
  const present = fs.existsSync(apps) ? fs.readdirSync(apps).sort() : [];
  for (const surface of ['web', 'desktop', 'server']) {
    assert.ok(present.includes(surface), `no apps/${surface}: ${present.join(', ')}`);
  }
  assert.ok(fs.existsSync(path.join(apps, 'web', 'index.html')), 'the web surface has no document');
  assert.ok(
    fs.existsSync(path.join(apps, 'desktop', 'launcher.mjs')),
    'the desktop surface has no launcher',
  );

  // Shipped, not merely present: `apps/` is one of the package roots.
  const pkg = JSON.parse(fs.readFileSync(path.join(TREE, 'package.json'), 'utf8'));
  assert.ok((pkg.files ?? []).includes('apps/'), `apps/ is not shipped: ${pkg.files}`);

  // And the entry agrees: preflight reports the runtime as present now.
  const answer = cli(['preflight']);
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
  // The CLI side of the comparison does exist and is stable, which is why the
  // gap is the GUI side only. Pinned so the successor can see which half is
  // already measurable.
  const first = cli(['preflight']).stdout;
  const second = cli(['preflight']).stdout;
  assert.equal(first, second, 'the CLI view of one moment is not stable');
  assert.ok(first.length > 0, 'the CLI printed nothing to compare');
});

// Missing, named exactly: a GUI binary or window surface, an accessibility
// tree to read accessible names and focus from, a contrast measurement, and a
// real screen, keyboard and screen reader (external systems, never simulated).
