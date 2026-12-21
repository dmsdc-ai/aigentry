'use strict';
/**
 * Contract and persistence checks that need no browser.
 *
 * They run first: if the shared contract is already broken there is no point
 * reading a screen, and the UI checks below depend on the records these checks
 * seed. Every check states its expectation so the report can be read without
 * this file.
 */
const { assert, assume } = require('./errors.cjs');
const contract = require('./contract.cjs');
const { findRecord, findConflict, revisionOf } = require('./api.cjs');
const fixtures = require('./fixtures.cjs');

const stable = value => JSON.stringify(sortKeys(value));

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

async function readState(api, step) {
  const response = await api.getState();
  assert(response.ok, `GET /api/state answered HTTP ${response.status}`, {
    expected: '2xx with the state snapshot',
    actual: `HTTP ${response.status}: ${response.text.slice(0, 200)}`,
    where: response.url,
  });
  if (step) step.note(`GET /api/state -> HTTP ${response.status}, ${Array.isArray(response.body && response.body.records) ? response.body.records.length : '?'} record(s)`);
  return response.body;
}

const CHECKS = [
  {
    id: 'state-contract',
    title: 'GET /api/state matches the shared contract',
    expectation: 'schemaVersion 1, slots, records, conflicts, sessions, hosts, devices, capabilities.sessions, storeId',
    async run({ api }, step) {
      const response = await api.getState();
      assert(response.ok, `GET /api/state answered HTTP ${response.status}`, {
        expected: '2xx',
        actual: `HTTP ${response.status}: ${response.text.slice(0, 200)}`,
        where: response.url,
      });
      const problems = contract.validateState(response.body);
      assert(problems.length === 0, 'GET /api/state violates the shared contract', { problems, where: response.url });
      assert(response.body.capabilities.sessions === false,
        'capabilities.sessions is not false in GET /api/state',
        {
          expected: 'false — the contract pins capabilities:{sessions:false} on this endpoint',
          actual: response.body.capabilities.sessions,
          where: response.url,
        });
      step.evidence('storeId', response.body.storeId);
      step.evidence('slots', response.body.slots);
    },
  },

  {
    id: 'static-assets',
    title: 'index.html, /sw.js and /manifest.webmanifest are served same-origin',
    expectation: 'all three answer 2xx from the loopback origin with no redirect off box',
    async run({ api }, step) {
      const wanted = [
        { path: '/', mustMatch: /<html/i, label: 'app shell' },
        { path: '/sw.js', mustMatch: /./, label: 'service worker' },
        { path: '/manifest.webmanifest', mustMatch: /\{/, label: 'web manifest' },
      ];
      const problems = [];
      for (const item of wanted) {
        const response = await api.getAsset(item.path);
        step.note(`GET ${item.path} -> HTTP ${response.status} ${response.headers['content-type'] || '(no content-type)'}`);
        if (!response.ok) {
          problems.push(`${item.label} ${item.path}: HTTP ${response.status}`);
          continue;
        }
        if (!item.mustMatch.test(response.text)) problems.push(`${item.label} ${item.path}: body does not look like ${item.label}`);
      }
      assert(problems.length === 0, 'a same-origin asset of the shared contract is missing or wrong', { problems });
    },
  },

  {
    id: 'seed-change-flow',
    title: 'POST /api/change accepts the synthetic records and GET /api/state returns them',
    expectation: 'each POST answers {receipt, conflict:false}; every id is stored verbatim at revision 1',
    async run({ api }, step) {
      const problems = [];
      for (const seed of fixtures.seeds()) {
        const response = await api.postChange({ ...seed, base: 0 });
        if (!response.ok) {
          problems.push(`${seed.kind} ${seed.id}: HTTP ${response.status} ${response.text.slice(0, 160)}`);
          continue;
        }
        const shape = contract.validateChangeResponse(response.body);
        if (shape.length) problems.push(`${seed.kind} ${seed.id}: ${shape.join('; ')}`);
        else if (response.body.conflict !== false) problems.push(`${seed.kind} ${seed.id}: creation reported conflict:true against base 0`);
      }
      assert(problems.length === 0, 'seeding the synthetic records failed', { problems });

      const state = await readState(api, step);
      const missing = [];
      for (const seed of fixtures.seeds()) {
        const record = findRecord(state, seed);
        if (!record) missing.push(`${seed.kind} ${seed.id} is absent from records[]`);
        else if (record.id !== seed.id) missing.push(`${seed.kind} id was rewritten: sent '${seed.id}', stored '${record.id}'`);
        else if (record.revision !== 1) missing.push(`${seed.kind} ${seed.id}: revision ${record.revision}, expected 1`);
      }
      assert(missing.length === 0, 'a seeded record is missing or was rewritten', { problems: missing });
      step.evidence('seeded', fixtures.seeds().length);
    },
  },

  {
    id: 'unknown-fields-preserved',
    title: 'Fields the contract does not define survive a write and read back',
    expectation: `note 'qa-note-alpha' keeps ${fixtures.UNKNOWN_FIELD} byte for byte`,
    async run({ api }, step) {
      const state = await readState(api, step);
      const record = findRecord(state, fixtures.KEY.noteAlpha);
      assume(record !== null, 'the note carrying the unknown field is not in the snapshot', { tried: [fixtures.KEY.noteAlpha.id] });
      const actual = record.body[fixtures.UNKNOWN_FIELD];
      assert(stable(actual) === stable(fixtures.UNKNOWN_VALUE),
        `the unknown field ${fixtures.UNKNOWN_FIELD} was dropped or altered`,
        { expected: fixtures.UNKNOWN_VALUE, actual, where: 'records[].body' });
    },
  },

  {
    id: 'change-fails-closed',
    title: 'Malformed or unguarded changes are refused with a JSON error',
    expectation: 'non-2xx with {error} for a missing X-Aigentry header, a non-canonical id and an unknown status',
    async run({ api }, step) {
      const attempts = [
        {
          label: 'missing X-Aigentry header',
          send: () => api.postChange({ source: 'current', kind: 'task', id: 'qa-guard-task', base: 0, body: taskBody() }, { omitAigentryHeader: true }),
        },
        {
          label: 'non-canonical id',
          send: () => api.postChange({ source: 'current', kind: 'task', id: 'QA Upper Case', base: 0, body: taskBody() }),
        },
        {
          label: 'status outside the enumeration',
          send: () => api.postChange({ source: 'current', kind: 'task', id: 'qa-badstatus-task', base: 0, body: { ...taskBody(), status: 'blocked' } }),
        },
      ];
      const problems = [];
      for (const attempt of attempts) {
        const response = await attempt.send();
        step.note(`${attempt.label} -> HTTP ${response.status}`);
        if (response.ok) {
          problems.push(`${attempt.label}: accepted with HTTP ${response.status}, expected a refusal`);
          continue;
        }
        const shape = contract.validateErrorResponse(response.body);
        if (shape.length) problems.push(`${attempt.label}: ${shape.join('; ')} (body: ${response.text.slice(0, 120)})`);
      }
      assert(problems.length === 0, 'the write path does not fail closed', { problems });

      const state = await readState(api);
      const leaked = ['qa-guard-task', 'QA Upper Case', 'qa-badstatus-task']
        .filter(id => findRecord(state, { kind: 'task', id }) !== null);
      assert(leaked.length === 0, 'a refused change still left a record behind', { actual: leaked, expected: 'no records from refused changes' });
    },
  },

  {
    id: 'conflict-retained',
    title: 'A stale base becomes a conflict instead of overwriting the record',
    expectation: 'POST /api/change with an old base answers conflict:true, both versions stay readable',
    async run({ api }, step) {
      const key = fixtures.KEY.conflict;
      const before = await readState(api, step);
      const base = revisionOf(before, key);
      assume(base > 0, 'the conflict fixture is not in the snapshot', { tried: [key.id] });

      const firstBody = { ...taskBody(), title: 'QA 충돌 · 이 기기 버전', status: 'review' };
      const first = await api.postChange({ ...key, base, body: firstBody });
      assert(first.ok && first.body && first.body.conflict === false,
        'the in-order change was not applied', { expected: 'HTTP 2xx with conflict:false', actual: `HTTP ${first.status} ${first.text.slice(0, 160)}` });

      const staleBody = { ...taskBody(), title: 'QA 충돌 · 다른 기기 버전', status: 'done' };
      const stale = await api.postChange({ ...key, base, body: staleBody });
      step.note(`stale base ${base} -> HTTP ${stale.status}`);
      assert(stale.ok, 'a stale base was rejected outright instead of recorded as a conflict', {
        expected: '2xx with conflict:true, so neither version is lost',
        actual: `HTTP ${stale.status} ${stale.text.slice(0, 160)}`,
      });
      assert(stale.body && stale.body.conflict === true, 'a stale base did not report a conflict', {
        expected: '{receipt, conflict:true}',
        actual: stale.body,
      });

      const after = await readState(api, step);
      const record = findRecord(after, key);
      assert(record !== null && stable(pick(record.body, Object.keys(firstBody))) === stable(firstBody),
        'the committed version was overwritten by the stale change', {
          expected: firstBody,
          actual: record && record.body,
        });
      const conflict = findConflict(after, key);
      assert(conflict !== null, 'the conflict is not listed in conflicts[]', {
        expected: `a conflicts[] entry for ${key.id}`,
        actual: after.conflicts,
      });
      const shape = contract.validateConflict(conflict, 'conflicts[matched]');
      assert(shape.length === 0, 'the conflict entry violates the contract', { problems: shape });
      assert(stable(pick(conflict.body, Object.keys(staleBody))) === stable(staleBody),
        'the rejected version was not retained in the conflict entry', { expected: staleBody, actual: conflict.body });
      step.evidence('conflictSlot', conflict.slot);
      step.evidence('conflictChangeId', conflict.changeId);
    },
  },

  {
    id: 'conflict-resolve-audit',
    title: 'POST /api/resolve settles the conflict and keeps the audit',
    expectation: 'the record advances, the history grows, and the rejected version is still accounted for',
    async run({ api }, step) {
      const key = fixtures.KEY.conflict;
      const before = await readState(api, step);
      const conflict = findConflict(before, key);
      assume(conflict !== null, 'there is no conflict to resolve (the conflict check did not reach this point)', {});
      const slotsBefore = before.slots;
      const base = revisionOf(before, key);

      const chosen = { ...taskBody(), title: 'QA 충돌 정리됨 · 선택된 버전', status: 'done' };
      const response = await api.postResolve({ ...key, slot: conflict.slot, base, body: chosen });
      step.note(`POST /api/resolve slot ${conflict.slot} -> HTTP ${response.status}`);
      assert(response.ok, 'resolving the conflict was refused', {
        expected: '2xx with {receipt, conflict:false}',
        actual: `HTTP ${response.status} ${response.text.slice(0, 200)}`,
        where: response.url,
      });
      const shape = contract.validateChangeResponse(response.body);
      assert(shape.length === 0, 'the resolve response violates the contract', { problems: shape });

      const after = await readState(api, step);
      const record = findRecord(after, key);
      assert(record !== null && record.body.title === chosen.title && record.body.status === chosen.status,
        'the resolved version is not the current record', { expected: chosen, actual: record && record.body });
      assert(record.revision > base, 'the record revision did not advance past the conflict', {
        expected: `> ${base}`,
        actual: record.revision,
      });
      assert(after.slots >= slotsBefore, 'the store lost history while resolving the conflict', {
        expected: `slots >= ${slotsBefore} (history is append-only)`,
        actual: after.slots,
      });
      const stillListed = findConflict(after, key) !== null;
      step.evidence('conflictStillListed', stillListed);
      step.evidence('slots', { before: slotsBefore, after: after.slots });
      step.note(stillListed
        ? 'audit surface: the conflict entry is still listed in conflicts[]'
        : 'audit surface: conflicts[] was cleared; the append-only slot count retains the record');
    },
  },

  {
    id: 'persistence-across-restart',
    title: 'State survives a backend restart against the same data root',
    expectation: 'after a stop and start, records and conflicts are byte-identical',
    async run({ api, backend }, step) {
      assume(typeof backend.restart === 'function', 'this run cannot restart the backend', {});
      const before = await readState(api, step);
      const outcome = await backend.restart();
      assume(outcome.ok, `the backend did not come back up: ${outcome.message}`, { tried: ['SIGTERM then start with the same --data and --port'] });
      step.note('backend restarted on the same data root and port');
      const after = await readState(api, step);
      assert(stable(after.records) === stable(before.records), 'records changed across a restart', {
        expected: `${before.records.length} record(s), unchanged`,
        actual: `${after.records.length} record(s)`,
      });
      assert(stable(after.conflicts) === stable(before.conflicts), 'conflicts changed across a restart', {
        expected: `${before.conflicts.length} conflict(s), unchanged`,
        actual: `${after.conflicts.length} conflict(s)`,
      });
      assert(after.storeId === before.storeId, 'storeId changed across a restart', { expected: before.storeId, actual: after.storeId });
    },
  },

  {
    id: 'session-state-contract',
    title: 'GET /api/session-state matches the shared contract',
    expectation: 'sessions[], hosts[] and capabilities.sessions with the documented field shapes',
    async run({ api }, step) {
      const response = await api.getSessionState();
      assert(response.ok, `GET /api/session-state answered HTTP ${response.status}`, {
        expected: '2xx',
        actual: `HTTP ${response.status}: ${response.text.slice(0, 200)}`,
        where: response.url,
      });
      const problems = contract.validateSessionState(response.body);
      assert(problems.length === 0, 'GET /api/session-state violates the shared contract', { problems, where: response.url });
      step.evidence('capabilities', response.body.capabilities);
      step.evidence('hosts', response.body.hosts.length);
      step.evidence('sessions', response.body.sessions.length);
    },
  },

  {
    id: 'session-requires-verified-host',
    title: 'POST /api/session refuses with 503 when no verified host is present',
    expectation: 'no simulated session, no credential, 503 with {error}',
    async run({ api }, step) {
      const sessionState = await api.getSessionState();
      assume(sessionState.ok && sessionState.body, 'session state is unavailable, so host capability cannot be read', {});
      const capable = Boolean(sessionState.body.capabilities && sessionState.body.capabilities.sessions);
      assume(!capable, 'a verified host is reported as available; this harness does not drive real sessions or carry credentials', {
        actual: sessionState.body.capabilities,
      });

      const response = await api.postSession({ action: 'create', taskId: fixtures.KEY.bench.id, role: 'tester', cli: 'none', host: 'qa-absent-host' });
      step.note(`POST /api/session create -> HTTP ${response.status}`);
      assert(!response.ok, 'a session was accepted although no verified host exists', {
        expected: '503 — the contract forbids simulating a session',
        actual: `HTTP ${response.status} ${response.text.slice(0, 200)}`,
      });
      assert(response.status === 503, 'the refusal did not use 503', {
        expected: '503 Service Unavailable',
        actual: `HTTP ${response.status}`,
      });
      const problems = contract.validateErrorResponse(response.body);
      assert(problems.length === 0, 'the refusal is not a JSON {error}', { problems, actual: response.text.slice(0, 200) });
    },
  },

  {
    id: 'no-ghost-records',
    title: 'The snapshot invents no records of its own',
    expectation: 'every id in records[] was seeded by this run, and reading twice returns the same set',
    async run({ api, options }, step) {
      const first = await readState(api, step);
      const second = await readState(api);
      const idsOf = state => state.records.map(record => `${record.source}/${record.kind}/${record.id}`).sort();
      assert(stable(idsOf(first)) === stable(idsOf(second)), 'two consecutive reads returned different record sets', {
        expected: idsOf(first),
        actual: idsOf(second),
      });
      const seeded = new Set(fixtures.seeds().map(seed => `${seed.source}/${seed.kind}/${seed.id}`));
      const unexpected = idsOf(first).filter(key => !seeded.has(key));
      assert(unexpected.length === 0, 'records that this run never wrote appeared in the snapshot', {
        expected: 'only the synthetic records seeded by this run (the data root is fresh and private)',
        actual: unexpected,
        where: options.dataDir,
      });
      assert(findRecord(first, { kind: 'task', id: fixtures.GHOST_ID }) === null,
        'a never-seeded id is present in the snapshot', { actual: fixtures.GHOST_ID });
    },
  },
];

function taskBody() {
  return { title: 'QA 합성 작업', project: fixtures.PROJECT, status: 'todo', priority: 'mid', note: '합성' };
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) out[key] = source ? source[key] : undefined;
  return out;
}

module.exports = { CHECKS, readState, stable };
