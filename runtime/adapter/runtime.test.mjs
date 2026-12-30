// Tests for adapter/runtime.mjs — B01/I02 opt-in private JS wrapper for a local
// Rust JSON-lines runtime. node --test, node built-ins only, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// The two B01-CH tests below freeze the REAL hub tree, never a surrogate, so
// its absolute location must be named explicitly by the caller.
const HUB = process.env.AIGENTRY_HUB_FIXTURE;
assert.ok(
  typeof HUB === 'string' && path.isAbsolute(HUB),
  'set AIGENTRY_HUB_FIXTURE to the absolute path of the real hub package tree'
);

// ---------------------------------------------------------------- B01-CH
// Freeze the real HUB manifest entry point and declared engine. The wrapper is
// opt-in and must not move these; any drift here invalidates the whole task.

test('B01-CH: HUB manifest bin entry and engines are frozen', async () => {
  const pkg = JSON.parse(await fsp.readFile(path.join(HUB, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@dmsdc-ai/aigentry');
  assert.equal(pkg.version, '0.2.0');
  assert.deepEqual(pkg.bin, { aigentry: 'bin/aigentry.js' });
  assert.deepEqual(pkg.engines, { node: '>=20.11.0' });
  assert.deepEqual(pkg.files, ['bin/', 'lib/']);
});

test('B01-CH: the frozen registry exposes no runtime/rust component', async () => {
  const src = await fsp.readFile(path.join(HUB, 'lib/registry.js'), 'utf8');
  const names = [...src.matchAll(/^\s{4}name: '([a-z]+)'/gm)].map((m) => m[1]);
  assert.deepEqual(names, [
    'aterm', 'telepty', 'devkit', 'brain', 'deliberation', 'orchestrator', 'logger'
  ]);
  // The wrapper adds no public CLI surface: no new component, no new verb.
  assert.equal(names.includes('runtime'), false);
  assert.equal(/DEFAULT_SERVICE = 'telepty'/.test(src), true);
});

// ------------------------------------------------------------- test helpers
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Write a controlled dummy child into an isolated TMPDIR and describe it. */
async function makeArtifact(body, { mode = 0o755, name = 'rt' } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rtadapter-'));
  const file = path.join(dir, name);
  const src = `#!${process.execPath}\n${body}`;
  await fsp.writeFile(file, src, { mode });
  const bytes = await fsp.readFile(file);
  return {
    dir,
    artifact: {
      path: file,
      platform: process.platform,
      arch: process.arch,
      sha256: sha256(bytes)
    }
  };
}

/** A dummy child that echoes argv/cwd/stdin back as JSON lines. */
const ECHO_CHILD = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    stdin: Buffer.concat(chunks).toString('utf8'),
    hasToken: Object.prototype.hasOwnProperty.call(process.env, 'AIGENTRY_TOKEN')
  }) + '\\n');
});
`;

const { runRuntime, validateArtifact, encodeFrame, RuntimeError } =
  await import('./runtime.mjs');

// ------------------------------------------------- validation before spawn
test('B01-X: an artifact built for another CPU is rejected before spawn', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  const foreign = { ...artifact, arch: artifact.arch === 'arm64' ? 'x64' : 'arm64' };
  await assert.rejects(() => validateArtifact(foreign), (e) => {
    assert.ok(e instanceof RuntimeError);
    assert.equal(e.code, 'arch_mismatch');
    return true;
  });
});

test('B01-X: a foreign platform is rejected before spawn', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(
    () => validateArtifact({ ...artifact, platform: 'plan9' }),
    (e) => e.code === 'platform_mismatch'
  );
});

test('I02-X: a digest that does not match the file blocks execution', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(
    () => validateArtifact({ ...artifact, sha256: '00'.repeat(32) }),
    (e) => e.code === 'digest_mismatch'
  );
});

test('validation requires an absolute path and refuses a bare name (no PATH lookup)', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(
    () => validateArtifact({ ...artifact, path: 'rt' }),
    (e) => e.code === 'path_not_absolute'
  );
});

test('validation refuses a directory and a non-executable file', async () => {
  const { dir, artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(() => validateArtifact({ ...artifact, path: dir }),
    (e) => e.code === 'not_regular_file');
  const plain = await makeArtifact(ECHO_CHILD, { mode: 0o644 });
  await assert.rejects(() => validateArtifact(plain.artifact),
    (e) => e.code === 'not_executable');
});

test('validation returns the verified absolute path on success', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  assert.equal(await validateArtifact(artifact), artifact.path);
});

// ------------------------------------------------------- running the child
test('B01-N: one argv entry containing spaces arrives as one argument, exit passes through', async () => {
  const { artifact } = await makeArtifact(`${ECHO_CHILD}\nprocess.exitCode = 3;`);
  const res = await runRuntime({
    artifact,
    argv: ['--name', 'two words here', 'tail'],
    cwd: os.tmpdir(),
    input: ''
  });
  assert.equal(res.code, 3);
  assert.equal(res.signal, null);
  const seen = JSON.parse(res.stdout.toString('utf8'));
  assert.deepEqual(seen.argv, ['--name', 'two words here', 'tail']);
});

test('stdout and stderr come back as raw bytes, undecoded', async () => {
  const { artifact } = await makeArtifact(`
    process.stdout.write(Buffer.from([0xed, 0x95, 0x9c]));
    process.stderr.write(Buffer.from([0xff, 0xfe]));
  `);
  const res = await runRuntime({ artifact, argv: [], cwd: os.tmpdir(), input: '' });
  assert.ok(Buffer.isBuffer(res.stdout) && Buffer.isBuffer(res.stderr));
  assert.deepEqual([...res.stdout], [0xed, 0x95, 0x9c]);
  assert.deepEqual([...res.stderr], [0xff, 0xfe]);
  assert.equal(res.stdout.toString('utf8'), '한');
});

test('B06: the documented wire frame reaches the child on stdin, cwd is honoured', async () => {
  const { dir, artifact } = await makeArtifact(ECHO_CHILD);
  const frame = encodeFrame({ version: 1, id: 'one', op: 'echo', payload: null });
  assert.equal(frame, '{"version":1,"id":"one","op":"echo","payload":null}\n');
  const res = await runRuntime({ artifact, argv: [], cwd: dir, input: frame });
  const seen = JSON.parse(res.stdout.toString('utf8'));
  assert.equal(seen.stdin, frame);
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(dir));
});

test('no shell and no env auth forwarding: metacharacters stay literal, secrets are dropped', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  process.env.AIGENTRY_TOKEN = 'dummy-not-a-real-secret';
  try {
    const res = await runRuntime({
      artifact, argv: ['a; echo pwned > /tmp/x', '$HOME', '*'],
      cwd: os.tmpdir(), input: ''
    });
    const seen = JSON.parse(res.stdout.toString('utf8'));
    assert.deepEqual(seen.argv, ['a; echo pwned > /tmp/x', '$HOME', '*']);
    assert.equal(seen.hasToken, false);
  } finally {
    delete process.env.AIGENTRY_TOKEN;
  }
});

// ------------------------------------------------- cancellation and retries
test('B01-R: cancelling kills our own child, waits for it, and starts no second engine', async () => {
  const { artifact } = await makeArtifact(`
    process.on('SIGTERM', () => process.exit(143));
    setInterval(() => {}, 1000);
    process.stdout.write('up\\n');
  `);
  const ac = new AbortController();
  let spawnCount = 0;
  const { spawn } = await import('node:child_process');
  const counting = (...args) => { spawnCount += 1; return spawn(...args); };

  const p = runRuntime({
    artifact, argv: [], cwd: os.tmpdir(), input: '', signal: ac.signal, spawn: counting
  });
  await new Promise((r) => setTimeout(r, 120));
  ac.abort();
  const res = await p;

  assert.equal(res.canceled, true);
  assert.equal(spawnCount, 1, 'exactly one child, never a second engine');
  assert.ok(res.code !== null || res.signal !== null, 'the child was actually reaped');
});

test('an already-aborted signal refuses before any child exists', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  let spawnCount = 0;
  await assert.rejects(() => runRuntime({
    artifact, argv: [], cwd: os.tmpdir(), input: '',
    signal: AbortSignal.abort(), spawn: () => { spawnCount += 1; }
  }));
  assert.equal(spawnCount, 0);
});

test('B01-B/I02-B: a missing artifact reports the target and never falls back', async () => {
  const { dir, artifact } = await makeArtifact(ECHO_CHILD);
  const missing = path.join(dir, 'absent-rt');
  let spawnCount = 0;
  await assert.rejects(
    () => runRuntime({
      artifact: { ...artifact, path: missing }, cwd: dir, input: '',
      spawn: () => { spawnCount += 1; }
    }),
    (e) => {
      assert.equal(e.code, 'not_found');
      assert.match(e.message, /absent-rt/);
      return true;
    }
  );
  assert.equal(spawnCount, 0, 'no PATH candidate, no second engine');
});

test('a failing child is returned as-is and spawned exactly once (no retry)', async () => {
  const { artifact } = await makeArtifact('process.stderr.write("boom\\n");\nprocess.exit(9);');
  let spawnCount = 0;
  const { spawn } = await import('node:child_process');
  const res = await runRuntime({
    artifact, argv: [], cwd: os.tmpdir(), input: '',
    spawn: (...a) => { spawnCount += 1; return spawn(...a); }
  });
  assert.equal(res.code, 9);
  assert.equal(res.stderr.toString('utf8'), 'boom\n');
  assert.equal(spawnCount, 1);
});

test('a spawn error surfaces as RuntimeError spawn_failed', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = () => {
    const c = new EventEmitter();
    c.stdout = null; c.stderr = null; c.stdin = null;
    setImmediate(() => c.emit('error', Object.assign(new Error('nope'), { code: 'EACCES' })));
    return c;
  };
  await assert.rejects(
    () => runRuntime({ artifact, cwd: os.tmpdir(), input: '', spawn: fakeSpawn }),
    (e) => e instanceof RuntimeError && e.code === 'spawn_failed'
  );
});

test('argv must be strings; a non-absolute cwd-less call is rejected', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(() => runRuntime({ artifact, argv: [1], cwd: os.tmpdir() }),
    (e) => e.code === 'invalid_argument');
  await assert.rejects(() => runRuntime({ artifact, argv: [], cwd: '' }),
    (e) => e.code === 'invalid_argument');
});


// ------------------------------------------------ child lifecycle ordering
// Deterministic doubles built on node:events: no real process and no timers
// beyond setImmediate, so each case settles well inside --test-timeout.
const { EventEmitter } = await import('node:events');

/**
 * A child double whose stdin.end() never invokes its callback, so the write
 * promise stays pending. `fire(child)` runs on the next tick of the loop.
 */
function pendingStdinChild(fire) {
  const c = new EventEmitter();
  c.stdout = null;
  c.stderr = null;
  c.stdin = new EventEmitter();
  c.stdin.end = () => {};            // callback deliberately never fired
  c.kill = () => true;
  setImmediate(() => fire(c));
  return c;
}

test('lifecycle: close arriving while stdin is still pending still settles the call', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  const res = await runRuntime({
    artifact, cwd: os.tmpdir(), input: 'x',
    spawn: () => pendingStdinChild((c) => c.emit('close', 7, null))
  });
  assert.equal(res.code, 7);
  assert.equal(res.signal, null);
});

test('lifecycle: a spawn error before the stdin callback rejects as spawn_failed', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  await assert.rejects(
    () => runRuntime({
      artifact, cwd: os.tmpdir(), input: 'x',
      spawn: () => pendingStdinChild(
        (c) => c.emit('error', Object.assign(new Error('nope'), { code: 'EACCES' })))
    }),
    (e) => e instanceof RuntimeError && e.code === 'spawn_failed'
  );
});

test('lifecycle: aborting during validation spawns nothing', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  const ac = new AbortController();
  let spawnCount = 0;
  const p = runRuntime({
    artifact, cwd: os.tmpdir(), input: '', signal: ac.signal,
    spawn: () => { spawnCount += 1; return pendingStdinChild((c) => c.emit('close', 0, null)); }
  });
  ac.abort();                        // fires while validateArtifact is still awaiting
  await assert.rejects(() => p);
  assert.equal(spawnCount, 0, 'no child after an abort that landed before spawn');
});

test('lifecycle: a non string/Buffer input is rejected before spawn', async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  let spawnCount = 0;
  for (const bad of [42, {}, ['a']]) {
    await assert.rejects(
      () => runRuntime({
        artifact, cwd: os.tmpdir(), input: bad,
        spawn: () => { spawnCount += 1; return pendingStdinChild((c) => c.emit('close', 0, null)); }
      }),
      (e) => e instanceof RuntimeError && e.code === 'invalid_argument'
    );
  }
  assert.equal(spawnCount, 0);
});

// ------------------------------------------------------- optional per-call limits
// Opt-in only: {maxOutputBytes,timeoutMs}. Every double below closes on its own
// (or when killed), so no case can hang and no real process is ever signalled.

/**
 * A child double that resists the signal it is not told to answer.
 *
 * It carries its OWN fallback close, on a short timer that nothing about the
 * code under test can suppress: if the runner never settles the call, the
 * double ends itself anyway, so a missing behaviour shows up as a real
 * assertion failure instead of a test the runner has to cancel. The fallback
 * is cleared on any close, so a reaped double never fires it.
 *
 * The timer is deliberately not unref'd. A real child keeps the event loop
 * alive until it closes, and so must the double: every timer of the runner is
 * unref'd, and an empty loop would cancel the case before any of them fires.
 */
function stubbornChild({ closeOn = 'SIGTERM', fallbackMs = 1000 } = {}) {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.stdin = new EventEmitter();
  c.stdin.end = (_d, cb) => { if (typeof cb === 'function') cb(); };
  c.kills = [];
  c.closedBy = null;
  const close = (by, sig) => {
    if (c.closedBy) return;
    c.closedBy = by;
    c.emit('close', by === 'fallback' ? null : null, sig ?? null);
  };
  const fallback = setTimeout(() => close('fallback'), fallbackMs);
  c.once('close', () => clearTimeout(fallback));
  c.kill = (sig) => {
    c.kills.push(sig);
    if (sig === closeOn) setImmediate(() => close('signal', sig));
    return true;
  };
  return c;
}

test('limits: a malformed limit is rejected before any spawn', { timeout: 5000 }, async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  let spawnCount = 0;
  const spawn = () => { spawnCount += 1; return stubbornChild(); };
  const bad = [
    { maxOutputBytes: -1 }, { maxOutputBytes: 1.5 }, { maxOutputBytes: NaN },
    { timeoutMs: Infinity }, { timeoutMs: '10' }, { timeoutMs: 2 ** 31 },
    { nope: 1 }, null, 'x', 7, []
  ];
  for (const limits of bad) {
    await assert.rejects(
      () => runRuntime({ artifact, cwd: os.tmpdir(), input: '', limits, spawn }),
      (e) => e instanceof RuntimeError && e.code === 'invalid_argument',
      JSON.stringify(limits)
    );
  }
  assert.equal(spawnCount, 0, 'a bad limit never reaches a child');
});

test('limits: zero means no budget and no deadline', { timeout: 5000 }, async () => {
  const { artifact } = await makeArtifact(ECHO_CHILD);
  const res = await runRuntime({
    artifact, cwd: os.tmpdir(), input: 'x', limits: { maxOutputBytes: 0, timeoutMs: 0 },
    spawn: () => {
      const c = stubbornChild();
      setImmediate(() => { c.stdout.emit('data', Buffer.from('ab')); c.emit('close', 0, null); });
      return c;
    }
  });
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString(), 'ab');
  assert.equal(res.canceled, false);
});

test('limits: combined stdout+stderr overflow ends the call as output_limit_exceeded',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const child = stubbornChild();
    let closed = false;
    child.once('close', () => { closed = true; });
    await assert.rejects(
      runRuntime({
        artifact, cwd: os.tmpdir(), input: 'x', limits: { maxOutputBytes: 6 },
        spawn: () => {
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('abcd'));
            child.stderr.emit('data', Buffer.from('efgh'));   // 8 > 6 combined
          });
          return child;
        }
      }),
      (e) => e instanceof RuntimeError && e.code === 'output_limit_exceeded'
        && !e.message.includes('abcd')
    );
    assert.equal(closed, true, 'the call waits for the child to close');
    assert.deepEqual(child.kills, ['SIGTERM'], 'one cancellation, no retry');
  });

test('limits: output under the budget is kept and the call succeeds',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const res = await runRuntime({
      artifact, cwd: os.tmpdir(), input: 'x', limits: { maxOutputBytes: 8 },
      spawn: () => {
        const c = stubbornChild();
        setImmediate(() => {
          c.stdout.emit('data', Buffer.from('abcd'));
          c.stderr.emit('data', Buffer.from('ef'));
          c.emit('close', 0, null);
        });
        return c;
      }
    });
    assert.equal(res.stdout.toString(), 'abcd');
    assert.equal(res.stderr.toString(), 'ef');
    assert.equal(res.code, 0);
  });

test('limits: a timeout ends the call as timeout after the child is reaped',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const child = stubbornChild();
    await assert.rejects(
      runRuntime({
        artifact, cwd: os.tmpdir(), input: 'x', limits: { timeoutMs: 20 }, spawn: () => child
      }),
      (e) => e instanceof RuntimeError && e.code === 'timeout'
    );
    assert.deepEqual(child.kills, ['SIGTERM']);
  });

// A timer can fire before its delay has really passed. Here the callback of the
// deadline always comes half way: the first timer of at least that length set
// after the spawn is replaced, and the same call puts the real setTimeout back.
//
// An early callback must not signal the child, and it must not be lost either.
// If it were dropped, or the whole budget started again, the double's fallback
// at 1000ms would close the child first and the call would not reject.
test('limits: a deadline callback that comes early does not cut the budget short',
  { timeout: 5000 }, async () => {
    const BUDGET_MS = 700;
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const realSetTimeout = globalThis.setTimeout;
    let child = null;
    let started = 0;
    let early = null;                      // what was seen right after the early callback
    const earlyOnce = (fn, ms, ...args) => {
      if (ms < BUDGET_MS) return realSetTimeout(fn, ms, ...args);
      globalThis.setTimeout = realSetTimeout;
      return realSetTimeout(() => {
        fn(...args);
        early ??= { ms: performance.now() - started, kills: [...child.kills] };
      }, BUDGET_MS / 2);
    };
    try {
      await assert.rejects(
        runRuntime({
          artifact, cwd: os.tmpdir(), input: 'x', limits: { timeoutMs: BUDGET_MS },
          spawn: () => {
            child = stubbornChild();
            started = performance.now();
            globalThis.setTimeout = earlyOnce;
            return child;
          }
        }),
        (e) => e instanceof RuntimeError && e.code === 'timeout'
          && e.message.includes(`${BUDGET_MS}ms`)
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    const elapsed = performance.now() - started;

    assert.ok(early, 'setup: the callback of the deadline was delivered');
    // A machine that stood still can deliver it after the budget; a signal is right then.
    assert.ok(early.kills.length === 0 || early.ms >= BUDGET_MS,
      `${early.kills} after ${early.ms}ms of a ${BUDGET_MS}ms budget`);
    assert.ok(elapsed >= BUDGET_MS, `the call ended after ${elapsed}ms of ${BUDGET_MS}ms`);
    assert.deepEqual(child.kills, ['SIGTERM'], 'one timeout, one signal');
  });

test('limits: a TERM-ignoring child is still bounded — escalation is the default',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const child = stubbornChild({ closeOn: 'SIGKILL' });     // ignores SIGTERM
    await assert.rejects(
      runRuntime({
        artifact, cwd: os.tmpdir(), input: 'x', limits: { timeoutMs: 10 }, spawn: () => child
      }),
      (e) => e instanceof RuntimeError && e.code === 'timeout'
    );
    assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL'],
      'no caller opt-in is needed for a cancelled call to end');
  });

test('limits: no timer and no signal outlive a child that closes normally',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const child = stubbornChild();
    const res = await runRuntime({
      artifact, cwd: os.tmpdir(), input: 'x', limits: { timeoutMs: 40 },
      spawn: () => { setImmediate(() => child.emit('close', 0, null)); return child; }
    });
    assert.equal(res.code, 0);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(child.kills, [], 'a cleared timer never signals a reaped child');
  });

// ------------------------------------------- first trigger wins, one signal each
// Abort, deadline and output budget can race. Exactly one of them owns the
// outcome — the first — and the child is signalled once per step regardless of
// how many reasons pile up behind it.

test('race: an abort already in flight is not replaced by a later deadline',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const ac = new AbortController();
    const child = stubbornChild({ closeOn: 'SIGKILL' });     // resists SIGTERM
    const res = await runRuntime({
      artifact, cwd: os.tmpdir(), input: 'x', signal: ac.signal,
      limits: { timeoutMs: 10 },                             // fires after the abort
      spawn: () => { setImmediate(() => ac.abort()); return child; }
    });
    assert.equal(res.canceled, true, 'the abort owns the outcome, not the deadline');
    assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL'],
      'one TERM and one KILL, however many reasons fired');
    assert.equal(child.closedBy, 'signal', 'reaped by us, not by its own fallback');
  });

test('race: the first limit owns the outcome and TERM is sent once',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const ac = new AbortController();
    const child = stubbornChild({ closeOn: 'SIGKILL' });
    await assert.rejects(
      runRuntime({
        artifact, cwd: os.tmpdir(), input: 'x', signal: ac.signal,
        limits: { maxOutputBytes: 2, timeoutMs: 20 },
        spawn: () => {
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('abcd'));  // overflow first
            ac.abort();                                      // then an abort
          });
          return child;
        }
      }),
      (e) => e instanceof RuntimeError && e.code === 'output_limit_exceeded'
    );
    assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL']);
  });

// -------------------------------------------------- limits are own data only
test('limits: an inherited key is not a limit and the bag is refused',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    let spawnCount = 0;
    const spawn = () => { spawnCount += 1; return stubbornChild(); };
    const inherited = Object.create({ timeoutMs: 5 });
    await assert.rejects(
      () => runRuntime({ artifact, cwd: os.tmpdir(), input: '', limits: inherited, spawn }),
      (e) => e instanceof RuntimeError && e.code === 'invalid_argument'
    );
    assert.equal(spawnCount, 0, 'an inherited deadline never reaches a child');
  });

test('limits: a rejection never echoes the key or value it was given',
  { timeout: 5000 }, async () => {
    const { artifact } = await makeArtifact(ECHO_CHILD);
    const spawn = () => stubbornChild();
    const secret = 'dummy-not-a-real-secret';
    for (const limits of [{ [secret]: 1 }, { timeoutMs: secret }]) {
      await assert.rejects(
        () => runRuntime({ artifact, cwd: os.tmpdir(), input: '', limits, spawn }),
        (e) => {
          assert.equal(e.code, 'invalid_argument');
          assert.equal(e.message.includes(secret), false, e.message);
          assert.equal(JSON.stringify(e.details ?? {}).includes(secret), false);
          return true;
        }
      );
    }
  });
