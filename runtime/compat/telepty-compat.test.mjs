// telepty-compat.test.mjs — compatibility pins for the telepty surface
//
// Two suites in ONE file, separated by top-level suite name so they can be run
// (and logged) independently with `--test-name-pattern`:
//
//   CH  — characterization of PRESERVED PTY 0.11.4 (60c5a8b) behaviour.
//         Must be green. Describes what the staged sources do today; it does
//         not say whether that is desirable. Covers D07 (bin aliases / install
//         coordinates) and D05 (handoff status transitions).
//
//   RED — executable contract for the not-yet-existing offline transition
//         planner `./telepty-plan.mjs` (`planTelepty(manifest, options = {})`).
//         Expected to fail today. The failures are REAL semantic deltas, not an
//         import error: when the planner file is absent the suite falls back to
//         `currentDisplayJob()`, which reproduces the current display semantics
//         (product identified by PACKAGE NAME) from the same staged manifest.
//
// Offline by construction: no network, no daemon, no real command execution, no
// npm, no registry lookup. The express app is replaced by an inert in-process
// router and the handoff store by a synthetic plain object.
//
// Fixture location is portable: set AIGENTRY_PTY_FIXTURE to a directory that
// contains `package.json` and `src/routes/coordination.js`. Without the env var
// the usual staged layouts next to this file are probed.
//
// Run:
//   node --test --test-reporter=tap --test-name-pattern='^CH'  telepty-compat.test.mjs
//   node --test --test-reporter=tap --test-name-pattern='^RED' telepty-compat.test.mjs

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Fixture resolution (portable, explicit, never silently skipped)
// ---------------------------------------------------------------------------

const FIXTURE_MARKERS = ['package.json', path.join('src', 'routes', 'coordination.js')];

function looksLikeFixture(dir) {
  return FIXTURE_MARKERS.every((marker) => fs.existsSync(path.join(dir, marker)));
}

function resolveFixtureDir() {
  const fromEnv = process.env.AIGENTRY_PTY_FIXTURE;
  const candidates = fromEnv
    ? [path.resolve(fromEnv)]
    : [
        path.resolve(HERE, '..', 'in', 'pty'),
        path.resolve(HERE, 'pty'),
        path.resolve(HERE, 'fixtures', 'pty')
      ];
  for (const dir of candidates) {
    if (looksLikeFixture(dir)) return dir;
  }
  throw new Error(
    'not runnable from the public tree: fixture withheld — fixtures/pty. ' +
      'This suite is not skipped and never counts as a pass. Set ' +
      'AIGENTRY_PTY_FIXTURE to a directory containing ' +
      FIXTURE_MARKERS.join(' and ') + '. Probed: ' + candidates.join(', ')
  );
}

const FIXTURE_DIR = resolveFixtureDir();
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'package.json'), 'utf8'));
const coordination = require(path.join(FIXTURE_DIR, 'src', 'routes', 'coordination.js'));
const binOwnershipPath = path.join(FIXTURE_DIR, 'src', 'bin-ownership.js');
const binOwnership = fs.existsSync(binOwnershipPath) ? require(binOwnershipPath) : null;

// ---------------------------------------------------------------------------
// Inert router: the handler contract of express that coordination.js actually
// uses (app.post/get/patch, req.params/body/query, res.status().json()).
// Nothing listens on a socket.
// ---------------------------------------------------------------------------

function createInertRouter() {
  const routes = [];
  const register = (method) => (pattern, handler) =>
    routes.push({ method, pattern, segments: pattern.split('/').filter(Boolean), handler });

  const app = {
    post: register('POST'),
    get: register('GET'),
    patch: register('PATCH'),
    put: register('PUT'),
    delete: register('DELETE')
  };

  function match(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    for (const route of routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < parts.length; i++) {
        const seg = route.segments[i];
        if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(parts[i]);
        else if (seg !== parts[i]) { ok = false; break; }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  function request({ method, path: pathname, body = {}, query = {} }) {
    const hit = match(method, pathname);
    if (!hit) return { routed: false, status: null, body: null };
    const req = { params: hit.params, body, query };
    const captured = { status: 200, body: undefined, replied: false };
    const res = {
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; captured.replied = true; return res; }
    };
    hit.route.handler(req, res);
    return { routed: true, status: captured.status, body: captured.body, replied: captured.replied };
  }

  return { app, request, routes };
}

function makeBusClient(readyState) {
  return { readyState, received: [], send(raw) { this.received.push(JSON.parse(raw)); } };
}

// Synthetic store + deterministic uuid source + captured console output.
function createHandoffHarness({ ids = [], store = {} } = {}) {
  const queue = [...ids];
  let counter = 0;
  const crypto = { randomUUID: () => (queue.length ? queue.shift() : `synthetic-uuid-${++counter}`) };
  const open = makeBusClient(1);
  const closed = makeBusClient(0);
  const busClients = [open, closed];
  const logs = [];

  const { app, request } = createInertRouter();
  coordination.registerHandoffRoutes(app, { handoffs: store, crypto, busClients });

  function call(spec) {
    const original = console.log;
    console.log = (...args) => { logs.push(args.map(String).join(' ')); };
    try {
      return request(spec);
    } finally {
      console.log = original;
    }
  }

  return { call, store, logs, bus: open, mutedBus: closed };
}

const FROZEN_TS = '2020-01-02T03:04:05.000Z';

function seedHandoff(store, id, overrides = {}) {
  const record = {
    id,
    source_session_id: null,
    deliberation_id: null,
    synthesis: { tasks: [] },
    status: 'pending',
    auto_execute: false,
    claimed_by: null,
    created_at: FROZEN_TS,
    updated_at: FROZEN_TS,
    progress: [],
    result: null,
    ...overrides
  };
  Object.defineProperty(store, id, { value: record, enumerable: true, writable: true, configurable: true });
  return record;
}

// ===========================================================================
// CH · D07 — product name, bin aliases, install coordinates
// ===========================================================================

describe('CH · D07 bin aliases and install coordinates (PTY 0.11.4)', () => {
  it('CH-D07-1 fixture identity is the characterized artifact', () => {
    assert.equal(MANIFEST.name, '@dmsdc-ai/aigentry-telepty');
    assert.equal(MANIFEST.version, '0.11.4');
    assert.equal(MANIFEST.main, 'daemon.js');
  });

  it('CH-D07-2 bin map recount: exactly four aliases, exact targets (S5)', () => {
    assert.deepEqual(MANIFEST.bin, {
      'aigentry-telepty': 'install.js',
      telepty: 'cli.js',
      'telepty-install': 'install.js',
      'telepty-mcp': 'mcp-server/index.mjs'
    });
    assert.equal(Object.keys(MANIFEST.bin).length, 4);
  });

  it('CH-D07-3 two of the four aliases are the installer; the default command is cli.js', () => {
    const installerAliases = Object.keys(MANIFEST.bin)
      .filter((name) => MANIFEST.bin[name] === 'install.js')
      .sort();
    assert.deepEqual(installerAliases, ['aigentry-telepty', 'telepty-install']);
    // D07/S5: the package name itself is an installer alias. Anything that
    // derives the command to run from the package name runs the installer.
    assert.equal(MANIFEST.bin['aigentry-telepty'], 'install.js');
    assert.equal(MANIFEST.bin.telepty, 'cli.js');
    assert.equal(MANIFEST.bin['telepty-mcp'], 'mcp-server/index.mjs');
  });

  it('CH-D07-4 the package declares no Aigentry dependency (S7 recount: 8 direct deps)', () => {
    const deps = Object.keys(MANIFEST.dependencies).sort();
    assert.deepEqual(deps, [
      '@modelcontextprotocol/sdk',
      '@xterm/headless',
      'cors',
      'express',
      'node-pty',
      'prompts',
      'ws',
      'zod'
    ]);
    assert.equal(deps.filter((d) => /aigentry/i.test(d)).length, 0);
  });

  it('CH-D07-5 legacy and scoped packages collide on the shared `telepty` link', (t) => {
    if (!binOwnership) return t.skip('src/bin-ownership.js not staged in this fixture');
    assert.equal(binOwnership.SCOPED_NAME, MANIFEST.name);
    // The legacy package name is byte-identical to one of this package's bins.
    assert.equal(binOwnership.LEGACY_NAME, 'aigentry-telepty');
    assert.ok(Object.hasOwn(MANIFEST.bin, binOwnership.LEGACY_NAME));

    const diagnosis = binOwnership.diagnoseBinOwnership(fakeHost({ ownManifestReadable: true }));
    assert.equal(diagnosis.scoped, true);
    assert.equal(diagnosis.binDir, '/opt/npm/bin');
    assert.equal(diagnosis.legacy.present, true);
    assert.equal(diagnosis.legacy.version, '0.9.9');
    // Observed state: scoped package installed, yet `telepty` points at legacy.
    assert.equal(diagnosis.bins.telepty.owner, 'legacy');
    assert.equal(diagnosis.bins['telepty-install'].owner, 'scoped');
    // A bin only the legacy package declares is not contested, so not reported.
    assert.equal(Object.hasOwn(diagnosis.bins, 'legacy-only'), false);
  });

  it('CH-D07-6 unreadable own manifest degrades the compared bin set to `telepty` alone', (t) => {
    if (!binOwnership) return t.skip('src/bin-ownership.js not staged in this fixture');
    const diagnosis = binOwnership.diagnoseBinOwnership(fakeHost({ ownManifestReadable: false }));
    // readOwnBin's catch returns { telepty: 'cli.js' }: the other three aliases
    // silently stop being compared. No error surfaces anywhere in the result.
    assert.deepEqual(Object.keys(diagnosis.bins), ['telepty']);
    assert.equal(diagnosis.legacy.present, true);
  });

  it('CH-D07-7 the migration notice is text only and is absent without a legacy install', (t) => {
    if (!binOwnership) return t.skip('src/bin-ownership.js not staged in this fixture');
    assert.equal(binOwnership.formatMigrationNotice({ diagnosis: { legacy: { present: false } }, version: '0.11.4' }), null);
    const notice = binOwnership.formatMigrationNotice({
      diagnosis: binOwnership.diagnoseBinOwnership(fakeHost({ ownManifestReadable: true })),
      version: '0.11.4'
    });
    assert.match(notice, /aigentry-telepty@0\.9\.9/);
    assert.match(notice, /owner now: legacy/);
    assert.match(notice, /telepty --version/);
  });

  // CH-D07-8 — placed from `req13/u22entry-controller-request.md` verbatim.
  // The entrypoint table may not edit the compat suites, so the case is
  // applied here unchanged. It characterizes an agreement between two preserved
  // artifacts and must stay green.
  it('CH-D07-8 the U22 entrypoint table matches the measured bin ownership (B08)', () => {
    const contracts = path.join(HERE, '..', '..', 'shared', 'contracts');
    const tableFile = path.join(contracts, 'entrypoints.json');
    assert.ok(fs.existsSync(tableFile), 'shared/contracts/entrypoints.json is missing');
    const rows = JSON.parse(fs.readFileSync(tableFile, 'utf8')).entrypoints;
    const byBin = new Map(rows.map((r) => [r.bin, r]));

    // every alias of the characterized manifest has exactly one row, pointing at
    // the same implementation the manifest declares
    for (const [bin, target] of Object.entries(MANIFEST.bin)) {
      assert.equal(rows.filter((r) => r.bin === bin).length, 1, `${bin}: not exactly one row`);
      assert.equal(byBin.get(bin).implemented_by, target, `${bin}: implementation drifted`);
      assert.equal(byBin.get(bin).pkg, MANIFEST.name, `${bin}: package drifted`);
    }

    // the installer aliases are exactly the install.js ones, and none of them
    // offers a status query (03-sources.md:54)
    const installers = rows.filter((r) => r.pkg === MANIFEST.name && r.is_installer).map((r) => r.bin).sort();
    assert.deepEqual(installers, ['aigentry-telepty', 'telepty-install']);
    for (const bin of installers) {
      assert.equal(byBin.get(bin).status_command == null, true, `${bin} has a status mapping`);
    }

    // the reader agrees with the file and refuses the installer as a query
    const entrypoints = require(path.join(contracts, 'entrypoints.cjs'));
    assert.equal(entrypoints.isInstaller('aigentry-telepty'), true);
    assert.equal(entrypoints.isInstaller('telepty'), false);
    assert.equal(entrypoints.statusCommand('telepty-install'), 'absent');
    assert.equal(entrypoints.resolve('telepty').implemented_by, 'cli.js');
  });
});

// A whole npm prefix as data: no real filesystem, no platform dependence.
function fakeHost({ ownManifestReadable }) {
  const PREFIX = '/opt/npm';
  const GLOBAL_ROOT = `${PREFIX}/lib/node_modules`;
  const PKG_ROOT = `${GLOBAL_ROOT}/@dmsdc-ai/aigentry-telepty`;

  const files = {
    [`${GLOBAL_ROOT}/aigentry-telepty/package.json`]: JSON.stringify({
      name: 'aigentry-telepty',
      version: '0.9.9',
      bin: { telepty: 'cli.js', 'telepty-install': 'install.js', 'legacy-only': 'legacy.js' }
    })
  };
  if (ownManifestReadable) {
    files[`${PKG_ROOT}/package.json`] = JSON.stringify({ name: MANIFEST.name, bin: MANIFEST.bin });
  }

  const links = {
    [`${PREFIX}/bin/telepty`]: '../lib/node_modules/aigentry-telepty/cli.js',
    [`${PREFIX}/bin/telepty-install`]: '../lib/node_modules/@dmsdc-ai/aigentry-telepty/install.js'
  };

  const fakeFs = {
    readFileSync(p) {
      if (Object.hasOwn(files, p)) return files[p];
      const err = new Error(`ENOENT: ${p}`);
      err.code = 'ENOENT';
      throw err;
    },
    lstatSync(p) {
      if (!Object.hasOwn(links, p)) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      return { isSymbolicLink: () => true };
    },
    readlinkSync(p) {
      if (!Object.hasOwn(links, p)) throw new Error(`EINVAL: ${p}`);
      return links[p];
    }
  };

  return { platform: 'linux', fs: fakeFs, env: {}, pkgRoot: PKG_ROOT };
}

// ===========================================================================
// CH · D05 — handoff lifecycle and the complete transition matrix
// ===========================================================================

describe('CH · D05 handoff status transitions (coordination.js 28-165)', () => {
  it('CH-D05-1 POST /api/handoff returns 201 with the pending record shape', () => {
    const h = createHandoffHarness({ ids: ['H1'] });
    const res = h.call({
      method: 'POST',
      path: '/api/handoff',
      body: { synthesis: { tasks: [{ t: 1 }, { t: 2 }] }, source_session_id: 'src-1', auto_execute: 'yes' }
    });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { handoff_id: 'H1', status: 'pending' });

    const record = h.store.H1;
    assert.equal(record.status, 'pending');
    assert.equal(record.source_session_id, 'src-1');
    assert.equal(record.deliberation_id, null);
    assert.equal(record.auto_execute, true); // truthy string coerced, not validated
    assert.equal(record.claimed_by, null);
    assert.deepEqual(record.progress, []);
    assert.equal(record.result, null);

    assert.equal(h.bus.received.length, 1);
    assert.equal(h.bus.received[0].type, 'handoff.created');
    assert.equal(h.bus.received[0].task_count, 2);
    assert.equal(h.mutedBus.received.length, 0); // readyState !== 1 is skipped
    assert.deepEqual(h.logs, ['[HANDOFF] Created H1 (2 tasks)']);
  });

  it('CH-D05-2 empty synthesis is rejected 400 and writes nothing', () => {
    const h = createHandoffHarness({ ids: ['H1'] });
    for (const body of [{}, { synthesis: '' }, { synthesis: null }, { synthesis: 0 }]) {
      const res = h.call({ method: 'POST', path: '/api/handoff', body });
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'synthesis is required' });
    }
    assert.deepEqual(Object.keys(h.store), []);
    assert.equal(h.bus.received.length, 0);
    assert.deepEqual(h.logs, []);
  });

  it('CH-D05-3 non-array synthesis.tasks yields task_count 0 (no validation)', () => {
    const h = createHandoffHarness({ ids: ['H1'] });
    h.call({ method: 'POST', path: '/api/handoff', body: { synthesis: { tasks: 'three' } } });
    assert.equal(h.bus.received[0].task_count, 0);
    assert.equal(h.store.H1.synthesis.tasks, 'three');
  });

  it('CH-D05-4 a colliding generated id is refused 409 and preserves the incumbent', () => {
    const h = createHandoffHarness({ ids: ['DUP'] });
    const existing = seedHandoff(h.store, 'DUP', { status: 'executing', claimed_by: 'agent-a' });
    const res = h.call({ method: 'POST', path: '/api/handoff', body: { synthesis: { tasks: [] } } });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'Handoff ID is already in use' });
    assert.equal(h.store.DUP, existing);
    assert.equal(h.store.DUP.status, 'executing');
  });

  it('CH-D05-5 GET list projects a summary and honours the status filter', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A', { status: 'pending', synthesis: { tasks: [1, 2, 3] } });
    seedHandoff(h.store, 'B', { status: 'completed', claimed_by: 'agent-b' });

    const all = h.call({ method: 'GET', path: '/api/handoff' });
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.map((x) => x.id).sort(), ['A', 'B']);
    assert.deepEqual(Object.keys(all.body[0]).sort(), [
      'auto_execute', 'claimed_by', 'created_at', 'deliberation_id',
      'id', 'source_session_id', 'status', 'task_count', 'updated_at'
    ]);
    assert.equal(all.body[0].task_count, 3);
    assert.equal(Object.hasOwn(all.body[0], 'synthesis'), false); // summary omits the payload

    const filtered = h.call({ method: 'GET', path: '/api/handoff', query: { status: 'completed' } });
    assert.deepEqual(filtered.body.map((x) => x.id), ['B']);
  });

  it('CH-D05-6 a non-object record in the store fails the whole list with 409', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A');
    h.store.poisoned = ['not', 'a', 'record'];
    const res = h.call({ method: 'GET', path: '/api/handoff' });
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'Invalid existing handoff record' });
  });

  it('CH-D05-7 GET /api/handoff/:id returns the full record, 404 for an unknown id', () => {
    const h = createHandoffHarness();
    const record = seedHandoff(h.store, 'A', { synthesis: { tasks: [1] } });
    const found = h.call({ method: 'GET', path: '/api/handoff/A' });
    assert.equal(found.status, 200);
    assert.deepEqual(found.body, record);

    const missing = h.call({ method: 'GET', path: '/api/handoff/nope' });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'Handoff not found' });
  });

  it('CH-D05-8 claim succeeds once; the second claim is 409 and keeps the first owner', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A');

    const first = h.call({ method: 'POST', path: '/api/handoff/A/claim', body: { agent_session_id: 'agent-1' } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { success: true, handoff_id: 'A', status: 'claimed' });
    assert.equal(h.store.A.status, 'claimed');
    assert.equal(h.store.A.claimed_by, 'agent-1');
    assert.equal(h.bus.received.at(-1).type, 'handoff.claimed');

    const second = h.call({ method: 'POST', path: '/api/handoff/A/claim', body: { agent_session_id: 'agent-2' } });
    assert.equal(second.status, 409);
    assert.deepEqual(second.body, { error: 'Handoff already claimed', claimed_by: 'agent-1' });
    assert.equal(h.store.A.claimed_by, 'agent-1');
  });

  it('CH-D05-9 claim validation order: state is checked before the body', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A');
    const pendingNoAgent = h.call({ method: 'POST', path: '/api/handoff/A/claim', body: {} });
    assert.equal(pendingNoAgent.status, 400);
    assert.deepEqual(pendingNoAgent.body, { error: 'agent_session_id is required' });

    seedHandoff(h.store, 'B', { status: 'executing', claimed_by: 'agent-x' });
    const busyNoAgent = h.call({ method: 'POST', path: '/api/handoff/B/claim', body: {} });
    assert.equal(busyNoAgent.status, 409); // 409 wins over the missing field
    assert.deepEqual(busyNoAgent.body, { error: 'Handoff already executing', claimed_by: 'agent-x' });

    const unknown = h.call({ method: 'POST', path: '/api/handoff/nope/claim', body: { agent_session_id: 'a' } });
    assert.equal(unknown.status, 404);
  });

  it('CH-D05-10 complete PATCH transition matrix for every status combination', () => {
    const states = ['pending', 'claimed', 'executing', 'completed', 'failed'];
    const targets = ['pending', 'claimed', 'executing', 'completed', 'failed', 'in_progress'];

    const actual = {};
    for (const from of states) {
      actual[from] = {};
      for (const to of targets) {
        const h = createHandoffHarness();
        seedHandoff(h.store, 'A', { status: from });
        const res = h.call({ method: 'PATCH', path: '/api/handoff/A', body: { status: to } });
        actual[from][to] = `${res.status}:${h.store.A.status}`;
      }
    }

    // `code:resulting status`. 200 = accepted, 400 = refused with state intact.
    const expected = {
      pending: {
        pending: '400:pending', claimed: '200:claimed', executing: '400:pending',
        completed: '400:pending', failed: '400:pending', in_progress: '400:pending'
      },
      claimed: {
        pending: '400:claimed', claimed: '400:claimed', executing: '200:executing',
        completed: '400:claimed', failed: '200:failed', in_progress: '400:claimed'
      },
      executing: {
        pending: '400:executing', claimed: '400:executing', executing: '400:executing',
        completed: '200:completed', failed: '200:failed', in_progress: '400:executing'
      },
      // Terminal: no key in validTransitions, so every target is refused.
      completed: {
        pending: '400:completed', claimed: '400:completed', executing: '400:completed',
        completed: '400:completed', failed: '400:completed', in_progress: '400:completed'
      },
      failed: {
        pending: '400:failed', claimed: '400:failed', executing: '400:failed',
        completed: '400:failed', failed: '400:failed', in_progress: '400:failed'
      }
    };

    assert.deepEqual(actual, expected);
  });

  it('CH-D05-11 a refused transition drops the message and emits no bus event', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A', { status: 'claimed', claimed_by: 'agent-1' });
    const res = h.call({
      method: 'PATCH',
      path: '/api/handoff/A',
      body: { status: 'completed', message: 'nearly done', result: { ok: true } }
    });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'Invalid transition: claimed -> completed' });
    assert.equal(h.store.A.status, 'claimed');
    assert.deepEqual(h.store.A.progress, []); // message lost with the rejection
    assert.equal(h.store.A.result, null);
    assert.equal(h.store.A.updated_at, FROZEN_TS);
    assert.equal(h.bus.received.length, 0);
  });

  it('CH-D05-12 an accepted transition appends progress, stores result, emits handoff.<status>', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A', { status: 'claimed', claimed_by: 'agent-1' });
    const res = h.call({
      method: 'PATCH',
      path: '/api/handoff/A',
      body: { status: 'executing', message: 'started', result: { partial: 1 } }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { success: true, handoff_id: 'A', status: 'executing' });
    assert.equal(h.store.A.progress.length, 1);
    assert.equal(h.store.A.progress[0].message, 'started');
    assert.deepEqual(h.store.A.result, { partial: 1 });
    assert.equal(h.bus.received.at(-1).type, 'handoff.executing');
    assert.equal(h.bus.received.at(-1).claimed_by, 'agent-1');
  });

  it('CH-D05-13 GAP: a terminal record still accepts message and result writes', () => {
    const h = createHandoffHarness();
    seedHandoff(h.store, 'A', { status: 'completed', claimed_by: 'agent-1', result: { ok: true } });
    const res = h.call({
      method: 'PATCH',
      path: '/api/handoff/A',
      body: { message: 'late note', result: { ok: false, rewritten: true } }
    });
    // No `status` field means the transition table is never consulted: the
    // record is mutated after completion and a handoff.completed event replays.
    assert.equal(res.status, 200);
    assert.equal(h.store.A.status, 'completed');
    assert.equal(h.store.A.progress.length, 1);
    assert.deepEqual(h.store.A.result, { ok: false, rewritten: true });
    assert.equal(h.bus.received.at(-1).type, 'handoff.completed');
  });

  it('CH-D05-14 PATCH on an unknown id is 404 and creates nothing', () => {
    const h = createHandoffHarness();
    const res = h.call({ method: 'PATCH', path: '/api/handoff/nope', body: { status: 'claimed' } });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Handoff not found' });
    assert.deepEqual(Object.keys(h.store), []);
  });

  it('CH-D05-15 the full lifecycle keeps one id and ends completed (D05-N)', () => {
    const h = createHandoffHarness({ ids: ['LIFE'] });
    assert.equal(h.call({ method: 'POST', path: '/api/handoff', body: { synthesis: { tasks: [1] } } }).status, 201);
    assert.deepEqual(h.call({ method: 'GET', path: '/api/handoff' }).body.map((x) => x.id), ['LIFE']);
    assert.equal(h.call({ method: 'POST', path: '/api/handoff/LIFE/claim', body: { agent_session_id: 'agent-1' } }).status, 200);
    assert.equal(h.call({ method: 'PATCH', path: '/api/handoff/LIFE', body: { status: 'executing' } }).status, 200);
    assert.equal(h.call({ method: 'PATCH', path: '/api/handoff/LIFE', body: { status: 'completed', result: { done: true } } }).status, 200);

    const final = h.call({ method: 'GET', path: '/api/handoff/LIFE' });
    assert.equal(final.body.id, 'LIFE');
    assert.equal(final.body.status, 'completed');
    assert.deepEqual(final.body.result, { done: true });
    assert.equal(Object.keys(h.store).length, 1);
  });
});

// ===========================================================================
// RED · planTelepty — contract for ./telepty-plan.mjs (does not exist yet)
// ===========================================================================
//
// Consumption rule being specified: the plan is for UI/report rendering ONLY.
// `actions` is always an empty array in this phase, so no consumer can derive a
// rename, publish, relink, service-registration or install step from it;
// `blocked` carries display-only reasons. The planner reads the manifest it is
// handed and nothing else — no npm registry, no network, no filesystem probe,
// no live bin/service name is touched.

const PLANNER_PATH = path.join(HERE, 'telepty-plan.mjs');

// Current behaviour, reproduced from the staged sources so that the Red result
// is a semantic delta rather than a module-not-found error:
//   * product identity today is the PACKAGE NAME (bin-ownership.js:24 SCOPED_NAME,
//     and formatMigrationNotice which prints package names to the user);
//   * the bin map fallback when the manifest cannot be used is readOwnBin's
//     `{ telepty: 'cli.js' }` (bin-ownership.js:148);
//   * there is no notion of a blocked plan or of actions anywhere today.
function currentDisplayJob(manifest, _options = {}) {
  const packageName = manifest && typeof manifest.name === 'string' ? manifest.name : '';
  const display = packageName.includes('/') ? packageName.slice(packageName.indexOf('/') + 1) : packageName;
  const bins = manifest && manifest.bin && typeof manifest.bin === 'object' ? manifest.bin : { telepty: 'cli.js' };
  return { product: display, command: display, packageName, bins };
}

describe('RED · planTelepty(manifest, options) offline transition planner', () => {
  let plan;
  let plannerPresent = false;

  before(async () => {
    plannerPresent = fs.existsSync(PLANNER_PATH);
    if (plannerPresent) {
      const mod = await import(new URL('./telepty-plan.mjs', import.meta.url).href);
      assert.equal(typeof mod.planTelepty, 'function', 'telepty-plan.mjs must export planTelepty');
      plan = mod.planTelepty;
    } else {
      plan = currentDisplayJob;
    }
  });

  const supported = () => JSON.parse(JSON.stringify({ name: MANIFEST.name, version: MANIFEST.version, bin: MANIFEST.bin }));

  it('RED-R1 product is the fixed product name Telepty, not the package name', () => {
    assert.equal(plan(supported()).product, 'Telepty');
  });

  it('RED-R2 command is the fixed base command telepty', () => {
    assert.equal(plan(supported()).command, 'telepty');
  });

  it('RED-R3 the planned command is never an installer alias', () => {
    const result = plan(supported());
    const target = MANIFEST.bin[result.command];
    assert.notEqual(target, 'install.js',
      `planned command "${result.command}" resolves to the installer (${target})`);
    assert.equal(target, 'cli.js');
  });

  it('RED-R4 packageName is the original name, unchanged', () => {
    assert.equal(plan(supported()).packageName, '@dmsdc-ai/aigentry-telepty');
  });

  it('RED-R5 bins is the exact original bin object', () => {
    assert.deepEqual(plan(supported()).bins, MANIFEST.bin);
  });

  it('RED-R6 actions is an empty array for a supported manifest', () => {
    const result = plan(supported());
    assert.ok(Array.isArray(result.actions), 'actions must be an array');
    assert.deepEqual(result.actions, []);
  });

  it('RED-R7 blocked is an array, empty for a supported manifest with no rename request', () => {
    const result = plan(supported());
    assert.ok(Array.isArray(result.blocked), 'blocked must be an array');
    assert.deepEqual(result.blocked, []);
  });

  it('RED-R8 options.requestRename === true is blocked with a stated reason', () => {
    const result = plan(supported(), { requestRename: true });
    assert.ok(Array.isArray(result.blocked), 'blocked must be an array');
    assert.ok(result.blocked.length > 0, 'a rename request must be blocked');
    assert.ok(result.blocked.some((reason) => /rename/i.test(String(reason))),
      'at least one blocked reason must name the rename');
  });

  it('RED-R9 a blocked rename still reports the original names unchanged', () => {
    const result = plan(supported(), { requestRename: true });
    assert.equal(result.packageName, '@dmsdc-ai/aigentry-telepty');
    assert.deepEqual(result.bins, MANIFEST.bin);
  });

  it('RED-R10 a blocked rename plans no action', () => {
    assert.deepEqual(plan(supported(), { requestRename: true }).actions, []);
  });

  it('RED-R11 an unsupported manifest (foreign package) is blocked', () => {
    const result = plan({ name: 'some-other-package', version: '1.0.0', bin: { other: 'x.js' } });
    assert.ok(Array.isArray(result.blocked), 'blocked must be an array');
    assert.ok(result.blocked.length > 0, 'a foreign manifest must be blocked');
  });

  it('RED-R12 a manifest with no bin map is blocked, not silently defaulted', () => {
    const result = plan({ name: MANIFEST.name, version: MANIFEST.version });
    assert.ok(Array.isArray(result.blocked), 'blocked must be an array');
    assert.ok(result.blocked.length > 0, 'a manifest without bins must be blocked');
    assert.notDeepEqual(result.bins, { telepty: 'cli.js' },
      'bins must not be invented from the readOwnBin fallback');
  });

  it('RED-R13 planning is pure: deterministic and non-mutating', () => {
    const manifest = supported();
    const snapshot = JSON.parse(JSON.stringify(manifest));
    const first = plan(manifest);
    const second = plan(manifest);
    assert.deepEqual(manifest, snapshot, 'the input manifest must not be mutated');
    assert.deepEqual(first, second, 'repeated planning must produce the same plan');
  });
});
