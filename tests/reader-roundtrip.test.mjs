import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { basename, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import registry from '../lib/registry.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const operator = join(project, 'modules/installer/local-release.mjs');
const prior = process.env.AIGENTRY_TEST_READY49;
const fallback = process.env.AIGENTRY_TEST_FALLBACK;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function clean(path) {
  if (!fs.lstatSync(path).isDirectory()) return fs.unlinkSync(path);
  fs.chmodSync(path, 0o700);
  for (const name of fs.readdirSync(path)) clean(join(path, name));
  fs.rmdirSync(path);
}

// What an archived 49-file release holds, and what the current one holds.
const archivedRoots = ['package.json', 'ecosystem.json', 'bin', 'shared', 'modules', 'apps'];
const currentRoots = [...archivedRoots, 'lib', 'runtime/adapter'];

function copySource(from, to, roots) {
  assert.ok(isAbsolute(from), 'Need absolute AIGENTRY_TEST_READY49 and AIGENTRY_TEST_FALLBACK');
  assert.ok(fs.lstatSync(from).isDirectory());
  fs.mkdirSync(to, { mode: 0o700 });
  for (const name of roots) {
    fs.cpSync(join(from, name), join(to, name), {
      recursive: true,
      filter(path) {
        if (basename(path).startsWith('.') || basename(path) === 'node_modules') return false;
        const stat = fs.lstatSync(path);
        return stat.isDirectory() || (stat.isFile() && /\.(?:[cm]?js|json|svg|webmanifest|html|css)$/.test(path));
      },
    });
  }
}

// Serialized into an isolated Node process. Only import the verified installed release.
async function reader({ release, data, compact, action, expected }) {
  const { default: assert } = await import('node:assert/strict');
  const fs = await import('node:fs');
  const { join } = await import('node:path');
  const { openStore } = await import(release + 'modules/tasks/store.mjs');
  const { openDataStore } = await import(release + 'apps/server/store-api.mjs');
  const existing = dir => openStore(dir, { openMode: 'existing' });
  const dir = join(data, 'store');
  const marker = 'a'.repeat(64);
  const changes = [0, 0, 1, 2, 0, 1, 2].map((base, i) => ({
    changeId: 'roundtrip-' + i, source: 'current', kind: 'note',
    id: i < 4 ? 'original' : 'editor', base,
    body: { title: 'revision ' + i, text: 'x'.repeat(512) },
  }));
  const receipts = expected?.receipts.slice() ?? [];
  const { store, storeId } = openDataStore(data, { existing: action !== 'seed' });
  assert.equal(store.dir, dir);
  const state = () => ({ storeId, snapshot: store.snapshot(), intents: store.editorIntents?.() ?? [], receipts });
  function append(i) {
    const receipt = i === 4 ? store.applyEditor(changes[i], () => marker) : store.apply(changes[i]);
    assert.equal(receipt.slot, i + 1);
    assert.equal(receipt.status, i === 1 ? 'conflict' : 'applied');
    assert.equal(receipt.duplicate, false);
    assert.equal(receipt.durable, true);
    receipts.push(receipt);
  }
  function replay(target) {
    receipts.forEach((receipt, i) => {
      assert.deepEqual(target.apply(changes[i]), { ...receipt, duplicate: true });
      assert.throws(() => target.apply({ ...changes[i], body: { title: 'different' } }),
        /does not match the committed change/);
    });
  }
  async function roundTrip(name) {
    const { backup, restore } = await import(release + 'modules/recovery/backup.mjs');
    const archive = join(data, name);
    const dest = archive + '-restored';
    const before = store.snapshot();
    // A copy is taken inside an offline window, against the counts its holder recorded. Older releases ignore this.
    const held = { window: 'round trip ' + name, sourceState: { slots: before.slots, bytes: before.bytes } };
    const saved = backup(store, archive, held);
    assert.equal(saved.slots, receipts.length);
    assert.equal(saved.bytes, before.bytes);
    assert.match(saved.digest, /^[a-f0-9]{64}$/);
    assert.equal(fs.existsSync(dest), false);
    const restored = restore(archive, dest, held);
    assert.equal(restored.digest, saved.digest);
    assert.ok(saved.verified && restored.verified);
    const copy = existing(dest);
    assert.deepEqual(copy.snapshot(), before);
    replay(copy);
    assert.deepEqual(copy.snapshot(), before);
    assert.deepEqual(store.snapshot(), before);
  }

  if (action === 'seed') {
    append(0);
    append(1);
    append(2);
    if (compact) {
      // P's backup only understands dense prefixes. Preserve it before reclamation.
      await roundTrip('prior');
      assert.equal(store.compact().checkpoint, 2);
    }
    append(3);
    if (!compact) await roundTrip('prior');
    else {
      const { backup } = await import(release + 'modules/recovery/backup.mjs');
      const refused = join(data, 'unsupported');
      assert.throws(() => backup(store, refused), /missing or non-dense/);
      assert.equal(fs.existsSync(refused), false);
    }
    assert.deepEqual(existing(dir).snapshot(), store.snapshot());
  } else {
    assert.deepEqual(state(), expected);
    replay(store);
    assert.deepEqual(state(), expected);
    if (action === 'archive') await roundTrip('fallback');
    if (action === 'edit') {
      append(4);
      append(5);
      if (compact) assert.equal(store.compact().checkpoint, 5);
    }
    if (action === 'append') append(6);
    if (action === 'guards') {
      const missing = join(data, 'missing');
      assert.throws(() => existing(missing).snapshot(), /0700/);
      assert.equal(fs.existsSync(missing), false);
      const empty = join(data, 'empty');
      fs.mkdirSync(empty, { mode: 0o700 });
      assert.equal(existing(empty).snapshot().slots, 0);
      assert.notDeepEqual(existing(empty).snapshot(), expected.snapshot);
      const clone = join(data, 'clone');
      fs.mkdirSync(clone, { mode: 0o700 });
      fs.cpSync(dir, join(clone, 'store'), { recursive: true });
      const other = openDataStore(clone, { existing: true });
      assert.deepEqual(other.store.snapshot(), expected.snapshot);
      assert.notEqual(other.storeId, storeId);
      for (const slot of compact ? ['checkpoint-5', 'change-6'] : ['change-6']) {
        const file = join(other.store.dir, slot, 'entry');
        const bytes = fs.readFileSync(file);
        fs.appendFileSync(file, ' ');
        assert.throws(() => existing(other.store.dir).snapshot(), /digest check/);
        fs.writeFileSync(file, bytes);
      }
      // A replacement at the same path keeps its label. Check populated history too.
      fs.renameSync(other.store.dir, join(clone, 'saved'));
      fs.renameSync(empty, other.store.dir);
      const replaced = openDataStore(clone, { existing: true });
      assert.equal(replaced.storeId, other.storeId);
      assert.equal(replaced.store.snapshot().slots, 0);
      assert.notDeepEqual(replaced.store.snapshot(), expected.snapshot);
    }
  }
  const result = state();
  assert.equal(result.snapshot.slots, receipts.length);
  assert.equal(result.snapshot.conflicts.length, 1);
  assert.equal(result.snapshot.checkpoint, compact ? (receipts.length >= 6 ? 5 : 2) : null);
  assert.deepEqual(result.intents, receipts.length >= 6 ? [{ slot: 5, marker, change: changes[4] }] : []);
  for (const i of receipts.length >= 6 ? [3, receipts.length - 1] : [3]) {
    const record = result.snapshot.records.find(item => item.id === changes[i].id);
    assert.deepEqual(record.body, changes[i].body);
    assert.equal(record.changeId, changes[i].changeId);
  }
  console.log(JSON.stringify(result));
}

// Runs like `reader`, on a folder of its own, with data that the rank of a store does not cover. A store that cannot
// do the work returns the text of its error instead of a snapshot.
async function uncovered({ release, data, action }) {
  const { decisionLink } = await import(release + 'modules/tasks/store.mjs');
  const { openDataStore } = await import(release + 'apps/server/store-api.mjs');
  let result;
  try {
    const { store } = openDataStore(data, { existing: action === 'check' });
    if (action !== 'check') {
      const body = { title: 'plain', ...(action === 'number' ? { count: 2 ** 53 } : {}) };
      store.apply({ changeId: 'plain-0', source: 'current', kind: 'note', id: 'plain', base: 0, body });
    }
    if (action === 'link') {
      store.apply(decisionLink({
        result_ref: 'result-1', revision: 1, target: { project: 'demo', task: 'one' },
        grounds: [{ participant: 'reviewer', grounds_digest: 'b'.repeat(64) }], dissent: [],
      }));
    }
    result = store.snapshot();
  } catch (error) {
    result = error.message;
  }
  console.log(JSON.stringify(result));
}

// Independently verified source → recovery digests.
const recoveryPins = new Map([
  ['c4e6524b2cf8e1b230bbeaeceddc9b73b0f452392ff6b3c214dfbd4d334ca6ce',
    '1f1adc07dbbe4b2aa33cbd95910fa25773f8d36fa67cb3edf36ec33712d0aa40'],
  ['5057c69c71c3de3bd15222753efe096012a159e6d3cdec71a3a9e013130a3a94',
    'acc9ecab7ea5e5ca40f4813f4d6a39eedbfce5e89a39aa54f91e1fd4fccd5f0a'],
  ['672bb9f6584d49dd750a24fe107cfe3a311fd72a8e73eba0b3bddb33de838fe3',
    'a7f186e58baca393f6a26780f365d768a0427b9a206e367b78d6fbf0677fe9c9'],
  ['c67c88264045122682e4af7b001df87b006b9954e901c4250f7ba0c8a0c1ccf1',
    '1e8dd4b1f331578afcaa7c3ea2e6805ea66c1d3599835a619182514340d302e5'],
]);
const operatorPin = 'e762445e149f0042c88e4325409830f60dc8122813e3b769250a6f9eb1d89bc5';

async function checkLauncher(launcher, root, data, expected) {
  // CLI requires a nonzero port. Retry only a lost bind, before any HTTP request.
  for (let attempt = 0; ; attempt++) {
    const socket = createServer();
    socket.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    await once(socket, 'listening');
    const { port } = socket.address();
    await new Promise((resolve, reject) => socket.close(err => err ? reject(err) : resolve()));
    const origin = 'http://127.0.0.1:' + port;
    const child = spawn(launcher, [registry.SERVE_VERB, '--data', data, '--port', String(port)], {
      // Own a separate POSIX process group for timeout cleanup. Keep the handle referenced.
      cwd: root, detached: true, env: { HOME: root, TMPDIR: root, PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '', failure;
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.on('error', error => { failure = error; });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve([code, signal])));
    const alive = () => child.pid && child.exitCode === null && child.signalCode === null;
    const deadline = Date.now() + 15000;
    let checked = false;
    try {
      while (alive() && Date.now() < deadline && !failure) {
        const listening = err.split(/\r?\n/).slice(0, -1).filter(line => line.startsWith('{'))
          .map(line => JSON.parse(line)).find(event => event.event === 'server.listening');
        if (listening && out.split(/\r?\n/).slice(0, -1).includes(origin + '/')) {
          assert.equal(listening.url, origin + '/');
          assert.equal(listening.store, expected.storeId);
          const response = await fetch(origin + '/api/state', {
            headers: { Origin: origin, Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(5000),
          });
          assert.equal(response.status, 200);
          const state = await response.json();
          assert.equal(state.storeId, expected.storeId);
          assert.equal(state.slots, expected.snapshot.slots);
          assert.deepEqual(state.records, expected.snapshot.records.map(({ source, kind, id, revision, body }) =>
            ({ source, kind, id, revision, body })));
          assert.ok(alive());
          checked = true;
          return;
        }
        await sleep(25);
      }
      assert.ifError(failure);
      if (!alive()) await closed;
      if (attempt >= 2 || alive() || out || !err.includes('EADDRINUSE')) {
        assert.fail('Installed launcher failed readiness: ' + err);
      }
    } finally {
      // The foreground CLI forwards TERM and waits for the server. Both inherit the pipes.
      if (alive()) child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (!alive()) return;
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') failure = error; }
      }, 8000);
      const result = await closed;
      clearTimeout(timer);
      assert.ifError(failure);
      if (checked) assert.deepEqual(result, [0, null], err);
    }
  }
}

async function rehearse(t, compact, recovery = false) {
  assert.ok(prior && (recovery || fallback), 'Set both AIGENTRY_TEST_READY49 and AIGENTRY_TEST_FALLBACK');
  assert.ok(process.getuid?.() > 0, 'Requires non-root POSIX');
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'reader-roundtrip-'));
  t.after(() => clean(root));
  fs.chmodSync(root, 0o700);
  const prefix = join(root, 'prefix');
  fs.mkdirSync(prefix, { mode: 0o700 });
  const base = join(prefix, 'share/aigentry');
  const launcher = join(prefix, 'bin/aigentry');
  const data = join(root, 'data');
  const dir = join(data, 'store');
  function run(args, status, input) {
    const result = spawnSync(process.execPath, args, {
      cwd: root, env: { HOME: root, TMPDIR: root, PATH: '' }, encoding: 'utf8', input,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr || result.stdout);
    return result;
  }
  function operate(action, options, status = 0, tool = operator) {
    const flags = Object.entries(options).flatMap(([key, value]) => ['--' + key, value]);
    const result = run([tool, action, ...flags], status);
    if (status && action !== 'plan-update') {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Local release refused/);
      assert.doesNotMatch(result.stderr, /Failed at arguments/);
      return result.stderr;
    }
    return JSON.parse(result.stdout);
  }
  // An archived release is measured and installed by the operator it was shipped with, and then verified by the
  // current one. The current operator reads the approved 49-file release for a plan, but never installs it.
  const shippedOperator = ({ source }) => join(source, 'modules/installer/local-release.mjs');
  function sourceCopy(name, from, pin) {
    const source = join(root, name);
    copySource(from, source, pin ? archivedRoots : currentRoots);
    const { digest, files } = operate('digest', { source }, 0, pin ? shippedOperator({ source }) : operator);
    assert.equal(files, pin ? 49 : 75);
    if (pin) assert.equal(digest, pin);
    return { prefix, source, digest };
  }
  assert.equal(hash(fs.readFileSync(operator)), operatorPin);
  const p = sourceCopy('P', prior, '2c3bfbe256276bc3fbf40a7024676608742619a005a017805aef3ac8822c9fd9');
  assert.deepEqual(operate('digest', { source: p.source }), { files: 49, digest: p.digest });
  const c = sourceCopy('C', project);
  function generateRecovery() {
    const candidatePin = c.digest;
    const recoveryPin = recoveryPins.get(candidatePin);
    assert.ok(recoveryPin, 'Unapproved candidate digest ' + candidatePin);
    const source = join(root, 'R');
    const builder = join(project, 'tools/release/build-recovery.mjs');
    const built = run([builder, '--source', c.source, '--digest', candidatePin, '--out', source], 0);
    assert.deepEqual(JSON.parse(built.stdout), { sourceDigest: candidatePin, digest: recoveryPin });
    assert.deepEqual(operate('digest', { source }), { files: 75, digest: recoveryPin });
    return { prefix, source, digest: recoveryPin };
  }
  const f = recovery ? generateRecovery() :
    sourceCopy('F', fallback, '5359a898fbbfb6ca89883196a64697aab02559da006535a08d874dd2509600d5');
  // The fallback has the same 49 names, but it is not the release that the current operator may read.
  if (!recovery) {
    assert.equal(operate('digest', { source: f.source }, 1).trim(), 'Local release refused. Failed at source inventory.');
  }
  assert.equal(new Set([p.digest, f.digest, c.digest]).size, 3);
  const release = digest => join(base, 'releases', digest);
  function verify({ digest, receipt }) {
    const active = operate('verify', { prefix, digest });
    assert.equal(active.digest, digest);
    assert.equal(active.receipt, receipt);
  }
  // Unless a call says otherwise, an update goes from the fallback or the generated recovery to this release, and the
  // rollback returns from it. Of these two, only the fallback cannot read a decision link.
  const warning = recovery ? undefined : { rollback: ['decision-link'] };
  function publish(action, options, previous = null, tool = operator,
    unchecked = action === 'update' ? warning : undefined) {
    const result = operate(action, options, 0, tool);
    const { digest } = options;
    assert.equal(result.changed, true);
    assert.equal(result.digest, digest);
    assert.equal(result.receipt, hash(JSON.stringify({ digest, previous })));
    assert.deepEqual(result.unchecked, unchecked);
    verify(result);
    return result;
  }
  function read(active, action, expected, work = reader, folder = data) {
    verify(active);
    const url = pathToFileURL(release(active.digest) + '/').href;
    const input = JSON.stringify({ release: url, data: folder, compact, action, expected });
    const code = "import fs from 'node:fs'; await (" + work.toString() + ")(JSON.parse(fs.readFileSync(0)))";
    return JSON.parse(run(['--input-type=module', '-e', code], 0, input).stdout);
  }
  const readUncovered = (active, action, folder) => read(active, action, undefined, uncovered, folder);
  function evidence(store = dir) {
    const { dev, ino } = fs.lstatSync(store, { bigint: true });
    return [dev, ino, fs.readdirSync(store).sort().map(name =>
      [name, hash(fs.readFileSync(join(store, name, 'entry')))])];
  }
  async function inspect(active, expected) {
    verify(active);
    const unchanged = () => [evidence(), ...[dir, ...fs.readdirSync(dir).sort().flatMap(name =>
      [join(dir, name), join(dir, name, 'entry')])].map(path => {
      const { ino, ctimeNs, mtimeNs } = fs.lstatSync(path, { bigint: true });
      return [ino, ctimeNs, mtimeNs];
    })];
    const before = unchanged();
    await checkLauncher(launcher, root, data, expected);
    assert.deepEqual(unchanged(), before);
    assert.deepEqual(read(active, 'check', expected), expected);
    assert.deepEqual(unchanged(), before);
  }
  function reject(action, options, reason = /Local release refused/) {
    const before = [fs.readFileSync(launcher), evidence()];
    assert.match(operate(action, options, 1), reason);
    assert.deepEqual([fs.readFileSync(launcher), evidence()], before);
  }
  // The operator compares ranks and never opens user data. If an allowed way depends on the data, `unchecked` names the
  // kind of data for that way. A refused way is never named, and without a name the field is absent.
  function ways(from, to, expected) {
    const pins = { ...to, 'previous-digest': from.digest };
    assert.deepEqual(operate('plan-update', pins, expected.reversible ? 0 : 1), {
      currentDigest: from.digest, digest: to.digest, ...expected, changed: false,
    });
    return pins;
  }
  function plan(from, reversible) {
    // The generated recovery holds the store of this release, so nothing can get lost on the way back to it.
    const warned = from === f && !recovery ? { unchecked: { rollback: ['decision-link'] } } : {};
    return ways(from, c, { forward: true, rollback: reversible, reversible, ...warned });
  }

  const original = publish('install', p, null, shippedOperator(p));
  const history = read(original, 'seed');
  assert.equal(history.storeId, hash('aigentry.web-api.v1\n' + dir).slice(0, 32));
  const initial = evidence();
  reject('update', plan(p, false), /task store compatibility/);
  verify(original);
  const numbers = join(root, 'numbers');
  const numbered = readUncovered(original, 'number', numbers);
  assert.equal(numbered.records?.[0].body.count, 2 ** 53, 'The 49-file release did not store the number: ' + numbered);
  const numberBytes = evidence(join(numbers, 'store'));

  // Historical forward-only install in a disposable prefix. No owner cutover.
  const old = publish('install', f, original.receipt, recovery ? operator : shippedOperator(f));
  assert.deepEqual(read(old, 'archive', history), history);
  if (recovery) await inspect(old, history);
  reject('rollback', { prefix, digest: f.digest, 'previous-digest': p.digest }, /task store compatibility/);
  verify(old);
  const pins = plan(f, true);
  reject('update', { ...pins, 'previous-digest': p.digest });
  const current = publish('update', pins, old.receipt);
  assert.deepEqual(evidence(), initial);
  const edited = read(current, 'edit', history);
  const saved = evidence();
  assert.deepEqual(saved.slice(0, 2), initial.slice(0, 2));
  if (recovery) await inspect(current, edited);
  const rollback = { prefix, digest: c.digest, 'previous-digest': f.digest };
  reject('rollback', { ...rollback, digest: p.digest });
  reject('rollback', { ...rollback, 'previous-digest': p.digest });
  const lock = join(prefix, '.aigentry-release.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  reject('rollback', rollback, /prefix and lock/);
  fs.rmdirSync(lock);
  for (const path of [join(base, 'receipts', old.receipt),
    join(release(f.digest), 'apps/web/index.html'), join(release(c.digest), 'apps/web/index.html')]) {
    const bytes = fs.readFileSync(path);
    fs.chmodSync(path, 0o600);
    fs.appendFileSync(path, '\n');
    fs.chmodSync(path, 0o400);
    reject('rollback', rollback);
    fs.chmodSync(path, 0o600);
    fs.writeFileSync(path, bytes);
    fs.chmodSync(path, 0o400);
    verify(current);
  }
  const restored = operate('rollback', rollback);
  assert.equal(restored.changed, true);
  assert.equal(restored.receipt, old.receipt);
  assert.deepEqual(restored.unchecked, warning);
  assert.deepEqual(read(old, 'guards', edited), edited);
  assert.deepEqual(evidence(), saved);
  if (recovery) await inspect(old, edited);
  const newer = read(old, 'append', edited);
  assert.equal(newer.snapshot.slots, 7);
  const final = evidence();
  assert.deepEqual(final.slice(0, 2), initial.slice(0, 2));
  const updated = publish('update', plan(f, true), old.receipt);
  assert.equal(updated.receipt, current.receipt);
  assert.deepEqual(read(updated, 'check', newer), newer);
  if (recovery) await inspect(updated, newer);
  assert.deepEqual(evidence(), final);

  await t.test('a plan from this release names a decision link only for an allowed way', () => {
    // The 49-file release cannot read a decision link either, but the way to it is refused.
    ways(c, p, { forward: false, rollback: true, reversible: false });
    const allowed = { forward: true, rollback: true, reversible: true };
    if (recovery) return ways(c, f, allowed);
    // The current operator does not read the fallback as a source, so a complete copy gets the store of the fallback.
    const source = join(root, 'S');
    const store = 'modules/tasks/store.mjs';
    copySource(c.source, source, currentRoots);
    fs.writeFileSync(join(source, store), fs.readFileSync(join(f.source, store)));
    const { digest, files } = operate('digest', { source });
    assert.equal(files, 75);
    const unchecked = { forward: ['decision-link'] };
    const reverse = ways(c, { prefix, source, digest }, { ...allowed, unchecked });
    // The completed update names the same way. The rollback from it leads to a store that reads everything.
    publish('update', reverse, updated.receipt, operator, unchecked);
    const returned = operate('rollback', { prefix, digest, 'previous-digest': c.digest });
    assert.equal(returned.receipt, updated.receipt);
    assert.equal(Object.hasOwn(returned, 'unchecked'), false);
    verify(updated);
    assert.deepEqual(evidence(), final);
  });

  await t.test('this release reads a large integer of the 49-file release, so no plan has to name it', () => {
    assert.deepEqual(readUncovered(updated, 'check', numbers), numbered);
    assert.deepEqual(evidence(join(numbers, 'store')), numberBytes);
  });

  await t.test(recovery ? 'the generated recovery reads a decision link after an allowed rollback' :
    'the fallback refuses a folder with a decision link after an allowed rollback', () => {
    const links = join(root, 'links');
    const linked = readUncovered(updated, 'link', links);
    assert.deepEqual(linked.records?.map(record => record.kind).sort(), ['decision-link', 'note'], String(linked));
    const linkBytes = evidence(join(links, 'store'));
    const returned = operate('rollback', rollback);
    assert.equal(returned.receipt, old.receipt);
    assert.deepEqual(returned.unchecked, warning);
    const seen = readUncovered(old, 'check', links);
    if (recovery) assert.deepEqual(seen, linked);
    else assert.match(seen, /has an unknown namespace$/);
    assert.deepEqual(evidence(join(links, 'store')), linkBytes);
    // Ordinary data is not affected by the same rollback.
    assert.deepEqual(read(old, 'check', newer), newer);
    const again = publish('update', plan(f, true), old.receipt);
    assert.deepEqual(readUncovered(again, 'check', links), linked);
    assert.deepEqual(evidence(join(links, 'store')), linkBytes);
    assert.deepEqual(read(again, 'check', newer), newer);
    assert.deepEqual(evidence(), final);
  });
}

for (const compact of [false, true]) {
  const kind = compact ? 'checkpoint and tail' : 'dense';
  const skip = (prior === undefined || fallback === undefined) && 'requires both archived releases';
  test('installed reader round trip with ' + kind, { skip }, t => rehearse(t, compact));
  test('installed generated recovery round trip with ' + kind, {
    skip: prior === undefined && 'requires archived prior release',
  }, t => rehearse(t, compact, true));
}
