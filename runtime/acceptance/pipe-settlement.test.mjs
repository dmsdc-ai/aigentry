// B06 — bounded stdio settlement after a direct child has been reaped.
//
// The reported failure: a store acceptance test sat for the harness's 120000ms
// cap even though it had configured a 2s `timeoutMs`, whenever the synthetic
// shell engine left an extra process holding the inherited stdout.
//
// Mechanism under test: `waitForExit` resolves on `'close'` alone. `'close'`
// is emitted only once *every* stdio pipe has reached EOF, and a pipe that a
// grandchild inherited stays open after the direct child is gone. So the call
// waits on a pipe nobody will close: the deadline fires, TERM and KILL go to a
// child that is already dead, and `await exit` never settles. The configured
// budget cannot bound it, because the budget's only lever is signalling a
// process that no longer exists.
//
// The contract this pins: the direct child is always reaped, and once its
// death is confirmed the call does not wait indefinitely for pipes held by
// anyone else. Normal completion is untouched — a child whose own stdio closes
// still resolves on `'close'`, with stdout fully drained.
//
// node --test, node built-ins only. No network, no services, no sessions. The
// only real processes are local synthetic executables and the grandchildren some
// of them start. Nothing is signalled except this test's own direct child. A
// grandchild ends by itself, possibly after the run; nothing waits for that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { runRuntime } from '../adapter/runtime.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Only the folders this file made, by the exact paths mkdtemp returned. This runs
// when the file ends, also after a failure. It waits for no descendant: one that
// is still alive does not need its folder any more.
const ownDirs = [];
process.on('exit', () => {
  for (const dir of ownDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Write a controlled dummy child into an isolated TMPDIR and describe it. */
async function makeArtifact(body, { mode = 0o755, name = 'rt' } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b06-pipes-'));
  ownDirs.push(dir);
  const file = path.join(dir, name);
  await fsp.writeFile(file, `#!${process.execPath}\n${body}`, { mode });
  const bytes = await fsp.readFile(file);
  return {
    dir,
    artifact: { path: file, platform: process.platform, arch: process.arch, sha256: sha256(bytes) }
  };
}

/** The artifact gate runs before any spawn, so even a fake child needs one. */
async function realArtifact() {
  return makeArtifact('process.exit(0);');
}

/** A test fails loudly instead of hanging: every wait here is bounded. */
const GUARD_MS = 15000;

// The timer stays referenced until the wait is over. Every other timer a case
// waits on can be unref'd, and an empty event loop would cancel the case.
const withGuard = (promise, label) => {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`B06 guard: ${label} did not settle within ${GUARD_MS}ms`)),
      GUARD_MS
    );
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
};

/**
 * A fake direct child that really exits but whose stdout never reaches EOF —
 * exactly what an inherited pipe looks like from the parent's side.
 *
 * `'exit'` is emitted (the direct child was reaped) and `'close'` is withheld
 * for `closeAfterMs`; `Infinity` models a pipe nobody ever closes. Signals are
 * only counted, never delivered: this object is not a process.
 */
function fakeChild({ code = 0, stdoutData = '', closeAfterMs = Infinity } = {}) {
  const child = new EventEmitter();
  child.signals = [];
  child.kill = (sig) => { child.signals.push(sig); return true; };

  child.stdin = new EventEmitter();
  child.stdin.end = (_data, cb) => { cb?.(); return child.stdin; };

  // Real readables that deliver their bytes and then simply stay open.
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  if (stdoutData) child.stdout.push(Buffer.from(stdoutData));

  // Timers are armed by `arm()`, which the spawn seam calls, NOT by construction.
  // A real ChildProcess cannot emit 'exit' before `runRuntime` attaches its
  // listeners — they go on in the same tick as the spawn — but a fake whose
  // timer started earlier can, and a lost 'exit' makes the test, not the code,
  // behave differently. Arming at spawn time makes every case deterministic.
  child.arm = () => {
    setTimeout(() => {
      child.emit('exit', code, null);          // direct child confirmed dead
      if (closeAfterMs !== Infinity) {
        setTimeout(() => child.emit('close', code, null), closeAfterMs).unref?.();
      }
    }, 5).unref?.();
  };

  return child;
}

/** The spawn seam: arm the fake exactly when the runtime takes it. */
const spawnFake = (child) => () => {
  child.arm?.();
  return child;
};

// ------------------------------------------------------------------ B06-N
// Normal completion is the control case: when the child's own stdio closes,
// nothing about this task may change.

test('B06-N: a child that closes its own stdio resolves on close, stdout drained', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 0, stdoutData: '{"ok":true}\n', closeAfterMs: 10 });
  const result = await withGuard(
    runRuntime({
      artifact, cwd: dir, input: 'x', spawn: spawnFake(child), limits: { timeoutMs: 2000 }
    }),
    'normal completion'
  );
  assert.equal(result.code, 0);
  assert.equal(result.canceled, false);
  assert.equal(result.stdout.toString(), '{"ok":true}\n', 'stdout fully drained');
  assert.deepEqual(child.signals, [], 'a child that finishes on its own is never signalled');
});

// ------------------------------------------------------------------ B06-X
// The reported failure, reproduced with a fake ChildProcess: the direct child
// really exited, but its stdout never reaches EOF. The configured deadline
// must still bound the call. Before the fix this waits forever — `'close'` is
// the only resolver, and nothing will ever emit it.

test('B06-X: a lingering pipe does not defeat the budget', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 0, stdoutData: 'partial\n', closeAfterMs: Infinity });
  const started = Date.now();

  // The direct child exited 0, so 0 is what must be reported — promptly. An
  // error here would be wrong: nothing failed, and a pipe held by a process we
  // do not own is not this call's outcome.
  const result = await withGuard(
    runRuntime({
      artifact, cwd: dir, input: 'x', spawn: spawnFake(child), limits: { timeoutMs: 300 }
    }),
    'lingering pipe after exit'
  );

  const elapsed = Date.now() - started;
  assert.equal(result.code, 0, 'the reaped exit status is reported');
  assert.equal(result.stdout.toString(), 'partial\n', 'bytes already delivered are kept');
  assert.ok(elapsed < 2000, `settled on the bounded grace, not a harness cap (${elapsed}ms)`);
  assert.deepEqual(child.signals, [], 'nothing is signalled after the child is reaped');
});

// ------------------------------------------------------------------ B06-B
// An abort that lands *after* the direct child is already dead. There is
// nothing left to reap, so the call must settle rather than wait on the pipe.
// No stale signal may be sent to a process that is already gone.

test('B06-B: abort after the direct child exited settles without stale signals', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 0, stdoutData: 'hi\n', closeAfterMs: Infinity });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 60).unref?.();

  const result = await withGuard(
    runRuntime({
      artifact, cwd: dir, input: 'x', signal: ac.signal, spawn: spawnFake(child),
      limits: { timeoutMs: 0 }
    }),
    'abort after exit'
  );

  assert.equal(result.code, 0, 'the reaped exit status is preserved');
  assert.equal(result.stdout.toString(), 'hi\n', 'bytes already read are kept');
  assert.deepEqual(child.signals, [], 'a child confirmed dead is never signalled');
});

// ------------------------------------------------------------------ B06-R
// The output budget is the third trigger and shares the same lever. It must
// also be bounded when the pipe is held open after the child is reaped.

test('B06-R: the output budget settles when the pipe outlives the child', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 0, stdoutData: 'x'.repeat(64), closeAfterMs: Infinity });

  await assert.rejects(
    () => withGuard(
      runRuntime({
        artifact, cwd: dir, input: 'x', spawn: spawnFake(child),
        limits: { maxOutputBytes: 8, timeoutMs: 0 }
      }),
      'output budget with a lingering pipe'
    ),
    (e) => {
      assert.equal(e.code, 'output_limit_exceeded', `got ${e.code ?? e.message}`);
      return true;
    }
  );
});

// ------------------------------------------------------------ B06-X (real)
// The same failure with real processes, which is how the store acceptance test
// hit it: the direct child spawns a grandchild that inherits stdout and then
// exits immediately. The kernel keeps the pipe open for the grandchild, so the
// parent's `'close'` never arrives.
//
// The grandchild is a local dummy that outlives its parent and exits on its own,
// possibly after this test. Nothing waits for that, and nothing is signalled
// except our own direct child.

test('B06-X real: a grandchild holding stdout detaches, bounded, and says so', async () => {
  // The grandchild ends by itself, possibly after this test. Nothing waits for
  // that, and nothing is signalled but our own direct child.
  const GRANDCHILD_MS = 1500;
  const { dir, artifact } = await makeArtifact(`
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${GRANDCHILD_MS})'], {
      stdio: ['ignore', 'inherit', 'ignore'],
      detached: false
    });
    g.unref();
    process.stdout.write('parent-done\\n');
    process.exit(0);
  `);

  // Warm-up handshake: run the identical artifact once and ignore its result.
  // The first spawn of a freshly written file is cold (node boot, page cache,
  // dyld), which is what made the previous 400ms-budget version of this test
  // flaky. The bound below is therefore about settlement, not about cold start.
  await withGuard(runRuntime({ artifact, cwd: dir, input: '' }), 'warm-up');

  const started = Date.now();
  const res = await withGuard(
    // No deadline: the only thing that may end this call is settlement, so a
    // regression can only show up as a hang (caught by the guard), never as a
    // timeout that merely looks like a bound.
    runRuntime({ artifact, cwd: dir, input: '', limits: { timeoutMs: 0 } }),
    'real grandchild holding stdout'
  );
  const elapsed = Date.now() - started;

  // The primary signal is explicit, not timing: a still-open pipe is reported
  // as a detached settlement and can no longer pass for a complete read.
  assert.equal(res.stdioDetached, true, 'a pipe still open after the reap is reported as detached');
  assert.equal(res.code, 0, 'the direct child exited 0 and that is preserved');
  assert.match(res.stdout.toString(), /parent-done/, 'the raw bytes received are preserved');
  // Finite upper bound: settling only when the pipe holder dies would land past
  // GRANDCHILD_MS. Generous enough not to depend on machine speed.
  assert.ok(elapsed < GRANDCHILD_MS - 300,
    `must settle on its own grace, not when the pipe holder dies (${elapsed}ms)`);
});

// A direct child that merely takes a while and then closes normally must still
// be reaped and reported through the ordinary path — the fix must not turn a
// slow-but-healthy child into a settlement case.
test('B06-N real: a slow child that closes its own stdio still reports normally', async () => {
  const { dir, artifact } = await makeArtifact(`
    setTimeout(() => { process.stdout.write('late\\n'); process.exit(0); }, 120);
  `);
  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: '', limits: { timeoutMs: 5000 } }),
    'slow healthy child'
  );
  assert.equal(res.code, 0);
  assert.equal(res.canceled, false);
  assert.equal(res.stdout.toString(), 'late\n', 'all stdout drained on the normal path');
});

// Stdio can close after the exit while this process is too busy to notice. The
// settlement timer is then due before the pipes are read again, but everything
// has arrived, so the read is complete. A writer that still holds its pipe at
// that point is the detached case above.
//
// Two files fix the order. The writer keeps stdout open until this process has
// seen the exit (`go`), and this process stays blocked until the writer has
// closed its copy (`done`). Both limits only end a broken run.
test('real: stdio that closes while this process is stalled is a complete read', async () => {
  const STALL_MS = 200;
  const MAX_STALLS = 25;
  const writer = `
    const fs = require('node:fs');
    const cell = new Int32Array(new SharedArrayBuffer(4));
    for (let left = 2000; !fs.existsSync('go'); left -= 1) {
      if (left === 0) process.exit(1);
      Atomics.wait(cell, 0, 0, 5);
    }
    fs.writeSync(1, 'tail\\n');
    fs.closeSync(1);
    fs.writeFileSync('done', '');
  `;
  const { dir, artifact } = await makeArtifact(`
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], {
      stdio: ['ignore', 'inherit', 'ignore']
    }).unref();
    require('node:fs').writeSync(1, 'head\\n');
    process.exit(7);
  `);

  let closedInStall = false;
  const stall = () => {
    const cell = new Int32Array(new SharedArrayBuffer(4));
    fs.writeFileSync(path.join(dir, 'go'), '');
    for (let i = 0; i < MAX_STALLS && !closedInStall; i += 1) {
      Atomics.wait(cell, 0, 0, STALL_MS);   // blocks this process without spinning
      closedInStall = fs.existsSync(path.join(dir, 'done'));
    }
  };
  const res = await withGuard(
    runRuntime({
      artifact, cwd: dir, input: '',
      spawn: (...args) => {
        const child = spawn(...args);
        // After every exit listener, before the pipes are read again.
        child.once('exit', () => setImmediate(stall));
        return child;
      }
    }),
    'stdio closed during a stall'
  );

  assert.equal(closedInStall, true, 'setup: the writer closed stdout during the stall');
  const { code, signal, canceled, stdioDetached } = res;
  assert.deepEqual(
    { stdout: res.stdout.toString(), code, signal, canceled, stdioDetached },
    { stdout: 'head\ntail\n', code: 7, signal: null, canceled: false, stdioDetached: false },
    'all bytes and the exit status, reported as a complete read'
  );
});

// ─────────────────────────────────────────────────── B06.md B2
// A deadline that fires AFTER the confirmed reap must not become the outcome.
// Deterministic: the fake child's exit and close are scheduled explicitly, and
// `timeoutMs` is chosen to land strictly between them.

test('B06.md B2: a deadline landing after the reap does not discard a completed run', async () => {
  const { dir, artifact } = await realArtifact();
  // Exits at 5ms with a valid terminal; 'close' is withheld past the deadline.
  const child = fakeChild({
    code: 0,
    stdoutData: '{"version":1,"id":"a","result":42}\n',
    closeAfterMs: Infinity
  });

  // 60ms: comfortably after the 5ms exit, comfortably before exit+150ms.
  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: 'x', spawn: spawnFake(child), limits: { timeoutMs: 60 } }),
    'post-exit deadline'
  );

  assert.equal(res.code, 0, 'a run that finished inside its budget reports its exit status');
  assert.equal(res.stdout.toString(), '{"version":1,"id":"a","result":42}\n', 'the terminal is kept');
  assert.equal(res.canceled, false);
  assert.deepEqual(child.signals, [], 'a reaped child is not signalled by a late deadline');
});

test('B06.md B2: a synthetic delayed close still reports the real exit, not timeout', async () => {
  const { dir, artifact } = await realArtifact();
  // Exit at 5ms, close at 5+80ms: the deadline at 40ms falls between the two,
  // and settlement therefore completes via 'close', not via detach.
  const child = fakeChild({ code: 0, stdoutData: 'late-but-complete\n', closeAfterMs: 80 });

  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: 'x', spawn: spawnFake(child), limits: { timeoutMs: 40 } }),
    'delayed close with a post-exit deadline'
  );

  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString(), 'late-but-complete\n');
  assert.equal(res.stdioDetached, false, 'EOF was reached, so this is a complete read');
});

test('B06.md B2: a deadline BEFORE any exit is still a timeout', async () => {
  const { dir, artifact } = await realArtifact();
  // A child that outlives its budget and only dies when actually killed — the
  // control for B2: disarming on 'exit' must not disarm the budget itself.
  const child = new EventEmitter();
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    if (sig === 'SIGKILL') {              // the terminator wins; the OS reaps it
      setTimeout(() => { child.emit('exit', null, 'SIGKILL'); child.emit('close', null, 'SIGKILL'); }, 1)
        .unref?.();
    }
    return true;
  };
  child.stdin = new EventEmitter();
  child.stdin.end = (_d, cb) => { cb?.(); return child.stdin; };
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });

  await assert.rejects(
    () => withGuard(
      runRuntime({ artifact, cwd: dir, input: 'x', spawn: spawnFake(child), limits: { timeoutMs: 60 } }),
      'live child past its budget'
    ),
    (e) => {
      assert.equal(e.code, 'timeout', `a child that never finished must time out, got ${e.code}`);
      return true;
    }
  );
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'],
    'TERM then one KILL: the existing escalation is unchanged');
});

// ─────────────────────────────────────────────────── B06.md B1
// A detached settlement must be distinguishable from a clean EOF, so that a
// short read can never be reported as a definite result.

test('B06.md B1: a clean EOF is reported as a complete read', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 0, stdoutData: 'whole\n', closeAfterMs: 10 });
  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: 'x', spawn: spawnFake(child) }), 'clean EOF'
  );
  assert.equal(res.stdioDetached, false);
  assert.equal(res.stdout.toString(), 'whole\n');
});

test('B06.md B1: a detached settlement is marked, with raw bytes and exit preserved', async () => {
  const { dir, artifact } = await realArtifact();
  const child = fakeChild({ code: 7, stdoutData: 'head-only\n', closeAfterMs: Infinity });
  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: 'x', spawn: spawnFake(child) }), 'detached settlement'
  );
  assert.equal(res.stdioDetached, true, 'the settlement mode is surfaced');
  assert.equal(res.code, 7, 'the real exit status is preserved, not overwritten');
  assert.equal(res.stdout.toString(), 'head-only\n', 'the raw bytes received are preserved');
});

test('B06.md B1 real: a payload larger than the pipe buffer can be short — and is marked', async () => {
  // The B1 Red case: the child writes far more than a pipe buffer holds and
  // exits at once, while a grandchild keeps stdout open. Whatever arrives, the
  // call must not present it as a definite complete result.
  const PAYLOAD = 4 * 1024 * 1024;        // comfortably past any pipe buffer
  const { dir, artifact } = await makeArtifact(`
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
      stdio: ['ignore', 'inherit', 'ignore'], detached: false
    });
    g.unref();
    process.stdout.write('x'.repeat(${PAYLOAD}));
    process.exit(0);
  `);

  const res = await withGuard(
    runRuntime({ artifact, cwd: dir, input: '', limits: { timeoutMs: 0 } }),
    'oversized payload with a held pipe'
  );

  // Either everything arrived, or we are told the read was cut short. What must
  // never happen is a short read presented as complete.
  if (res.stdout.length < PAYLOAD) {
    assert.equal(res.stdioDetached, true,
      `a short read (${res.stdout.length}/${PAYLOAD} bytes) must be marked detached`);
  }
  assert.equal(res.code, 0, 'the exit status is reported as observed');
});
