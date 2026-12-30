// What the release tools must refuse. release.yml runs this file before it trusts them.
// Synthetic and local: headers built in memory, one temporary tree, no network. The engine
// reader is the real one that ships, so the assembler and the reader cannot drift apart.
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { findPrivateNames } from '../../.github/ci/no-private-names.mjs';
import {
  GLIBC_FLOOR, READER, TARGETS, assemble, buildFolders, engineProblems, hostOf, readBuilds, sha256,
} from './assemble-engines.mjs';
import {
  ALLOWED_LINES, COLOURS, DEPENDENCIES, FILE_LIST, PUBLIC_VALUES, REVIEWED_PAGE, inspect, loadProblems, readFileList,
  readTarball,
} from './inspect-package.mjs';

/** The smallest header each host's loader would recognise, followed by `text`. */
function executable(host, text = '') {
  const head = Buffer.alloc(256);
  if (host === 'darwin-arm64') {
    head.writeUInt32LE(0xfeedfacf, 0);
    head.writeUInt32LE(0x0100000c, 4);
  } else if (host === 'win32-x64') {
    head.writeUInt16LE(0x5a4d, 0);
    head.writeUInt32LE(0x80, 0x3c);
    head.writeUInt32LE(0x4550, 0x80);
    head.writeUInt16LE(0x8664, 0x84);
  } else {
    head.writeUInt32BE(0x7f454c46, 0);
    head[4] = 2;
    head[5] = 1;
    head.writeUInt16LE(host === 'linux-x64' ? 0x3e : 0xb7, 18);
  }
  return Buffer.concat([head, Buffer.from(text)]);
}

function tarball(entries) {
  const blocks = entries.flatMap(({ name, body = '', mode = 0o644, type = '0' }) => {
    const bytes = Buffer.from(body);
    const head = Buffer.alloc(512);
    head.write(name, 0);
    head.write(mode.toString(8).padStart(7, '0'), 100);
    head.write(bytes.length.toString(8).padStart(11, '0'), 124);
    head.write(type, 156);
    return [head, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

// Joined here, so that this file does not itself hold the words it looks for.
const HOME = ['', 'Users', 'somebody'].join('/');
const LINUX_HOME = ['', 'home', 'somebody'].join('/');
const WINDOWS_HOME = ['C:', 'Users', 'somebody'].join('\\');
const LETTER_LABEL = ['A', '1'].join('');
const WORK_LABEL = ['w3', 'c'].join('');
const REVIEW_NOTE = ['(Rev', 'iew)'].join('');
const NUMBER_LABEL = ['item', '7'].join(' ');
const TASK_LABEL = ['task', '1000'].join(' ');
const NPM_TOKEN = `npm_${'a'.repeat(36)}`;

const trees = [];
after(() => trees.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const readerUrl = new URL(`../../${READER}`, import.meta.url);

function tree({ reader = true } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'release-tools-'));
  trees.push(root);
  const put = (name, body) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), body);
  };
  put('package.json', JSON.stringify({
    name: '@dmsdc-ai/aigentry', version: '0.0.0-next.0', bin: { aigentry: 'bin/aigentry.js' },
    publishConfig: { tag: 'next' }, dependencies: DEPENDENCIES,
  }));
  if (reader) put(READER, readFileSync(readerUrl));
  put('bin/aigentry.js', '');
  for (const name of ['commands', 'context', 'orchestrator', 'registry', 'resolve', 'telepty']) put(`lib/${name}.js`, '');
  put('runtime/adapter/cli.mjs', '');
  put('runtime/adapter/spare.mjs', '');
  for (const t of TARGETS) put(`downloads/release-engine-${t.host}/${t.file}`, executable(t.host));
  return { root, put, downloads: path.join(root, 'downloads') };
}

const goodBuilds = () => readBuilds(JSON.stringify(Object.fromEntries(
  TARGETS.map((t) => [t.host, `${sha256(executable(t.host))} image-1`])
)));
const options = (t, builds = goodBuilds()) =>
  ({ root: t.root, downloads: t.downloads, builds, toolchain: '1.0.0', builtAt: '2026-01-01T00:00:00Z' });

describe('an engine is what its name says', () => {
  it('reads the host out of each of the four headers', () => {
    for (const { host } of TARGETS) assert.equal(hostOf(executable(host)), host);
    assert.equal(hostOf(Buffer.alloc(256)), null);
  });

  it('refuses one host\'s engine under another name', () => {
    assert.match(engineProblems('linux-arm64', executable('linux-x64')).join(), /for linux-x64, not for linux-arm64/);
  });

  it('refuses a glibc need above the floor and accepts the floor itself', () => {
    assert.deepEqual(engineProblems('linux-x64', executable('linux-x64', `GLIBC_${GLIBC_FLOOR}\0`)), []);
    assert.match(engineProblems('linux-x64', executable('linux-x64', 'GLIBC_2.39\0')).join(), /above the declared floor/);
  });

  it('refuses a Windows engine that needs a Visual C++ library', () => {
    for (const dll of ['VCRUNTIME140.dll', 'VCRUNTIME140_1.dll', 'MSVCP140.dll', 'concrt140.dll']) {
      const problems = engineProblems('win32-x64', executable('win32-x64', `${dll}\0`)).join();
      assert.ok(problems.includes(`loads ${dll}`), dll);
    }
    assert.deepEqual(engineProblems('win32-x64', executable('win32-x64', 'KERNEL32.dll\0ntdll.dll\0')), []);
  });

  it('refuses a home directory in an engine, also in the middle of other text', () => {
    for (const folder of [HOME, LINUX_HOME, WINDOWS_HOME]) {
      const problems = engineProblems('win32-x64', executable('win32-x64', `lib.rs${folder}/.cargo/de.rs`));
      assert.deepEqual(problems, [`the engine holds a folder of the machine that built it: ${folder}`]);
    }
    assert.deepEqual(engineProblems('linux-x64', executable('linux-x64', 'lib.rscargo/registry/src/de.rs')), []);
  });

  it('refuses the exact folders of the build leg, with either slash', () => {
    const folders = buildFolders({ GITHUB_WORKSPACE: 'D:\\a\\work', RUNNER_TEMP: '/mnt/temp', HOME: '/' });
    assert.deepEqual(folders, ['D:/a/work', 'D:\\a\\work', '/mnt/temp', '\\mnt\\temp']);
    for (const folder of folders) {
      assert.match(engineProblems('linux-x64', executable('linux-x64', `${folder}/x.rs`), folders).join(), /folder of the machine/);
    }
    assert.deepEqual(engineProblems('linux-x64', executable('linux-x64', 'aigentry/x.rs'), folders), []);
  });
});

describe('assembling is all four engines or nothing', () => {
  it('refuses a build leg that published no digest', () => {
    assert.throws(() => readBuilds('{}'), /published no digest/);
  });

  it('refuses a tree without the engine reader', async () => {
    await assert.rejects(assemble(options(tree({ reader: false }))), /never found by the product/);
  });

  it('refuses bytes that changed after the build, and writes nothing', async () => {
    const t = tree();
    t.put(`downloads/release-engine-linux-arm64/aigentry-runtime`, executable('linux-arm64', 'changed'));
    await assert.rejects(assemble(options(t)), /not the file its build leg digested/);
    assert.equal(existsSync(path.join(t.root, 'runtime', 'engines')), false);
  });

  it('writes four engines, the manifest and the marker', async () => {
    const t = tree();
    const manifest = await assemble(options(t));
    assert.deepEqual(manifest.engines.map((e) => e.path).sort(), TARGETS.map((x) => `${x.host}/${x.file}`).sort());
    assert.ok(existsSync(path.join(t.root, 'runtime', 'PACKAGED')));
    if (process.platform !== 'win32') {
      assert.equal(statSync(path.join(t.root, 'runtime/engines/linux-x64/aigentry-runtime')).mode & 0o111, 0o111);
    }
  });

  it('is found by the shipped reader on each host, with the digest of the build', async () => {
    const { locateEngineSync } = await import(readerUrl.href);
    const t = tree();
    await assemble(options(t));
    for (const { platform, arch, host, file } of TARGETS) {
      const found = locateEngineSync(t.root, { platform, arch, glibc: GLIBC_FLOOR });
      assert.equal(found.layout, 'packaged', `${host}: ${found.reason}`);
      assert.equal(found.file, path.join(t.root, 'runtime', 'engines', host, file));
      assert.equal(found.sha256, sha256(readFileSync(found.file)));
    }
    assert.equal(locateEngineSync(t.root, { platform: 'linux', arch: 'x64', glibc: '2.31' }).layout, 'unsupported');
    assert.equal(locateEngineSync(t.root, { platform: 'darwin', arch: 'x64' }).layout, 'unsupported');
  });

  it('is refused by the shipped reader when the manifest or the marker was touched', async () => {
    const { locateEngineSync } = await import(readerUrl.href);
    const host = { platform: 'darwin', arch: 'arm64' };
    const t = tree();
    const manifest = await assemble(options(t));
    t.put('runtime/engines/index.json', JSON.stringify({ ...manifest, engines: manifest.engines.slice(1) }));
    assert.equal(locateEngineSync(t.root, host).reason, 'manifest_missing_host');
    t.put('runtime/engines/index.json', JSON.stringify(manifest));
    rmSync(path.join(t.root, 'runtime', 'PACKAGED'));
    assert.equal(locateEngineSync(t.root, host).reason, 'manifest_without_marker');
  });
});

describe('the tarball is judged by what is in it', () => {
  async function judged(change = () => {}, table, page) {
    const t = tree();
    await assemble(options(t));
    const names = ['package.json', READER, 'runtime/adapter/cli.mjs', 'runtime/PACKAGED', 'runtime/engines/index.json', 'bin/aigentry.js',
      ...['commands', 'context', 'orchestrator', 'registry', 'resolve', 'telepty'].map((n) => `lib/${n}.js`),
      ...TARGETS.map((x) => `runtime/engines/${x.host}/${x.file}`)];
    const files = new Map(names.map((name) => [name, { mode: 0o755, bytes: readFileSync(path.join(t.root, name)) }]));
    const built = /^runtime\/(PACKAGED|engines\/)/;
    const list = readFileList(['path\tcontent\tcolours', ...names.map((name) => `${name}\t${built.test(name) ? 'built' : 'tree'}\t-`)].join('\n'));
    change(files, t, list);
    return inspect(files, t.root, list, table, page);
  }
  const packed = async (change) => (await judged(change)).problems.join('\n');
  /** A file with this text in the tree and in the tarball. */
  const add = (name, text) => (files, t) => {
    t.put(name, text);
    files.set(name, { mode: 0o644, bytes: Buffer.from(text) });
  };

  it('accepts the package it is meant to accept', async () => {
    assert.equal(await packed(), '');
  });

  const refusals = [
    ['a missing engine', (f) => f.delete('runtime/engines/linux-x64/aigentry-runtime'), /linux-x64 engine is not packed/],
    ['a missing 0.2.0 file', (f) => f.delete('lib/resolve.js'), /shipped in 0\.2\.0/],
    ['a file that is not the one in the tree', (f) => { f.get('lib/resolve.js').bytes = Buffer.from('other'); }, /not the file in the tree/],
    ['a new file in a folder that ships', add('modules/sync/notes.md', 'x'), /notes\.md is packed and is not on the list/],
    ['a listed file that was not packed', (f, t, list) => list.set('lib/gone.js', { content: 'tree', colours: new Set() }), /gone\.js is on the list and is not packed/],
    ['a test, even a listed one', (f, t, list) => {
      add('lib/x.test.js', '')(f, t);
      list.set('lib/x.test.js', { content: 'tree', colours: new Set() });
    }, /x\.test\.js may not ship/],
    ['other bytes for a page reviewed by hash', (f, t, list) => {
      add('examples/page.html', 'changed')(f, t);
      list.set('examples/page.html', { content: sha256(Buffer.from('reviewed')), colours: new Set() });
    }, /page\.html is not the reviewed file/],
    ['an engine listed as a plain file', (f, t, list) => list.set('runtime/PACKAGED', { content: 'tree', colours: new Set() }), /wrong about whether the release run builds runtime\/PACKAGED/],
    ['a home directory in a packed engine', (f, t) => {
      const name = 'runtime/engines/linux-x64/aigentry-runtime';
      f.get(name).bytes = executable('linux-x64', HOME);
      t.put(name, f.get(name).bytes);
    }, /linux-x64 engine: the engine holds a folder of the machine/],
    ['an engine that is not executable', (f) => { f.get('runtime/engines/darwin-arm64/aigentry-runtime').mode = 0o644; }, /not executable/],
    ['an install script', (f) => {
      const pkg = JSON.parse(f.get('package.json').bytes);
      f.get('package.json').bytes = Buffer.from(JSON.stringify({ ...pkg, scripts: { postinstall: 'x' } }));
    }, /script "postinstall"/],
    ['another dependency', (f) => {
      const pkg = JSON.parse(f.get('package.json').bytes);
      f.get('package.json').bytes = Buffer.from(JSON.stringify({ ...pkg, dependencies: { ...DEPENDENCIES, other: '1' } }));
    }, /not the five reviewed ranges/],
  ];
  for (const [what, change, expected] of refusals) {
    it(`refuses ${what}`, async () => assert.match(await packed(change), expected));
  }

  it('names internal labels in packed text and leaves listed colours alone', async () => {
    const row = { ...COLOURS[0], file: 'lib/x.js' };
    const [colour] = row.values;
    const words = row.values.flatMap((value) => [value, value.slice(0, 4)]);
    const put = (...lines) => (f, t, list) => {
      add('lib/x.js', lines.join('\n'))(f, t);
      list.set('lib/x.js', { content: 'tree', colours: new Set(words) });
    };
    const { problems, names, known } = await judged(put(`  ${row.line}`, `see #${'99'}${'99'}`), [row]);
    assert.deepEqual(problems, []);
    assert.equal(names.length, 1);
    assert.match(names[0], /^lib\/x\.js:2: a tracker item/);
    assert.deepEqual(known, [`lib/x.js:1: ${row.line}`]);

    // The words above stand in a list made by hand. They allow nothing, with or without the line.
    const loose = await judged(put(`fill: ${colour}`, `  ${row.line}`));
    assert.deepEqual(loose.problems, []);
    assert.deepEqual(loose.names, [`lib/x.js:1: ${row.what} (${colour.slice(0, 4)})`,
      ...row.values.map((value) => `lib/x.js:2: ${row.what} (${value.slice(0, 4)})`)]);
    const moved = await judged(put(`  ${row.line}`, `fill: ${colour}`), [row]);
    assert.match(moved.problems.join('\n'), /^lib\/x\.js:2: #\d+ stands outside its allowed line$/);
    assert.equal(moved.names.length, row.values.length + 1);
    assert.deepEqual(moved.known, []);
  });

  it('names a work label and a review note, which the shared search does not know', async () => {
    const { names } = await judged((f, t, list) => {
      add('lib/x.js', `see ${WORK_LABEL}\n${REVIEW_NOTE}\nwww.w3.org (review it)`)(f, t);
      list.set('lib/x.js', { content: 'tree', colours: new Set() });
    });
    assert.deepEqual(names, [
      `lib/x.js:1: a work label (${WORK_LABEL})`,
      `lib/x.js:2: a review note (${REVIEW_NOTE})`,
    ]);
  });

  it('names a task number in plain words, and hides no allowed line for it', async () => {
    const [row] = PUBLIC_VALUES;
    const text = `${row.line}\n// ${TASK_LABEL}, ${TASK_LABEL.toUpperCase()}\n// task 12, multitask 1000, task: 1000, task force\n`;
    const { problems, names, known } = await judged((f, t, list) => {
      add(row.file, text)(f, t);
      list.set(row.file, { content: 'tree', colours: new Set() });
    }, [row]);
    assert.deepEqual(problems, []);
    assert.deepEqual(names, [
      `${row.file}:2: a task number (${TASK_LABEL})`,
      `${row.file}:2: a task number (${TASK_LABEL.toUpperCase()})`,
    ]);
    assert.deepEqual(known, [`${row.file}:1: ${row.line}`]);
  });

  describe('a page reviewed by hash is searched too', () => {
    const page = (text, uses, words = []) => judged((f, t, list) => {
      add('examples/page.html', text)(f, t);
      list.set('examples/page.html', { content: sha256(Buffer.from(text)), colours: new Set(words) });
    }, undefined, uses && { file: 'examples/page.html', sha256: sha256(Buffer.from(text)), uses });
    const filler = '0123456789 abcdefghijklmnopqrstuvwxyz';
    const plain = (text) => text;
    const stored = (text) => `data:;base64,${Buffer.from(`${text} ${filler}`).toString('base64')}`;
    const packedData = (text) => `data:;base64,${gzipSync(`${text} ${filler}`).toString('base64')}`;

    it('names each label once, until the row lists it', async () => {
      const text = `${LETTER_LABEL} and ${LETTER_LABEL}, ${NUMBER_LABEL}`;
      const both = [
        `examples/page.html: a finding label (${NUMBER_LABEL}), 1 time(s)`,
        `examples/page.html: a finding letter (${LETTER_LABEL}), 2 time(s)`,
      ];
      const { problems, names } = await page(text);
      assert.deepEqual(problems, []);
      assert.deepEqual(names.sort(), both);
      // Listed means counted, by its kind, for these bytes. A label is no kind to list, and a word
      // in a list made by hand allows nothing.
      const { what, values: [colour] } = COLOURS[0];
      const token = colour.slice(0, 4);
      const listed = await page(`${colour} and ${colour}`, [{ what, count: 2, token }]);
      assert.deepEqual({ problems: listed.problems, names: listed.names }, { problems: [], names: [] });
      assert.deepEqual(listed.known, [`examples/page.html: like ${what}, 1 token(s), 2 time(s)`]);
      const words = await page(text, undefined, [LETTER_LABEL, NUMBER_LABEL.replace(' ', '_')]);
      assert.deepEqual({ problems: words.problems, names: words.names.sort() }, { problems: [], names: both });
      const labels = await page(text, [
        { what: 'a finding letter', count: 2, token: LETTER_LABEL }, { what: 'a finding label', count: 1, token: NUMBER_LABEL },
      ]);
      assert.match(labels.problems.join('\n'), /^the review of examples\/page\.html is refused/);
      assert.deepEqual(labels.names.sort(), both);
    });

    it('reads no label out of a drawing or out of embedded data', async () => {
      const run = `${'QUJD'.repeat(16)}/${LETTER_LABEL}/${'QUJD'.repeat(4)}`;
      const text = `<path d="M1 2 ${LETTER_LABEL} 3 4Z"/> data:;base64,${run}`;
      assert.deepEqual(await page(text), { problems: [], names: [] });
    });

    it('finds a home directory and a key, also inside embedded data', async () => {
      for (const wrap of [plain, stored, packedData]) {
        const home = await page(wrap(`${LINUX_HOME}/x`));
        assert.deepEqual(home, { problems: [], names: [`examples/page.html: a home directory (${LINUX_HOME}), 1 time(s)`] });
        const key = await page(wrap(NPM_TOKEN), undefined, [NPM_TOKEN]);
        assert.deepEqual(key.problems, ['examples/page.html contains an npm token']);
        const { what, values: [colour] } = COLOURS[0];
        const beside = await page(`${colour} ${wrap(NPM_TOKEN)}`, [{ what, count: 1, token: colour.slice(0, 4) }]);
        assert.deepEqual(beside.problems, ['examples/page.html contains an npm token']);
      }
    });

    it('reads one run of several million characters', async () => {
      const text = `data:;base64,${'QUJD'.repeat(2_000_000)}`;
      assert.deepEqual(await page(text), { problems: [], names: [] });
    });

    describe('its review is a count for exactly these bytes', () => {
      const file = 'examples/page.html';
      const number = 'a tracker item';
      const note = REVIEWED_PAGE.uses.find(({ what }) => what === 'a review note');
      const [short] = COLOURS.find(({ count }) => count > 1).values;
      const long = COLOURS.find(({ values }) => values.length > 1).values[0];
      const text = `<style>a{color:${short}} b{color:${long}} c{color:${short}}</style><script>if${note.token}go()</script>`;
      const uses = [
        { what: number, count: 2, token: short },
        { what: number, count: 1, token: long.slice(0, 4) },
        { what: note.what, count: 1, token: note.token },
      ];
      const change = (at, part) => uses.map((use, i) => (i === at ? { ...use, ...part } : use));
      const tokens = uses.map(({ what, count, token }) => `${file}: ${what} (${token}), ${count} time(s)`);

      it('allows what it counted, and prints how much that was', async () => {
        assert.deepEqual(await page(text, uses), {
          problems: [],
          names: [],
          known: [`${file}: like ${number}, 2 token(s), 3 time(s)`, `${file}: like ${note.what}, 1 token(s), 1 time(s)`],
        });
        assert.deepEqual(await page(text), { problems: [], names: tokens });
      });

      for (const [how, body, review] of [
        ['one use more', `${text}<i style="color:${short}">`, uses],
        ['one use less', text.replace(short, 'red'), uses],
        ['a token that was not counted', `${text}#${'99'}${'99'}`, uses],
        ['a label', `${text}${LETTER_LABEL}`, uses],
        ['a task number', `${text}${TASK_LABEL}`, uses],
        ['a home directory', `${text}${LINUX_HOME}/x`, uses],
        ['a home directory in embedded data', `${text}${stored(`${LINUX_HOME}/x`)}`, uses],
        ['a count that is too high', text, change(0, { count: 3 })],
        ['a count that is too low', text, change(0, { count: 1 })],
        ['a counted token that is not there', text, [...uses, { what: number, count: 1, token: `#${'99'}${'99'}` }]],
        ['a longer number than the one that is there', text, change(1, { token: `${long.slice(0, 4)}0` })],
      ]) {
        it(`allows nothing with ${how}`, async () => {
          const { problems, names, known } = await page(body, review);
          assert.ok(problems.length > 0);
          assert.ok(problems.every((problem) => problem.includes('its review counted')), problems.join('\n'));
          assert.ok(names.length >= uses.length);
          assert.deepEqual(known, []);
        });
      }

      for (const [how, review] of [
        ['the wrong kind for a token', change(2, { what: number })],
        ['a kind of its own', change(0, { what: 'a colour' })],
        ['a label', [...uses, { what: 'a finding letter', count: 1, token: LETTER_LABEL }]],
        ['a home directory', [...uses, { what: 'a home directory', count: 1, token: LINUX_HOME }]],
        ['a key', [...uses, { what: 'an npm token', count: 1, token: NPM_TOKEN }]],
        ['a number that is no colour', change(0, { token: `#${'9'.repeat(9)}` })],
        ['a token twice', [...uses, uses[0]]],
        ['a count of 0', change(0, { count: 0 })],
        ['a count that is text', change(0, { count: '2' })],
      ]) {
        it(`is refused with ${how}`, async () => {
          const { problems, names, known } = await page(text, review);
          assert.equal(problems.length, 1);
          assert.match(problems[0], /^the review of examples\/page\.html is refused/);
          assert.deepEqual(names, tokens);
          assert.deepEqual(known, []);
        });
      }

      it('serves no other bytes, no other hash and no other file', async () => {
        const digest = sha256(Buffer.from(text));
        const review = { file, sha256: digest, uses };
        const listed = (name, content, body = text) => (f, t, list) => {
          add(name, body)(f, t);
          list.set(name, { content, colours: new Set() });
        };
        const changed = await judged(listed(file, digest, `${text}\n`), undefined, review);
        assert.deepEqual(changed.problems, [`${file} is not the reviewed file`]);
        assert.deepEqual(changed.names, tokens);
        assert.deepEqual(changed.known, []);
        const other = sha256(Buffer.from('other'));
        for (const place of [listed('examples/other.html', digest), listed(file, 'tree'), listed(file, other)]) {
          const { problems, names, known } = await judged(place, undefined, review);
          assert.match(problems.join('\n'), /^the review of examples\/page\.html is refused/);
          assert.ok(names.length >= uses.length);
          assert.deepEqual(known, []);
        }
      });

      it('is, for the page that ships, 170 colours and one condition', () => {
        assert.equal(REVIEWED_PAGE.file, 'examples/one-ui/Aigentry-One-UI-306.html');
        assert.equal(REVIEWED_PAGE.sha256, 'd63dbd178061c73f6d3ce9c8b8304fd56aeb1388e7f0055fa6e019b9a62ba1a4');
        const total = {};
        for (const { what, count } of REVIEWED_PAGE.uses) {
          total[what] ??= { tokens: 0, uses: 0 };
          total[what].tokens += 1;
          total[what].uses += count;
        }
        assert.deepEqual(total, { [number]: { tokens: 170, uses: 205 }, [note.what]: { tokens: 1, uses: 2 } });
        assert.equal(new Set(REVIEWED_PAGE.uses.map(({ token }) => token)).size, 171);
      });

      it('fits the page of this commit', async () => {
        const shipped = readFileSync(new URL(`../../${REVIEWED_PAGE.file}`, import.meta.url));
        const { problems, names, known } = await judged((f, t, list) => {
          add(REVIEWED_PAGE.file, shipped)(f, t);
          list.set(REVIEWED_PAGE.file, { content: REVIEWED_PAGE.sha256, colours: new Set() });
        }, undefined, REVIEWED_PAGE);
        assert.deepEqual({ problems, names }, { problems: [], names: [] });
        assert.equal(known.length, 2);
      });
    });
  });

  describe('an allowed line is allowed as it stands, and nothing else is', () => {
    // Every value below comes out of the table, so this file does not hold one itself.
    const rowsOf = (file) => ALLOWED_LINES.filter((row) => row.file === file);
    const put = (file, text, content = 'tree') => (f, t, list) => {
      add(file, text)(f, t);
      list.set(file, { content, colours: new Set() });
    };
    const all = (...changes) => (f, t, list) => changes.forEach((change) => change(f, t, list));
    const aboutLines = (problems) => problems.filter((problem) => problem.includes('allowed line'));

    it('holds two public values and the colours of three files, and no more', () => {
      assert.deepEqual(PUBLIC_VALUES.map(({ file, line, count }) => [file, line.split(':')[0], count]), [
        ['modules/path/report.mjs', 'section', 1],
        ['modules/recovery/backup.mjs', 'confirmation', 1],
      ]);
      const hits = {};
      for (const { file, count, values } of COLOURS) hits[file] = (hits[file] ?? 0) + count * values.length;
      assert.deepEqual(hits, {
        'apps/obsidian-plugin/main.js': 2, 'apps/obsidian-plugin/styles.css': 11, 'apps/web/index.html': 7,
      });
      assert.deepEqual(ALLOWED_LINES, [...PUBLIC_VALUES, ...COLOURS]);
    });

    it('fits the files of this commit, line for line', async () => {
      const files = [...new Set(ALLOWED_LINES.map(({ file }) => file))];
      const real = files.map((file) => put(file, readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')));
      const { problems, known } = await judged(all(...real), ALLOWED_LINES);
      assert.deepEqual(aboutLines(problems), []);
      assert.equal(known.length, ALLOWED_LINES.reduce((sum, { count }) => sum + count, 0));
    });

    it('changes nothing about the shared search, which reports every one of these lines', () => {
      for (const { line, what, values } of ALLOWED_LINES) {
        assert.deepEqual(findPrivateNames(line).map((hit) => hit.what), values.map(() => what), line);
      }
    });

    for (const row of PUBLIC_VALUES) {
      const { file, line, what, values: [value] } = row;
      const next = `${value[0]}${String(Number(value.slice(1)) + 1).padStart(2, '0')}`;
      const body = (...lines) => ['const answer = {', ...lines, '};', ''].join('\n');
      const sound = body(`  ${line}`);
      const hit = (at, token = value) => `${file}:${at}: ${what} (${token})`;

      it(`allows the line of ${file} and prints it`, async () => {
        assert.deepEqual(await judged(put(file, sound), [row]), { problems: [], names: [], known: [`${file}:2: ${line}`] });
      });

      it(`reports the line of ${file} without its row`, async () => {
        assert.deepEqual(await judged(put(file, sound), []), { problems: [], names: [hit(2)], known: [] });
        assert.deepEqual(await judged(put(file, sound)), { problems: [], names: [hit(2)] });
      });

      for (const [how, text, expected] of [
        ['the value in a comment too', `${sound}// ${value}\n`, [hit(2), hit(4)]],
        ['the line twice', body(`  ${line}`, `  ${line}`), [hit(2), hit(3)]],
        ['the line only in a comment', `/*\n  ${line}\n*/\n`, [hit(2)]],
        ['the line in a comment too', `${sound}/*\n  ${line}\n*/\n`, [hit(2), hit(5)]],
        ['the value under another key', body(`  other: '${value}',`), [hit(2)]],
        ['the value under a second key', body(`  ${line}`, `  other: '${value}',`), [hit(2), hit(3)]],
        ['a comment behind the line', body(`  ${line} // why`), [hit(2)]],
        ['a second label on the line', body(`  ${line} // ${LETTER_LABEL}`), [hit(2), hit(2, LETTER_LABEL)]],
        ['other quotes', body(`  ${line.replaceAll("'", '"')}`), [hit(2)]],
        ['no comma', body(`  ${line.slice(0, -1)}`), [hit(2)]],
        ['a space behind the line', body(`  ${line} `), [hit(2)]],
        ['the next value instead', body(`  ${line.replace(value, next)}`), [hit(2, next)]],
        ['no such line any more', body(), []],
      ]) {
        it(`refuses ${file} with ${how}`, async () => {
          const { problems, names, known } = await judged(put(file, text), [row]);
          assert.deepEqual(names, expected);
          assert.deepEqual(known, []);
          assert.ok(problems.length > 0);
          assert.deepEqual(aboutLines(problems), problems);
        });
      }

      it(`still reports what is new beside the line of ${file}`, async () => {
        const others = [next, `B${value.slice(1)}`, `${value[0]}${value.slice(2)}`];
        const { problems, names, known } = await judged(
          put(file, `${sound}// ${others.join(' ')}\n// ${NUMBER_LABEL} ${WORK_LABEL} ${REVIEW_NOTE}\n`), [row]
        );
        assert.deepEqual(problems, []);
        assert.equal(known.length, 1);
        assert.deepEqual(names, [
          ...others.map((token) => hit(4, token)),
          `${file}:5: a finding label (${NUMBER_LABEL})`,
          `${file}:5: a work label (${WORK_LABEL})`,
          `${file}:5: a review note (${REVIEW_NOTE})`,
        ]);
        const home = await judged(put(file, `${sound}// ${HOME}/x\n`), [row]);
        assert.deepEqual(home.problems, [`${file} contains a home directory`]);
      });
    }

    it('allows no line in another file', async () => {
      const [first, second] = PUBLIC_VALUES;
      const copied = await judged(all(put(first.file, first.line), put('lib/x.js', first.line)), [first]);
      assert.deepEqual(copied.names, [`lib/x.js:1: ${first.what} (${first.values[0]})`]);
      assert.deepEqual(copied.known, [`${first.file}:1: ${first.line}`]);
      const swapped = await judged(all(put(first.file, second.line), put(second.file, first.line)), PUBLIC_VALUES);
      assert.equal(swapped.names.length, 2);
      assert.equal(aboutLines(swapped.problems).length, 2);
      assert.deepEqual(swapped.known, []);
    });

    describe('colours', () => {
      const file = 'apps/obsidian-plugin/styles.css';
      const rows = rowsOf(file);
      const sheet = rows.flatMap(({ line, count }) => Array(count).fill(`  ${line}`)).join('\n');
      const uses = rows.reduce((sum, { count, values }) => sum + count * values.length, 0);
      const [short] = rows.find(({ count }) => count > 1).values;
      const [long] = rows.find(({ values }) => values.length > 1).values;

      it('are allowed where they stand', async () => {
        const { problems, names, known } = await judged(put(file, sheet), rows);
        assert.deepEqual({ problems, names }, { problems: [], names: [] });
        assert.equal(known.length, sheet.split('\n').length);
      });

      for (const [how, text, expected] of [
        ['a number like a short colour in a comment', `${sheet}\n/* see ${short} */`, uses + 1],
        ['a number like the start of a long colour', `${sheet}\n/* see ${long.slice(0, 4)} */`, uses + 1],
        ['a colour on another line', `${sheet}\n  fill: ${long};`, uses + 1],
        ['one use more', `${sheet}\n  ${rows[0].line}`, uses + 1],
        ['one use less', sheet.slice(sheet.indexOf('\n') + 1), uses - 1],
        ['another colour with the same start', sheet.replace(long, `${long.slice(0, -1)}8`), uses],
      ]) {
        it(`are all reported with ${how}`, async () => {
          const { problems, names, known } = await judged(put(file, text), rows);
          assert.equal(names.length, expected);
          assert.deepEqual(known, []);
          assert.ok(aboutLines(problems).length > 0);
        });
      }

      it('are reported in a file that has no row', async () => {
        const { names, known } = await judged(all(put(file, sheet), put('lib/x.css', rows[0].line)), rows);
        assert.deepEqual(names, [`lib/x.css:1: ${rows[0].what} (${short})`]);
        assert.equal(known.length, sheet.split('\n').length);
      });
    });

    describe('in a page, an HTML comment is a comment', () => {
      const file = 'apps/web/index.html';
      const rows = rowsOf(file);
      const lines = rows.flatMap(({ line, count }) => Array(count).fill(`  ${line}`)).join('\n');

      it('allows the lines beside a comment', async () => {
        const { problems, names, known } = await judged(put(file, `<!-- a page -->\n<style>\n${lines}\n</style>\n<!-- end -->`), rows);
        assert.deepEqual({ problems, names }, { problems: [], names: [] });
        assert.equal(known.length, rows.length);
      });

      for (const [how, text] of [
        ['all lines in one comment', `<!--\n${lines}\n-->`],
        ['one line in a comment', lines.replace(`  ${rows[0].line}`, (line) => `<!--\n${line}\n-->`)],
        ['a line in a comment too', `${lines}\n<!--\n  ${rows[0].line}\n-->`],
        ['a comment that never ends', `<!-- open\n${lines}`],
        ['a comment before a line', lines.replace(`  ${rows[0].line}`, (line) => `<!-- x -->${line}`)],
      ]) {
        it(`refuses ${how}`, async () => {
          const { problems, names, known } = await judged(put(file, text), rows);
          assert.ok(aboutLines(problems).length > 0);
          assert.ok(names.length >= rows.reduce((sum, { count, values }) => sum + count * values.length, 0));
          assert.deepEqual(known, []);
        });
      }

      it('reads no HTML comment into a script', async () => {
        const [row] = PUBLIC_VALUES;
        const { problems, known } = await judged(put(row.file, `const open = '<!--';\n${row.line}\n`), [row]);
        assert.deepEqual(problems, []);
        assert.deepEqual(known, [`${row.file}:2: ${row.line}`]);
      });
    });

    describe('one bad row, and the whole table allows nothing', () => {
      const [first, second] = PUBLIC_VALUES;
      const ink = COLOURS.find(({ values }) => values.length > 2);
      const [value] = first.values;
      for (const [how, good, bad] of [
        ['the kind of a colour for a public value', first, { what: ink.what }],
        ['a kind of its own', first, { what: 'a word' }],
        ['a comment as its line', first, { line: `// ${value}` }],
        ['a line with no such value', first, { line: 'section: null,' }],
        ['the value of another row', first, { values: second.values }],
        ['no value', first, { values: [] }],
        ['a count of 0', first, { count: 0 }],
        ['a count that is text', first, { count: '1' }],
        ['a pattern as its file', first, { file: 'modules/path/*.mjs' }],
        ['a file that is not on the list', first, { file: 'lib/unlisted.js' }],
        ['the start of a colour', ink, { values: ink.values.map((colour) => colour.slice(0, 4)) }],
        ['a colour with a wrong digit', ink, { values: [`${ink.values[0].slice(0, -1)}8`, ...ink.values.slice(1)] }],
        ['one colour of its line missing', ink, { values: ink.values.slice(1) }],
        ['a sentence with a number', ink, { line: `see ${COLOURS[1].values[0]}`, values: COLOURS[1].values }],
      ]) {
        it(`refuses ${how}`, async () => {
          const { problems, names, known } = await judged(put(good.file, good.line), [{ ...good, ...bad }]);
          assert.match(problems.join('\n'), /^the table of allowed lines is refused/);
          assert.equal(names.length, good.values.length);
          assert.deepEqual(known, []);
        });
      }

      it('refuses the same line twice, and a file that is no longer a tree row', async () => {
        const twice = await judged(put(first.file, first.line), [first, first]);
        assert.match(twice.problems.join('\n'), /in the table twice/);
        assert.deepEqual(twice.known, []);
        const hashed = await judged(put(first.file, first.line, sha256(Buffer.from(first.line))), [first]);
        assert.match(hashed.problems.join('\n'), /no tree row/);
        assert.deepEqual(hashed.known, []);
      });

      it('takes the good rows down with the bad one', async () => {
        const both = all(put(first.file, first.line), put(second.file, second.line));
        const { names, known } = await judged(both, [first, { ...second, count: 0 }]);
        assert.equal(names.length, 2);
        assert.deepEqual(known, []);
      });
    });
  });

  it('refuses a list that allows a word in a normal file, or gives one a hash', () => {
    const read = (name, content, words) => () => readFileList(`path\tcontent\tcolours\n${name}\t${content}\t${words}`);
    const hash = 'a'.repeat(64);
    for (const { file, values } of ALLOWED_LINES) {
      for (const word of values.flatMap((value) => [value, value.slice(0, 4)])) {
        assert.throws(read(file, 'tree', word), /no row may allow a word/);
        assert.throws(read(file, 'built', word), /no row may allow a word/);
      }
      assert.throws(read(file, hash, '-'), /may have a hash, and only the reviewed one/);
      assert.throws(read(file, REVIEWED_PAGE.sha256, '-'), /may have a hash, and only the reviewed one/);
    }
    const page = 'examples/one-ui/Aigentry-One-UI-306.html';
    for (const word of [LETTER_LABEL, ...REVIEWED_PAGE.uses.map(({ token }) => token)]) {
      assert.throws(read(page, REVIEWED_PAGE.sha256, word), /no row may allow a word/);
    }
    assert.throws(read(page, hash, '-'), /may have a hash, and only the reviewed one/);
    assert.equal(read(page, REVIEWED_PAGE.sha256, '-')().get(page).content, REVIEWED_PAGE.sha256);
    const committed = readFileList(readFileSync(new URL(`../../${FILE_LIST}`, import.meta.url), 'utf8'));
    assert.deepEqual([...committed].filter(([, { content }]) => /^[0-9a-f]{64}$/.test(content)).map(([name]) => name), [page]);
    for (const { file } of ALLOWED_LINES) assert.equal(committed.get(file)?.content, 'tree', file);
  });

  it('lists every file npm packs from the root without being asked', () => {
    const root = new URL('../../', import.meta.url);
    const list = readFileList(readFileSync(new URL(FILE_LIST, root), 'utf8'));
    const always = readdirSync(root).filter((name) => /^(readme|licen[cs]e|copying)(\..*)?$/i.test(name));
    assert.ok(always.includes('README.md'));
    assert.deepEqual([...always, 'package.json'].filter((name) => !list.has(name)), []);
  });

  it('refuses a list it cannot read, or that names a file twice', () => {
    assert.throws(() => readFileList('path\nlib/a.js'), /header/);
    assert.throws(() => readFileList('path\tcontent\tcolours\nlib/a.js\tmaybe\t-'), /unreadable row/);
    assert.throws(() => readFileList('path\tcontent\tcolours\na\ttree\t-\na\ttree\t-'), /listed twice/);
  });

  it('refuses code whose module or adapter was left behind', () => {
    const files = new Map([['lib/a.js', { mode: 0o644, bytes: Buffer.from(
      "require('./gone'); require('left-pad'); path.join(root, 'adapter', 'spare.mjs');"
    ) }]]);
    const problems = loadProblems(files, {}, ['spare.mjs']).join('\n');
    assert.match(problems, /loads \.\/gone/);
    assert.match(problems, /left-pad, which is no declared dependency/);
    assert.match(problems, /names runtime\/adapter\/spare\.mjs/);
  });

  it('refuses links, escaping paths and duplicates before reading further', () => {
    assert.equal(readTarball(tarball([{ name: 'package/a.js', body: 'x' }])).get('a.js').bytes.toString(), 'x');
    assert.throws(() => readTarball(tarball([{ name: 'package/a', type: '2' }])), /not a regular file/);
    assert.throws(() => readTarball(tarball([{ name: 'package/../a' }])), /unsafe path/);
    assert.throws(() => readTarball(tarball([{ name: 'package/a' }, { name: 'package/a' }])), /twice/);
  });
});
