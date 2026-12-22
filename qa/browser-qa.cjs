#!/usr/bin/env node
'use strict';
/**
 * aigentry v4 — executable browser QA harness (independent tester).
 *
 *   node qa/browser-qa.cjs --app /path/to/app          # --help for all options
 *
 * What it does, in order:
 *   1. preflight       injected Playwright, $CHROME, target files, fresh 0700 data root
 *   2. backend         spawns `node apps/server/main.mjs --data <root> --port <n>` on loopback
 *   3. contract checks GET /api/state, assets, change/resolve, session endpoints, restart durability
 *   4. screen checks   desktop 1440x900 and handset 390x844, against the same store
 *   5. report          <cwd>/tmp/browser-qa/<run>/report.txt + report.json + screens/*.png
 *
 * What it never does: install anything, call anything off loopback, carry a
 * credential, simulate a session, touch real project data, or report a check it
 * could not observe as a pass.
 */
const fs = require('node:fs');
const path = require('node:path');

const { EXIT, PreflightError, BackendError } = require('./lib/errors.cjs');
const { resolveOptions } = require('./lib/options.cjs');
const { loadPlaywright, resolveBrowserExecutable, inspectTarget, createDataRoot, removeDataRoot } = require('./lib/env.cjs');
const { startBackend, findFreePort } = require('./lib/backend.cjs');
const { createClient } = require('./lib/api.cjs');
const { createGuard } = require('./lib/guard.cjs');
const { createFinder } = require('./lib/find.cjs');
const { createRecorder, writeReport } = require('./lib/report.cjs');
const apiChecks = require('./lib/checks-api.cjs');
const uiChecks = require('./lib/checks-ui.cjs');

const PROFILES = {
  desktop: {
    id: 'desktop',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
  },
  phone: {
    id: 'phone',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  },
};

/**
 * Chrome flags. The resolver rule is a second line of defence behind the
 * request guard: even a request the guard somehow misses cannot resolve a
 * name other than loopback.
 */
const CHROME_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-pings',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--metrics-recording-only',
];

function runStamp() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
}

function printBlock(title, lines) {
  process.stdout.write(`\n${title}\n`);
  for (const line of lines) process.stdout.write(`  ${line}\n`);
  process.stdout.write('\n');
}

/** Every check this run intends to perform, so a blocked run still reports them all. */
function plan(profiles) {
  const planned = apiChecks.CHECKS.map(check => ({ check, profile: 'api' }));
  for (const id of profiles) {
    for (const check of uiChecks.CHECKS) {
      if (check.profiles.includes(id)) planned.push({ check, profile: id });
    }
  }
  return planned;
}

async function main() {
  const options = resolveOptions(process.argv.slice(2), process.env, process.cwd());
  if (options.help) {
    process.stdout.write(options.usage);
    return EXIT.ok;
  }

  let runDir = path.join(options.outDir, 'browser-qa', runStamp());
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  runDir = fs.realpathSync.native(runDir);
  const recorder = createRecorder({ runDir });
  const profiles = options.profiles.map(id => PROFILES[id]);
  const startedAt = new Date().toISOString();

  const header = {
    startedAt,
    target: {
      appDir: options.appDir,
      serverEntry: path.resolve(options.appDir, options.serverRel),
      webEntry: path.resolve(options.appDir, options.webRel),
      dataDir: options.dataDir || path.join(runDir, 'data'),
      origin: null,
    },
    runtime: {
      node: process.version,
      browser: options.chrome || '(not set)',
      browserSource: options.chromeSource || 'none',
      playwrightFrom: '(not resolved)',
      playwrightVersion: null,
      chromeArgs: CHROME_ARGS,
    },
    profiles,
  };

  recorder.printLine(`aigentry v4 browser QA — run ${startedAt}`);
  recorder.printLine(`artifacts: ${runDir}`);

  const cleanups = [];
  const finish = async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        recorder.printLine(`cleanup warning: ${error.message}`);
      }
    }
  };

  let guard = null;
  let backendLog = null;

  try {
    // ── 1. preflight ───────────────────────────────────────────────────────
    const target = inspectTarget(options.appDir, options.serverRel, options.webRel);
    if (target.missing.length > 0) {
      throw new PreflightError('The target app was not found, so there is nothing to test', [
        ...target.missing.map(file => `missing: ${file}`),
        `--app was ${options.appDir}`,
        'Point --app at the app root, or pass --server/--web if the layout differs',
      ]);
    }
    const { playwright, from, version } = loadPlaywright(options.playwrightDir);
    header.runtime.playwrightFrom = from;
    header.runtime.playwrightVersion = version;
    const executablePath = resolveBrowserExecutable(options.chrome, options.chromeSource || '$CHROME');
    header.runtime.browser = executablePath;

    const dataDir = header.target.dataDir;
    createDataRoot(dataDir);
    cleanups.push(() => {
      if (options.keepData) {
        recorder.printLine(`kept data root: ${dataDir}`);
        return;
      }
      if (!removeDataRoot(dataDir)) recorder.printLine(`could not remove data root: ${dataDir}`);
    });

    // ── 2. ephemeral backend ───────────────────────────────────────────────
    const port = options.port === null ? await findFreePort() : options.port;
    const backendSpec = {
      appDir: options.appDir,
      serverEntry: target.serverEntry,
      dataDir,
      port,
      readyTimeoutMs: Math.max(options.timeoutMs, 10000),
    };
    let handle = await startBackend(backendSpec);
    backendLog = handle.logTail();
    header.target.origin = handle.origin;
    recorder.printLine(`backend: ${handle.command} (pid ${handle.pid})`);
    cleanups.push(async () => {
      backendLog = handle.logTail();
      await handle.stop();
    });

    const api = createClient(handle.origin);
    const backend = {
      get origin() {
        return handle.origin;
      },
      logTail: () => handle.logTail(),
      /** Stop and start again on the same data root and port. */
      restart: async () => {
        await handle.stop();
        try {
          handle = await startBackend(backendSpec);
          return { ok: true, message: 'restarted' };
        } catch (error) {
          return { ok: false, message: error.message, log: error.log || '' };
        }
      },
    };

    // ── 3. contract checks ─────────────────────────────────────────────────
    const apiContext = { api, backend, options: { ...options, dataDir }, profile: { id: 'api' } };
    for (const check of apiChecks.CHECKS) {
      await recorder.run(check, apiContext, (context, step) => check.run(context, step));
    }

    // ── 4. screen checks ───────────────────────────────────────────────────
    guard = createGuard(handle.origin);
    const browser = await playwright.chromium.launch({
      executablePath,
      headless: !options.headed,
      args: CHROME_ARGS,
    });
    cleanups.push(() => browser.close());

    for (const profile of profiles) {
      const context = await browser.newContext({
        viewport: profile.viewport,
        deviceScaleFactor: profile.deviceScaleFactor,
        isMobile: profile.isMobile,
        hasTouch: profile.hasTouch,
        locale: 'ko-KR',
        timezoneId: 'UTC',
        reducedMotion: 'reduce',
        serviceWorkers: 'allow',
        offline: false,
      });
      await guard.attachContext(context, profile.id);
      const page = await context.newPage();
      guard.attachPage(page, profile.id);
      page.setDefaultTimeout(options.timeoutMs);

      // Each check gets its own finder so the strategies it used are recorded
      // with that check and nowhere else.
      const uiContext = { api, backend, options: { ...options, dataDir }, profile, page, context, guard };

      for (const check of uiChecks.CHECKS) {
        if (!check.profiles.includes(profile.id)) continue;
        const scopedNotes = [];
        const scoped = createFinder({ page, timeoutMs: options.timeoutMs, note: message => scopedNotes.push(message) });
        await recorder.run(check, { ...uiContext, find: scoped }, async (context2, step) => {
          try {
            await check.run(context2, step);
          } finally {
            for (const message of scopedNotes.slice(0, 20)) step.note(message);
          }
        });
      }
      await context.close();
    }
  } catch (error) {
    if (error instanceof PreflightError) {
      const kind = error instanceof BackendError ? 'BLOCKED — backend' : 'BLOCKED — preflight';
      printBlock(`${kind}: ${error.message}`, error.remedies);
      if (error instanceof BackendError && error.log) {
        printBlock('backend output (tail):', String(error.log).split('\n').slice(-20));
        backendLog = error.log;
      }
      for (const item of plan(options.profiles)) {
        recorder.blocked(item.check, error.message, { profile: item.profile, remedies: error.remedies });
      }
      await finish();
      const exitCode = error instanceof BackendError ? EXIT.backend : EXIT.preflight;
      const written = writeReport(recorder, header, {
        blocked: { reason: error.message, remedies: error.remedies },
        network: guard ? guard.snapshot() : null,
        backendLog,
        exitCode,
      });
      recorder.printLine(`report: ${written.textPath}`);
      return exitCode;
    }
    // An unexpected harness error still produces a report: a run that cannot
    // explain itself is worse than a run that failed.
    const message = `internal harness error: ${error && error.message ? error.message : String(error)}`;
    printBlock(`BLOCKED — ${message}`, (error && error.stack ? error.stack.split('\n').slice(1, 6) : []));
    for (const item of plan(options.profiles)) {
      recorder.blocked(item.check, message, { profile: item.profile });
    }
    await finish();
    const written = writeReport(recorder, header, {
      blocked: { reason: message, remedies: ['This is a harness defect or an environment limit, not a product result'] },
      network: guard ? guard.snapshot() : null,
      backendLog,
      exitCode: EXIT.internal,
    });
    recorder.printLine(`report: ${written.textPath}`);
    return EXIT.internal;
  }

  await finish();
  const network = guard ? guard.snapshot() : null;
  const tally = recorder.counts();
  const written = writeReport(recorder, header, {
    network,
    backendLog,
    exitCode: tally.fail > 0 ? EXIT.checksFailed : EXIT.ok,
  });
  printBlock('summary', [
    `pass ${tally.pass} · fail ${tally.fail} · inconclusive ${tally.inconclusive} · blocked ${tally.blocked}`,
    `report:      ${written.textPath}`,
    `report json: ${written.jsonPath}`,
    `screenshots: ${recorder.screensDir}`,
    network ? `requests: ${network.requestCount}, off-origin attempts blocked: ${network.externalAttempts}` : 'requests: none (no browser was started)',
  ]);
  if (options.json) process.stdout.write(`${JSON.stringify(written.payload.summary)}\n`);
  return tally.fail > 0 ? EXIT.checksFailed : EXIT.ok;
}

/**
 * Run only when this file is the invoked script (W1).
 *
 * `require`-ing the harness used to start it: it printed, created
 * `<cwd>/tmp/browser-qa/<run>/` and set `process.exitCode`. Any test, tool or
 * `require.cache` warm-up that touches this module did that, so the guard — not
 * a flag and not an environment variable — is what decides.
 */
function run() {
  return main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stdout.write(`\nINTERNAL HARNESS ERROR: ${error && error.message ? error.message : String(error)}\n`);
      if (error && error.stack) process.stdout.write(`${error.stack.split('\n').slice(1, 8).join('\n')}\n`);
      process.exitCode = EXIT.internal;
    });
}

if (require.main === module) run();

module.exports = { main, run };
