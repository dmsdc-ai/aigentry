#!/usr/bin/env node
// Builds the root that runtime/compat/sdk/*.test.mjs read through AIGENTRY_SDK_FIXTURE: two consumer
// projects, each with its own node_modules of real published packages.
//
//   in CI     node .github/fixtures/sdk/stage.mjs <new root>
//   locally   node .github/fixtures/sdk/stage.mjs <new root> --from <folder with extracted packages>
//
// In CI every archive comes from the public registry and has to match its sha512 in pins.json before
// anything is read from it. There is no npm, so no install script can run: files are written, nothing
// else. Extracted packages have no digest to compare, so --from checks name and version only and is
// refused in CI.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { unpack, verify } from './archive.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY = 'https://registry.npmjs.org/';
const ATTEMPTS = 3;
const TIMEOUT_MS = 60_000;

function stop(why) {
  throw new Error(why);
}

const id = (pin) => `${pin.name}@${pin.version}`;

/** One archive, as it is. Only the transfer is repeated, never a failed digest check. */
async function download(pin) {
  if (!pin.tarball.startsWith(REGISTRY)) stop(`${id(pin)}: the address is not on ${REGISTRY}`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const answer = await fetch(pin.tarball, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!answer.ok) stop(`HTTP ${answer.status}`);
      return Buffer.from(await answer.arrayBuffer());
    } catch (error) {
      if (attempt === ATTEMPTS) stop(`${id(pin)}: no archive after ${ATTEMPTS} attempts: ${error.message}`);
      await wait(attempt * 1000);
    }
  }
}

/** Every package folder in <folder>, in its node_modules and in their scopes. */
function packageFolders(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => {
    const at = path.join(folder, e.name);
    if (fs.existsSync(path.join(at, 'package.json'))) return [at];
    return e.name === 'node_modules' || e.name.startsWith('@') ? packageFolders(at) : [];
  });
}

/** The files of an extracted package, without packages installed inside it. */
function readPackage(folder, base = '') {
  const files = new Map();
  for (const e of fs.readdirSync(path.join(folder, base), { withFileTypes: true })) {
    const at = base + e.name;
    if (at === 'node_modules') continue;
    if (e.isDirectory()) for (const [name, data] of readPackage(folder, `${at}/`)) files.set(name, data);
    else if (e.isFile()) files.set(at, fs.readFileSync(path.join(folder, at)));
    else stop(`neither a file nor a folder: ${path.join(folder, at)}`);
  }
  return files;
}

function fromFolder(pin, folders) {
  const same = folders.filter((folder) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
    return manifest.name === pin.name && manifest.version === pin.version;
  });
  if (same.length !== 1) stop(`${id(pin)}: found ${same.length} times in the local folder, expected once`);
  return readPackage(same[0]);
}

/** The place for the new root: nothing there yet, and no node_modules above it where Node would look too. */
function newRoot(given) {
  const parent = fs.realpathSync(path.dirname(path.resolve(given)));
  const root = path.join(parent, path.basename(path.resolve(given)));
  if (fs.existsSync(root)) stop(`${root} is there already; a fixture root is never reused`);
  for (let dir = parent; ; dir = path.dirname(dir)) {
    const above = path.join(dir, 'node_modules');
    if (fs.existsSync(above)) stop(`${above} would take part in the resolution; choose a root outside of it`);
    if (dir === path.dirname(dir)) return root;
  }
}

/** Every declared dependency is staged in the same project or named as not staged. */
function checkDependencies(pins, manifests) {
  for (const [project, names] of Object.entries(pins.projects)) {
    for (const name of names) {
      for (const needed of Object.keys(manifests.get(name).dependencies ?? {})) {
        if (names.includes(needed) || Object.hasOwn(pins.notStaged, needed)) continue;
        stop(`${project}: ${name} needs ${needed}, which has no pin`);
      }
    }
  }
}

async function main([rootArg, flag, folder, ...rest]) {
  const local = flag === '--from';
  if (!rootArg || rootArg.startsWith('-') || (flag !== undefined && !local) || (local && !folder) || rest.length > 0) {
    stop('usage: stage.mjs <new root> [--from <folder with extracted packages>]');
  }
  const inCi = process.env.CI === 'true';
  if (local && inCi) stop('--from is not for CI: extracted packages cannot be verified');
  if (!local && !inCi) stop('downloads are for CI only (CI=true); use --from <folder> for packages that are already here');

  const pins = JSON.parse(fs.readFileSync(path.join(HERE, 'pins.json'), 'utf8'));
  const root = newRoot(rootArg);
  const folders = local ? packageFolders(path.resolve(folder)) : [];

  // Everything is fetched and checked before the root exists, so a failure leaves no half-built root.
  const packages = new Map();
  const manifests = new Map();
  for (const pin of pins.packages) {
    let files;
    if (local) {
      files = fromFolder(pin, folders);
    } else {
      const archive = await download(pin);
      verify(archive, pin);
      files = unpack(archive);
    }
    const manifest = JSON.parse(files.get('package.json') ?? stop(`${id(pin)}: no package.json`));
    if (id(manifest) !== id(pin)) stop(`${id(pin)}: the package calls itself ${id(manifest)}`);
    packages.set(pin.name, files);
    manifests.set(pin.name, manifest);
  }
  checkDependencies(pins, manifests);

  const write = (at, data) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, data);
  };
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'scratch'), { mode: 0o700 });
  for (const [project, names] of Object.entries(pins.projects)) {
    const at = path.join(root, 'projects', project);
    for (const name of names) {
      for (const [file, data] of packages.get(name)) write(path.join(at, 'node_modules', name, file), data);
    }
    for (const file of ['package.json', 'anchor.mjs']) {
      write(path.join(at, file), fs.readFileSync(path.join(HERE, 'projects', project, file)));
    }
  }

  const how = local ? 'NOT VERIFIED, local folder, name and version only' : 'sha512 verified';
  for (const pin of pins.packages) console.log(`${id(pin)}  ${how}`);
  for (const [name, range] of Object.entries(pins.notStaged)) {
    console.log(`${name}@${range}  declared but not staged, no pin`);
  }
  console.log(`AIGENTRY_SDK_FIXTURE=${root}`);
  console.log(`AIGENTRY_SAFE_SCRATCH=${path.join(root, 'scratch')}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`sdk fixture not staged: ${error.message}`);
  process.exitCode = 1;
}
