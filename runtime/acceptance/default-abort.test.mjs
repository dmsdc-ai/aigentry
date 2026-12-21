// Independent acceptance test (B06/S5), strengthened from default-abort.test.mjs.
// Default `requestBatch({artifact,cwd,requests,signal})` only: no injected
// runner, no graceMs/limit options. A child that ignores SIGTERM must be
// escalated and reaped by the abort path itself — proven by the *actual* exit
// signal, a single startup, no watchdog self-exit, and an ESRCH-confirmed pid.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ADAPTER = process.env.AIGENTRY_ADAPTER_DIR;
assert.ok(ADAPTER && path.isAbsolute(ADAPTER), 'AIGENTRY_ADAPTER_DIR must be an absolute path');
const { requestBatch } = await import(path.join(ADAPTER, 'client.mjs'));
const { digestFile } = await import(path.join(ADAPTER, 'runtime.mjs'));

const POSIX = process.platform !== 'win32';     // no Windows contract is claimed
const SELF_EXIT_MS = 20_000;   // the synthetic's own independent fallback
const WALL_MS = 6_000;         // generous upper bound the default abort must meet
const POLL_MS = 25;

const M = (dir, n) => path.join(dir, n);
const has = (p) => fs.existsSync(p);
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };

/** Bounded sleep whose timer is always cleared on settle. */
function sleep(ms) {
  let t;
  return new Promise((resolve) => { t = setTimeout(resolve, ms); })
    .finally(() => clearTimeout(t));
}

/**
 * Await `p` for at most `ms`, answering `null` on expiry. The deadline timer is
 * cleared in `finally`, so the loser of the race never outlives the race and
 * cannot hold the runner open after the assertions are done.
 */
function settleWithin(p, ms) {
  let t;
  const deadline = new Promise((resolve) => { t = setTimeout(() => resolve(null), ms); });
  return Promise.race([p, deadline]).finally(() => clearTimeout(t));
}

/** Poll `fn` until true or `ms` elapses. Never unbounded. */
async function until(fn, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

/**
 * Liveness of our own synthetic pid, signal 0 only.
 * `gone` is true ONLY on ESRCH; EPERM means the OS refused the observation and
 * must block verification rather than be read as a disappearance.
 */
function probe(pid) {
  try {
    process.kill(pid, 0);
    return { gone: false, blocked: false };
  } catch (e) {
    if (e.code === 'ESRCH') return { gone: true, blocked: false };
    return { gone: false, blocked: true, code: e.code };
  }
}

/**
 * A fresh disposable executable in its own new directory. It records every
 * startup (append-only, so a retry would show as two), reports readiness once
 * the request bytes arrived, records and then IGNORES SIGTERM, and self-exits
 * only on its own bounded watchdog — a fallback that must never be reached.
 */
async function makeSynthetic() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'b06-verified-'));
  const file = path.join(dir, 'ignores-term');
  const src = `#!${process.execPath}
const fs = require('fs');
const d = ${JSON.stringify(dir)};
fs.appendFileSync(d + '/starts', process.pid + '\\n');
process.on('SIGTERM', () => { try { fs.writeFileSync(d + '/term', '1'); } catch {} });
const hold = setInterval(() => {}, 1000);
const bomb = setTimeout(() => {
  try { fs.writeFileSync(d + '/fallback', '1'); } catch {}
  clearInterval(hold); process.exit(7);
}, ${SELF_EXIT_MS});
process.stdin.resume();
process.stdin.on('end', () => { fs.writeFileSync(d + '/ready', '1'); });
void bomb;
`;
  await fsp.writeFile(file, src, { mode: 0o755 });
  const artifact = {
    path: file, platform: process.platform, arch: process.arch,
    sha256: await digestFile(file)
  };
  return { dir, artifact };
}

/** Pids recorded by the synthetic's append-only startup log. */
const startedPids = (dir) => read(M(dir, 'starts')).split('\n').filter(Boolean).map(Number);

test('default abort escalates past an ignored SIGTERM and reaps the child',
  { skip: POSIX ? false : 'POSIX-only: no Windows signal contract is claimed' },
  async (t) => {
    const { dir, artifact } = await makeSynthetic();
    const ac = new AbortController();
    let settled = null;
    let abortToReturnMs = -1;

    const call = requestBatch({
      artifact, cwd: dir,
      requests: [{ version: 1, id: 'one', op: 'echo', payload: null }],
      signal: ac.signal
    }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
    call.catch(() => {});

    try {
      // Abort only after a positive ready: the request really reached the child.
      const ready = await until(() => has(M(dir, 'ready')), WALL_MS);
      assert.ok(ready, 'precondition: synthetic never signalled ready (environment, not a Red)');
      const [pid] = startedPids(dir);
      assert.ok(Number.isInteger(pid) && pid > 0, 'precondition: no startup pid recorded');

      const abortedAt = Date.now();
      ac.abort();
      settled = await settleWithin(call, WALL_MS);
      abortToReturnMs = Date.now() - abortedAt;
      assert.ok(settled, `default abort did not settle within ${WALL_MS}ms ` +
        `(self-exit fallback reached=${has(M(dir, 'fallback'))})`);
      assert.ok(settled.ok, `abort should settle normally, got ${settled.e?.code ?? settled.e}`);

      // The child really saw TERM, and really did not end on its own watchdog.
      assert.equal(has(M(dir, 'term')), true, 'SIGTERM was never delivered to the ready child');
      assert.equal(has(M(dir, 'fallback')), false,
        'child ended via its own watchdog fallback, not via the abort path');

      // One child, one write, no retry.
      assert.deepEqual(startedPids(dir), [pid], 'the artifact was started more than once');
      assert.deepEqual(settled.v.settlements, [{ id: 'one', status: 'unknown' }],
        'a missing terminal must settle unknown');

      // The escalation is visible in the real exit status, not inferred.
      assert.equal(settled.v.exit.signal, 'SIGKILL',
        `expected SIGKILL escalation, got signal=${settled.v.exit.signal} ` +
        `code=${settled.v.exit.code}`);

      // Already gone at close — ESRCH only; EPERM blocks the verification.
      const p = probe(pid);
      assert.equal(p.blocked, false, `pid observation blocked (${p.code}); cannot verify reaping`);
      assert.equal(p.gone, true, `pid ${pid} was still alive when the call returned`);
      t.diagnostic(`abort-to-return ${abortToReturnMs}ms, ` +
        `exit signal ${settled.v.exit.signal}, reaped (ESRCH)`);
    } finally {
      // Never leave an orphan: wait out the child's own bounded self-exit, then
      // remove only the directory this test created.
      const [pid] = startedPids(dir);
      if (Number.isInteger(pid)) await until(() => probe(pid).gone, SELF_EXIT_MS + 5_000);
      // Bounded, never naked: if the call is still pending after the child is
      // gone, give up waiting rather than hanging the cleanup forever.
      if (!settled) await settleWithin(call, 10_000);
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
