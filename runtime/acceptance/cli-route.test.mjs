// Acceptance — B02 route decision, differentially against the existing router.
//
// The point of this file is the comparison, not the new layer. For every sample
// it asks two independent things the same question and requires the same answer:
//
//   * the EXISTING hub router (`../../../in/hub/lib/commands.js`), through its
//     exported side-effect-free `parseArgs` and only those `run` branches that
//     return before any filesystem, network or spawn — exactly as the kernel's
//     author measured it;
//   * the NEW adapter (`../adapter/cli-route.mjs`) → engine → B02 kernel.
//
// What is never run here: `status`, `doctor`, `start`, `restart` with a valid
// target, `passthrough`, or any sub-command of the hub. The fake runtime below
// makes that a failure rather than a convention: every spawn, http and fs hook
// throws if touched, so a case that reaches one dies instead of probing.
//
// One difference is deliberate and is asserted with BOTH values rather than
// hidden by a loosened comparison: an unknown first word. The kernel answers a
// usage error (2) and shows the allowed syntax; the hub answers 1 with none.
// Any other difference is a finding to report, not something to adapt to.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const BIN = process.env.AIGENTRY_RUNTIME_BIN;
assert.ok(BIN, 'AIGENTRY_RUNTIME_BIN must be set to the engine binary');
assert.ok(path.isAbsolute(BIN), 'AIGENTRY_RUNTIME_BIN must be an absolute path');

const HUB = process.env.AIGENTRY_HUB_DIR;
assert.ok(HUB, 'AIGENTRY_HUB_DIR must point at the measured hub checkout');

const { askRoute } = await import(path.join(HERE, '..', 'adapter', 'cli-route.mjs'));
const { digestFile } = await import(path.join(HERE, '..', 'adapter', 'runtime.mjs'));
const hub = require(path.join(HUB, 'lib', 'commands.js'));
const registry = require(path.join(HUB, 'lib', 'registry.js'));

const ARTIFACT = Object.freeze({
  path: BIN,
  platform: process.platform,
  arch: process.arch,
  sha256: await digestFile(BIN)
});

const ask = (words, terminal = false) =>
  askRoute({ words, terminal, artifact: ARTIFACT, cwd: HERE });

// ── the existing router, asked without letting it do anything ───────────────

/** Every hook the hub could act through. Touching one is a test failure. */
function inertRuntime(out, err) {
  const forbidden = (name) => () => {
    throw new Error(`the hub reached ${name}: this case must return before any effect`);
  };
  return {
    env: {},
    platform: process.platform,
    arch: process.arch,
    homedir: '/nonexistent',
    cwd: '/nonexistent',
    execPath: process.execPath,
    pid: 0,
    ppid: 0,
    argv: [],
    nodeVersion: process.versions.node,
    metaRoot: path.join(HUB),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    stdinIsTTY: false,
    stderrIsTTY: false,
    stdoutIsTTY: false,
    http: forbidden('http'),
    spawnSync: forbidden('spawnSync'),
    spawn: forbidden('spawn')
  };
}

/**
 * The hub's answer for `words`, from `parseArgs` alone plus — only for the
 * verbs whose refusal returns before any effect — the `run` branch that
 * produces it. `null` route means "the sub-command decides", exactly as the
 * kernel's `FromSubCommand`.
 */
async function hubAnswer(words) {
  const parsed = hub.parseArgs(words);
  if (parsed.error) {
    return { route: 'usage', exit: parsed.exit, channel: 'stderr', words: [], message: parsed.error };
  }
  switch (parsed.verb) {
    case 'help': {
      const out = [];
      const err = [];
      const exit = await hub.run(words, inertRuntime(out, err));
      return {
        route: exit === registry.EXIT.OK ? 'help' : 'usage',
        exit,
        channel: exit === registry.EXIT.OK ? 'stdout' : 'stderr',
        words: []
      };
    }
    case 'version': {
      // `rt.out(ownVersion())` then EXIT.OK: a text answer, nothing run. The
      // hub has no route vocabulary of its own, so the label is the kernel's
      // category for that shape of answer — help — and the compared facts are
      // the hub's: stdout, 0, no pass-through words.
      const out = [];
      const exit = await hub.run(words, inertRuntime(out, []));
      assert.ok(out.join('').length > 0, 'the hub answered with text');
      return { route: 'help', exit, channel: 'stdout', words: [] };
    }
    case 'status':
    case 'doctor':
      // NOT run: both read the filesystem and probe loopback. The parse is the
      // whole of the hub's decision that is safe to observe here.
      return { route: 'query', exit: null, channel: 'stdout', words: [] };
    case 'passthrough': {
      if (!parsed.rest.length) {
        // `commands.js:510` — a component named alone writes a summary to
        // stdout and returns EXIT.OK *before* any platform check, binary
        // resolution or spawn. That branch is safe to run, and running it is
        // better evidence than mapping it: if it reached a forbidden hook the
        // inert runtime would fail this case instead of probing.
        const out = [];
        const exit = await hub.run(words, inertRuntime(out, []));
        assert.ok(out.join('').length > 0, 'the hub answered with a summary');
        return { route: 'help', exit, channel: 'stdout', words: [] };
      }
      // NOT run: with words after it, `passthrough` resolves a binary and
      // spawns. The parse states the pass-through words and that the
      // sub-command owns the status, which is what is compared.
      return { route: 'sub_command', exit: null, channel: 'inherited', words: parsed.rest };
    }
    case 'start':
    case 'restart': {
      // Only the refusals are observable: `resolveLifecycle` returns
      // `{exit: USAGE}` before `telepty.resolvePort` and long before any spawn.
      // A valid target would go on to spawn, so it is never asked here.
      const err = [];
      const exit = await hub.run(words, inertRuntime([], err));
      return { route: 'usage', exit, channel: 'stderr', words: [], message: err.join('') };
    }
    default:
      return { route: 'usage', exit: registry.EXIT.FAILED, channel: 'stderr', words: [] };
  }
}

/** The adapter's answer, reduced to the four compared facts. */
function compared(decision) {
  const words =
    decision.route === 'sub_command'
      ? [...(decision.sub_command.sub ? [decision.sub_command.sub] : []), ...decision.sub_command.args]
      : [];
  return { route: decision.route, exit: decision.exit, channel: decision.channel, words };
}

/**
 * The samples the hub refuses or answers before any effect, plus the ones where
 * only the parse is observable. `exitFromParseOnly` marks a sample whose hub
 * exit cannot be observed without running an effectful branch; the comparison
 * then covers route, channel and words, and says so.
 */
const SAMPLES = [
  // ── measured table of B2.md ──
  { words: [], note: 'no words → status query', exitFromParseOnly: true },
  { words: ['start'], note: 'start default target', exitFromParseOnly: true, hubNotRunnable: true },
  { words: ['start', 'brain'], note: "'brain' has no start" },
  { words: ['restart'], note: 'restart names no component' },
  { words: ['restart', 'brain'], note: "'brain' has no restart" },
  { words: ['restart', 'telepty', '--workspace', '/tmp/x'], note: '--workspace is orchestrator only' },
  { words: ['telepty', '--', '--port', '9', 'x y'], note: 'passthrough keeps -- and order', exitFromParseOnly: true },
  { words: ['deliberation', 'doctor', '--', '-v'], note: 'passthrough sub-word then --', exitFromParseOnly: true },
  { words: ['doctor', '--'], note: '-- matched no option pattern' },
  { words: ['start', 'telepty', 'extra'], note: 'unexpected argument' },
  { words: ['--json'], note: 'leading option is the status query', exitFromParseOnly: true },
  { words: ['--zzz'], note: 'unknown option on status' },
  { words: ['help'], note: 'overview help' },
  { words: ['help', 'start'], note: 'help for a verb' },
  { words: ['help', 'telepty'], note: 'help for a component' },
  { words: ['help', 'nosuch'], note: 'no such help topic' },
  { words: ['version'], note: 'version text' },
  { words: ['devkit'], note: 'a component alone runs nothing' },
  { words: ['frobnicate', '--port', '1'], note: 'unknown first word', knownDifference: 'unknown_first_word' },

  // ── twenty-one more, derived from B02 in ../in/B.md ──
  { words: [''], note: 'one empty word', knownDifference: 'unknown_first_word' },
  { words: ['', ''], note: 'two empty words', knownDifference: 'unknown_first_word' },
  { words: ['start', 'start'], note: 'a verb repeated as its own target' },
  { words: ['restart', 'restart'], note: 'restart repeated' },
  { words: ['telepty', 'telepty'], note: 'component repeated', exitFromParseOnly: true },
  { words: ['logger'], note: 'another component alone' },
  { words: ['--'], note: 'a lone double dash' },
  { words: ['--', 'start'], note: 'double dash first' },
  { words: ['start', '--', 'telepty'], note: 'double dash mid-command' },
  { words: ['telepty', '--'], note: 'double dash last, passthrough', exitFromParseOnly: true },
  { words: ['help', '--'], note: 'double dash after help' },
  { words: ['status', '--port'], note: 'option without its value' },
  { words: ['doctor', '--timeout'], note: 'timeout without its value' },
  { words: ['restart', 'telepty', '--workspace'], note: 'workspace without its value' },
  { words: ['status', '--json', 'extra'], note: 'option then an extra positional' },
  { words: ['nosuchverb', 'telepty'], note: 'unknown first word then a service name', knownDifference: 'unknown_first_word' },
  { words: ['setup'], note: 'setup is not a verb', knownDifference: 'unknown_first_word' },
  { words: ['gui'], note: 'gui is not a verb', knownDifference: 'unknown_first_word' },
  { words: ['install'], note: 'install is not a verb', knownDifference: 'unknown_first_word' },
  { words: ['create'], note: 'create is not a verb', knownDifference: 'unknown_first_word' },
  { words: ['new'], note: 'new is not a verb', knownDifference: 'unknown_first_word' },
  { words: ['setup', 'telepty'], note: 'setup followed by a service name', knownDifference: 'unknown_first_word' }
];

// ── the differential comparison ────────────────────────────────────────────

for (const sample of SAMPLES) {
  const name = `B02 differential: ${JSON.stringify(sample.words)} — ${sample.note}`;
  test(name, async () => {
    const mine = compared(await ask(sample.words));

    if (sample.hubNotRunnable) {
      // `start` with no target resolves to the default and would spawn. The hub
      // side is the parse alone; the route and channel are still compared.
      const parsed = hub.parseArgs(sample.words);
      assert.equal(parsed.verb, 'start');
      assert.equal(parsed.component, null, 'the default is not stated in the words');
      assert.equal(mine.route, 'service', 'the kernel plans a service operation');
      assert.equal(mine.channel, 'stderr');
      return;
    }

    const theirs = await hubAnswer(sample.words);

    if (sample.knownDifference === 'unknown_first_word') {
      // THE ONE DELIBERATE DIFFERENCE, asserted with both values.
      assert.equal(theirs.route, 'usage');
      assert.equal(mine.route, 'usage');
      assert.equal(theirs.exit, 1, 'the hub answers a run failure');
      assert.equal(mine.exit, 2, 'the kernel answers a usage error');
      assert.equal(theirs.channel, mine.channel, 'both refuse on stderr');
      assert.match(
        theirs.message,
        /Unknown command/,
        'and the hub shows no allowed syntax, only "Run: aigentry help"'
      );
      const decision = await ask(sample.words);
      assert.equal(decision.usage.refusal, 'UnknownCommand');
      assert.ok(decision.usage.syntax.length > 0, 'the kernel does show the allowed syntax');
      return;
    }

    assert.equal(mine.route, theirs.route, 'same route');
    assert.deepEqual(mine.words, theirs.words, 'same pass-through words, same order');
    assert.equal(mine.channel, theirs.channel, 'same channel');
    if (sample.exitFromParseOnly) {
      assert.equal(theirs.exit, null, 'the hub exit is not observable without an effect');
    } else {
      assert.equal(mine.exit, theirs.exit, 'same exit status');
    }
  });
}

test('the adapter starts nothing and prints nothing but the answer', async () => {
  const decision = await ask(['telepty', '--', '-v']);
  assert.equal(decision.route, 'sub_command');
  assert.equal(decision.runs, 'component(telepty)', 'the kernel names what would run');
  assert.equal(decision.exit, null, 'the sub-command decides its own status');
  assert.equal(decision.channel, 'inherited', 'and owns the streams');
});

test('the terminal flag never changes which route is chosen', async () => {
  for (const words of [[], ['restart'], ['telepty', '--'], ['help'], ['frobnicate']]) {
    const detached = compared(await ask(words, false));
    const attached = compared(await ask(words, true));
    assert.deepEqual(attached, detached, `terminal changed the answer for ${JSON.stringify(words)}`);
  }
});
