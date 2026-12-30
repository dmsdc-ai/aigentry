// Which package roots the context and bound-session seams accept.
//
// Every form is asked under both platform names, so one host covers both rules.
// Those questions stop at the step right after the root check: the binding cannot
// be read, or no session adapter is bound. Only the last case uses a directory,
// and no engine is started anywhere.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertUnlinkedPath, enginePath } from './cli.mjs';
import { selectWorkContext } from './context.mjs';
import { readBoundSession } from './bound-session.mjs';
import { CONTEXT_VERSION } from '../../modules/knowledge/context.mjs';

const SHA256 = 'ab'.repeat(32);

const WINDOWS_ROOTS = [
  'C:\\pkg', 'c:\\pkg\\', 'C:/pkg', 'C:\\', 'Z:\\a\\b',
  'C:\\Program Files\\node modules\\#pkg', 'C:\\a.b\\c# d\\100%', 'C:\\사용자\\pkg',
];
const POSIX_ROOTS = ['/', '/pkg', '/a b/#pkg', '/a/../b', '/a:b/c. /d.', '//pkg'];
const NEVER = ['', '.', '..', 'pkg', './pkg', '../pkg', '~/pkg', 'file:///C:/pkg', ' /pkg', ' C:\\pkg',
  'C:', 'C:pkg', 'C:..\\pkg', 'C:.', '\\pkg', '\\\\server\\share\\pkg', '\\\\?\\C:\\pkg',
  '\\\\.\\C:\\pkg', '\\\\?\\UNC\\server\\share', '\\??\\C:\\pkg', '1:\\pkg', 'CC:\\pkg',
  undefined, null, 7, ['C:\\pkg'], { root: '/pkg' }];
const WINDOWS_REFUSES = [
  '/pkg', '//server/share/pkg', '//?/C:/pkg', '/C:/pkg',
  'C:\\pkg.\\x', 'C:\\pkg \\x', 'C:\\pkg.', 'C:\\pkg ', 'C:\\a\\..\\b', 'C:\\.\\a', 'C:/a/../b',
  'C:\\pkg:stream', 'C:\\pkg::$INDEX_ALLOCATION\\x', 'C:\\D:\\pkg',
];

/** Run `ask` while this process calls itself `platform`. */
async function as(platform, ask) {
  const own = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...own, value: platform });
  try {
    return await ask();
  } finally {
    Object.defineProperty(process, 'platform', own);
  }
}

const SEAMS = {
  context: {
    passed: 'authority_unavailable',
    ask: (metaRoot) => selectWorkContext({
      project: 'alpha', owner: 'u1', context: {}, approvals: {}, metaRoot, sha256: SHA256,
      binding: () => { throw new Error('no binding here'); },
    }).then(() => 'answered', (error) => error.code),
  },
  'bound session': {
    passed: 'session_adapter_unavailable',
    ask: (metaRoot) => readBoundSession({
      sessionId: 's1',
      expected: {
        task: 't1', attempt: 'a1', host: 'h1', machine: 'm1', session_id: 's1', generation: 1,
      },
      metaRoot,
      sha256: SHA256,
    }).then((answer) => answer.reason),
  },
};

for (const [name, { ask, passed }] of Object.entries(SEAMS)) {
  const check = async (platform, roots, wanted) => {
    for (const root of roots) {
      assert.equal(await as(platform, () => ask(root)), wanted, `${platform}: ${JSON.stringify(root)}`);
    }
  };

  test(`${name}: Windows takes a drive path from its root, and nothing else`, async () => {
    await check('win32', WINDOWS_ROOTS, passed);
    await check('win32', [...NEVER, ...WINDOWS_REFUSES], 'invalid_argument');
  });

  test(`${name}: other platforms take what starts with a slash, as before`, async () => {
    for (const platform of ['linux', 'darwin']) {
      await check(platform, POSIX_ROOTS, passed);
      await check(platform, [...NEVER, ...WINDOWS_ROOTS], 'invalid_argument');
    }
  });

  test(`${name}: the running host's own paths are accepted`, async () => {
    assert.equal(await ask(path.resolve('a package', '#1')), passed);
    assert.equal(await ask(os.tmpdir()), passed);
  });
}

test('a root with spaces and # leads to its own engine, whose digest still decides', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'package-root-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'a package #1');
  const file = enginePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'never started\n');
  assert.equal(await assertUnlinkedPath(root), file);

  const identity = { project: 'alpha', owner: 'u1' };
  await assert.rejects(selectWorkContext({
    ...identity,
    context: {
      version: CONTEXT_VERSION,
      project: 'alpha',
      decisions: [{
        id: 'd0001', revision: 1, date: '2026-12-20', project: 'alpha', source: 'plan-v2',
        summary: '저장소 분할을 승인한다',
      }],
    },
    approvals: {
      d0001: {
        ...identity, required: true, estimatedTokens: 40, generation: 2, revoked: false,
        visibility: 'permitted',
      },
    },
    binding: () => ({ ...identity, generation: 2 }),
    metaRoot: root,
    sha256: SHA256,
  }), { code: 'engine_digest_mismatch' });
});
