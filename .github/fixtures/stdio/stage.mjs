#!/usr/bin/env node
// Builds the root that one case of runtime/compat/stdio/mcp-stdio.test.mjs, "cached dependency versions
// differ from package.json declarations", reads through AIGENTRY_STDIO_METADATA_FIXTURE. The root holds
// three package.json files and nothing else: the one of the published telepty package and those of two of
// its dependencies in the recorded versions, each where an install puts it.
//
//   in CI     node .github/fixtures/stdio/stage.mjs <new root>
//   locally   node .github/fixtures/stdio/stage.mjs <new root> --from <installed telepty root>
//
// There is no code in the root, so no server can run from it. It is not a value for AIGENTRY_STDIO_FIXTURE.
// It has to be outside this checkout, because the telepty files are withheld from the repository.
//
// In CI every archive comes from the public registry and has to match its sha512 in pins.json before
// anything is read from it. There is no npm, so no install script can run. Installed packages have no
// digest to compare, so --from checks name and version only and is refused in CI. It downloads nothing.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { unpack, verify } from '../sdk/archive.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT = path.resolve(HERE, '../../..');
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

/** The package.json of a pinned archive. The whole archive has to match its digest before it is opened. */
async function fromRegistry(pin) {
  const archive = await download(pin);
  verify(archive, pin);
  const files = unpack(archive);
  // A bundled package could take the place of a pinned one.
  const bundled = [...files.keys()].find((file) => file.startsWith('node_modules/'));
  if (bundled) stop(`${id(pin)}: brings its own ${bundled}`);
  return files.get('package.json') ?? stop(`${id(pin)}: no package.json`);
}

/** The package.json of an installed package. No other file is read, and links are refused. */
function fromFolder(folder) {
  const file = path.join(folder, 'package.json');
  if (fs.realpathSync(file) !== file) stop(`reached through a link: ${file}`);
  if (!fs.statSync(file).isFile()) stop(`not a file: ${file}`);
  return fs.readFileSync(file);
}

/**
 * The new root as a real path. Refused: a name that is taken, even by a dead link, a folder that is not
 * there, and any place inside this checkout. Folders are compared by what they are on disk, not by name,
 * so a link or another spelling of the checkout is found too.
 */
function newRoot(arg) {
  const wanted = path.resolve(arg);
  let parent;
  try {
    parent = fs.realpathSync.native(path.dirname(wanted));
  } catch (error) {
    stop(`the folder that would hold ${wanted} cannot be used (${error.code})`);
  }
  const root = path.join(parent, path.basename(wanted));
  if (fs.lstatSync(root, { throwIfNoEntry: false })) stop(`${root} is there already; a fixture root is never reused`);

  const checkout = fs.statSync(CHECKOUT, { bigint: true });
  for (let folder = parent; ; folder = path.dirname(folder)) {
    const { dev, ino } = fs.statSync(folder, { bigint: true });
    if (dev === checkout.dev && ino === checkout.ino) stop(`${root} is inside this checkout; the telepty files stay out of it`);
    if (folder === path.dirname(folder)) return root;
  }
}

/** All files or none: they are written beside the root, and the finished folder gets its name last. */
function publish(root, manifests) {
  const partial = fs.mkdtempSync(`${root}.partial-`);
  try {
    for (const [place, data] of manifests) {
      const file = path.join(partial, place, 'package.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: 'wx' });
      if (!fs.readFileSync(file).equals(data)) stop(`${file} was not written completely`);
    }
    fs.renameSync(partial, root);
  } catch (error) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

async function main([rootArg, flag, folder, ...rest]) {
  const local = flag === '--from';
  if (!rootArg || rootArg.startsWith('-') || (flag !== undefined && !local) || (local && !folder) || rest.length > 0) {
    stop('usage: stage.mjs <new root> [--from <installed telepty root>]');
  }
  const inCi = process.env.CI === 'true';
  if (local && inCi) stop('--from is not for CI: installed packages cannot be verified');
  if (!local && !inCi) stop('downloads are for CI only (CI=true); use --from <folder> for a root that is already here');

  const pins = JSON.parse(fs.readFileSync(path.join(HERE, 'pins.json'), 'utf8'));
  const root = newRoot(rootArg);
  const source = local ? fs.realpathSync(folder) : null;

  // Everything is fetched and checked before anything is written. Only package.json is kept.
  const manifests = new Map();
  for (const pin of pins.packages) {
    const place = pin.name === pins.root ? '' : path.join('node_modules', pin.name);
    const data = local ? fromFolder(path.join(source, place)) : await fromRegistry(pin);
    const manifest = JSON.parse(data);
    if (id(manifest) !== id(pin)) stop(`${id(pin)}: the package calls itself ${id(manifest)}`);
    manifests.set(place, data);
  }

  // A download takes time, so the place is checked again right before the first write.
  if (newRoot(rootArg) !== root) stop(`${root} moved while the packages were checked`);
  publish(root, manifests);

  const how = local ? 'NOT VERIFIED, local folder, name and version only' : 'sha512 verified';
  for (const pin of pins.packages) console.log(`${id(pin)}  ${how}`);
  console.log('three package.json files, no code: no server, connection or fresh install was checked');
  console.log(`AIGENTRY_STDIO_METADATA_FIXTURE=${root}`);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`stdio metadata fixture not staged: ${error.message}`);
  process.exitCode = 1;
}
