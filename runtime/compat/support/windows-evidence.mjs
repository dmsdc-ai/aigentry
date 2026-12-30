/**
 * What a Windows run proved, and by what: the host, or the model in `legacy-posix.mjs`.
 *
 * Windows has no numeric owner, keeps no permission bits and refuses to flush a
 * directory. The captured code needs all three, so its cases run over a model
 * there, and a plain list of passes would hide that. Each affected suite
 * therefore gets, on Windows only:
 *   - the mark `[POSIX model]` in the name of every case that runs over the
 *     model, so that its result line cannot be read as a statement about Windows;
 *   - `WIN-NATIVE` cases. Their checks judge only what the host answered and the
 *     real owner and access rules. They assert the refusals as refusals. Two of
 *     the things judged come out of the captured code running over the model: a
 *     store directory, and a receipt with the host's answers behind it;
 *   - a `WIN-MODEL` case with the inputs the model has to refuse;
 *   - a closing `WIN-LEDGER` case. It fails unless exactly the checks listed in
 *     `windows-evidence.tsv` ran, and prints one `compat-windows-evidence` line
 *     with native and modelled counts apart.
 *
 * On every other host this file adds no case and no output, and `test` is the
 * function it was given.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join, win32 } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';

import { hostAnswers, MODELLED } from './legacy-posix.mjs';

const MODEL_MARK = '[POSIX model]';
const SYSTEM_DIRECTORY = process.env.SystemRoot ?? '';

// Node reports neither the real owner nor the access rules. This asks .NET through
// the PowerShell every Windows carries. It only reads. Paths arrive in a variable,
// parted by a character no Windows path can hold, so none is ever read as code.
const SECURITY_QUERY = `
$ErrorActionPreference = 'Stop'
$asSid = [System.Security.Principal.SecurityIdentifier]
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
[Console]::Out.WriteLine('user ' + $me.User.Value)
[Console]::Out.WriteLine('creator ' + $me.Owner.Value)
foreach ($path in $env:AIGENTRY_QUERY_PATHS.Split('|')) {
  $acl = [System.IO.Directory]::GetAccessControl($path, 'Owner, Access')
  [Console]::Out.WriteLine('owner ' + $acl.GetOwner($asSid).Value)
  foreach ($rule in $acl.GetAccessRules($true, $true, $asSid)) {
    [Console]::Out.WriteLine('rule ' + $rule.AccessControlType + ' ' + $rule.IdentityReference.Value + ' ' + [int]$rule.FileSystemRights)
  }
}
`;

/** What the system directory must never be: each would start a program from somewhere else. */
const UNSAFE_SYSTEM_DIRECTORIES = [
  undefined, '', 'Windows', '.\\Windows', '\\Windows', 'C:', 'C:\\', 'C:Windows', 'C:/Windows',
  'C:\\Windows\\..\\Other', 'C:\\Windows:stream', '\\\\server\\share\\Windows', '\\\\?\\C:\\Windows',
];

/**
 * The full path of the one program this file starts. It throws before any start
 * unless the system directory is a plain absolute path on a drive and the program
 * is a regular file there. A relative path would start whatever lies in the
 * current directory.
 */
function queryProgram(systemDirectory) {
  if (typeof systemDirectory !== 'string' || !/^[A-Za-z]:\\[^\\/:][^/:]*$/.test(systemDirectory)
    || win32.normalize(systemDirectory) !== systemDirectory) {
    throw new Error('nothing was started: SystemRoot is not a plain absolute path');
  }
  const program = win32.join(systemDirectory, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!fs.lstatSync(program, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('nothing was started: Windows PowerShell is not in the system directory');
  }
  return program;
}

/** Identities that may open an owner-only directory: the system itself, its administrators, its owner. */
const SYSTEM_IDENTITIES = [
  'S-1-5-18',     // SYSTEM
  'S-1-5-32-544', // Administrators
  'S-1-3-0',      // Creator Owner
  'S-1-3-4',      // Owner Rights
];

/**
 * The real owner and access rules of some directories. `creator` is the identity
 * Windows gives to whatever this process makes; for an administrator that can be
 * the group. Identities stay in memory: they name the machine's accounts.
 */
function security(paths) {
  const result = spawnSync(queryProgram(SYSTEM_DIRECTORY), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SECURITY_QUERY], {
    encoding: 'utf8',
    env: { ...process.env, AIGENTRY_QUERY_PATHS: paths.join('|') },
    timeout: 120_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.code ?? result.stderr.trim().split('\n')[0];
    throw new Error(`Windows did not answer for owner and access rules: ${reason}`);
  }
  const facts = { entries: [] };
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    const [key, ...values] = line.split(' ');
    if (key === 'owner') facts.entries.push({ owner: values[0], rules: [] });
    else if (key === 'rule') facts.entries.at(-1).rules.push(values.join(' '));
    else facts[key] = values[0];
  }
  assert.equal(facts.entries.length, paths.length, 'Windows must answer for every directory asked about');
  assert.ok(facts.user && facts.creator, 'Windows must say who this process is');
  return facts;
}

/** How many access rules let in somebody else. */
function outsiders({ user, creator }, { rules }) {
  const trusted = new Set([user, creator, ...SYSTEM_IDENTITIES]);
  return rules.map(rule => rule.split(' ')).filter(([kind, who]) => kind === 'Allow' && !trusted.has(who)).length;
}

function assertOwnerOnly(facts, entry, what) {
  assert.ok(entry.owner === facts.creator, `${what} must belong to the identity that made it`);
  assert.ok(entry.rules.length > 0, `${what} must have access rules to judge`);
  assert.equal(outsiders(facts, entry), 0, `${what} must be closed to other identities`);
}

/** `accepted`, or the code the host refused with. */
function answerOf(act) {
  try {
    act();
    return 'accepted';
  } catch (error) {
    return error.code;
  }
}

/** The checks one suite has to make, as `evidence unit id` -> count. */
function declaredFor(suite) {
  const table = fs.readFileSync(new URL('./windows-evidence.tsv', import.meta.url), 'utf8');
  const rows = table.split(/\r?\n/).slice(1).filter(Boolean).map(line => line.split('\t'));
  return Object.fromEntries(rows.filter(([owner]) => owner === suite)
    .map(([, evidence, unit, id, count]) => [`${evidence} ${unit} ${id}`, Number(count)]));
}

/**
 * The evidence ledger of one suite. `overModel` says which of its cases run the
 * captured code over the model; by default all do.
 */
export function windowsEvidence(suite, nodeTest, overModel = () => true) {
  if (!MODELLED) return { onWindows: false, test: nodeTest, modelled() {} };

  const seen = {};
  const mark = (evidence, unit, id) => {
    const key = `${evidence} ${unit} ${id}`;
    seen[key] = (seen[key] ?? 0) + 1;
  };
  /** A case that is counted once it has passed. */
  const counted = (evidence, act) => async (t) => {
    await act(t);
    mark(evidence, 'case', 'cases');
  };
  /**
   * Gives a case `check(id, act)`, which counts one check once it has passed. A
   * promise is refused: it would be counted before its outcome is known.
   */
  const checking = (evidence, act) => counted(evidence, t => act((id, check) => {
    if (typeof check()?.then === 'function') throw new TypeError(`${id}: a check must finish at once`);
    mark(evidence, 'check', id);
  }, t));

  const nativeCase = (title, act) => nodeTest(`WIN-NATIVE ${suite}: ${title}`, checking('native', act));
  const modelCase = (title, act) => nodeTest(`WIN-MODEL ${suite}: ${title} ${MODEL_MARK}`, checking('modelled', act));

  /**
   * What this host itself says about owner, access and flush. `root` gives the
   * suite's private directory, `made` one that the captured code created.
   */
  function platformCases({ root, made }) {
    nativeCase('the real owner of what this run makes', (native) => {
      const paths = [root(), made(), SYSTEM_DIRECTORY];
      native('no numeric owner', () => {
        assert.equal(process.getuid, undefined);
        assert.equal(fs.lstatSync(paths[0]).uid, fs.lstatSync(SYSTEM_DIRECTORY).uid,
          'Node gives our directory and the system directory one and the same owner');
      });
      for (const unsafe of UNSAFE_SYSTEM_DIRECTORIES) {
        assert.throws(() => queryProgram(unsafe), /nothing was started: SystemRoot/);
      }
      const facts = security(paths);
      const [run, store, system] = facts.entries;
      native('run root has its real owner', () => assert.ok(run.owner === facts.creator));
      native('store root has its real owner', () => assert.ok(store.owner === facts.creator));
      native('system directory has another owner', () => assert.ok(system.owner !== facts.creator));
    });

    nativeCase('a mode closes nothing, the access rules do', (native) => {
      const [closed, open, tightened] = ['0700', '0777', '0777-then-0700'].map(name => join(root(), `native-${name}`));
      fs.mkdirSync(closed, { mode: 0o700 });
      fs.mkdirSync(open, { mode: 0o777 });
      fs.mkdirSync(tightened, { mode: 0o777 });
      fs.chmodSync(tightened, 0o700);
      const bits = path => fs.lstatSync(path).mode & 0o7777;
      native('0700 is not kept', () => {
        assert.notEqual(bits(closed), 0o700);
        assert.equal(bits(closed), bits(open));
        assert.equal(bits(tightened), bits(open));
      });
      const facts = security([closed, open, tightened, root(), made(), SYSTEM_DIRECTORY]);
      const [ofClosed, ofOpen, ofTightened, run, store, system] = facts.entries;
      native('0700 sets no access rule', () => {
        assert.ok(isDeepStrictEqual(ofClosed.rules, ofOpen.rules), 'mkdir with 0700 changed the access rules');
        assert.ok(isDeepStrictEqual(ofTightened.rules, ofOpen.rules), 'chmod to 0700 changed the access rules');
      });
      native('run root is owner-only by its rules', () => assertOwnerOnly(facts, run, 'the run root'));
      native('store root is owner-only by its rules', () => assertOwnerOnly(facts, store, 'the store root'));
      native('system directory is open to others', () => assert.ok(outsiders(facts, system) > 0));
    });

    nativeCase('a directory flush is refused, a file flush is not', (native) => {
      const directory = join(root(), 'native-flush');
      fs.mkdirSync(directory);
      const handle = fs.openSync(directory, fs.constants.O_RDONLY);
      try {
        native('directory fchmod is refused', () =>
          assert.equal(answerOf(() => fs.fchmodSync(handle, 0o700)), 'EPERM'));
        native('directory fsync is refused', () =>
          assert.equal(answerOf(() => fs.fsyncSync(handle)), 'EPERM'));
      } finally {
        fs.closeSync(handle);
      }
      const file = fs.openSync(join(directory, 'entry'), 'wx');
      try {
        fs.writeFileSync(file, 'synthetic');
        native('file fsync is accepted', () => assert.equal(answerOf(() => fs.fsyncSync(file)), 'accepted'));
      } finally {
        fs.closeSync(file);
      }
    });
  }

  /**
   * What the host answered while the captured code made one receipt. The receipt
   * itself is no native evidence: it exists only because the model turned the
   * host's refusals into success. `prepare` opens the store and returns the act
   * that makes the receipt, so that only the flushes of that one change are judged.
   */
  function receiptCase(prepare) {
    nativeCase('the host refused every directory flush behind a receipt made over the model', async (native) => {
      const act = await prepare();
      const from = hostAnswers.length;
      const receipt = await act();
      const flushes = hostAnswers.slice(from).filter(({ operation }) => operation === 'fsync');
      const answers = directory => flushes.filter(flush => flush.directory === directory).map(({ answer }) => answer);
      assert.equal(receipt.durable, true, 'the captured code reports durable: true over the model');
      native('receipt without a directory flush', () => {
        // The staging directory before the rename, and the store directory after it.
        assert.deepEqual(answers(true), ['EPERM', 'EPERM']);
        assert.equal(flushes.at(-1).directory, true, 'the last flush before the receipt is the directory');
      });
      native('receipt with a file flush', () => assert.deepEqual(answers(false), ['accepted']));
    });
  }

  /** The last case of a suite: nothing declared is missing, and nothing undeclared ran. */
  function close() {
    nodeTest(`WIN-LEDGER ${suite}: every declared check ran, native and modelled counted apart`, (t) => {
      const declared = declaredFor(suite);
      const total = (evidence, unit) => Object.entries(seen)
        .filter(([key]) => key.startsWith(`${evidence} ${unit} `)).reduce((sum, [, count]) => sum + count, 0);
      const flushes = hostAnswers.filter(({ operation, directory }) => operation === 'fsync' && directory);
      const refused = flushes.filter(({ answer }) => answer !== 'accepted').length;
      t.diagnostic(`compat-windows-evidence ${JSON.stringify({
        schema: 1,
        suite,
        complete: isDeepStrictEqual(seen, declared),
        native: { cases: total('native', 'case'), checks: total('native', 'check') },
        modelled: { cases: total('modelled', 'case'), checks: total('modelled', 'check') },
        directoryFlushes: { refused, accepted: flushes.length - refused },
      })}`);
      assert.deepEqual(seen, declared);
    });
  }

  return {
    onWindows: true,
    /** `node:test`, with a mark and a count on every case that runs over the model. */
    test: (name, ...rest) => {
      if (!overModel(name)) return nodeTest(name, ...rest);
      const act = rest.pop();
      return nodeTest(`${name} ${MODEL_MARK}`, ...rest, counted('modelled', act));
    },
    /** Count an assertion that has just passed, and that on Windows only the model answered. */
    modelled: id => mark('modelled', 'check', id),
    /** Ask Windows, not the model, whether a directory is owner-only. */
    ownerOnly(id, path) {
      const facts = security([path]);
      assertOwnerOnly(facts, facts.entries[0], id);
      mark('native', 'check', id);
    },
    nativeCase,
    modelCase,
    platformCases,
    receiptCase,
    close,
  };
}
