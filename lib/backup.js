'use strict';

// `aigentry backup [--restore] SOURCE NEW_DIRECTORY --window TEXT --source-slots N --source-bytes N`
//
// The copy belongs to modules/recovery/backup.mjs. This verb checks its arguments, passes on
// what the operator stated, and reports the answer. It claims nothing on its own authority.
//
// A copy is only a backup if nothing writes to the store while it is taken, and only the
// person who stopped the writers can say so. `--window` is that statement. The two counts are
// what the store held when the window opened, recorded by the operator. This verb never fills
// in either one: a count read from SOURCE here would only compare SOURCE with itself.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { EXIT } = require('./registry');

const META_ROOT = path.resolve(__dirname, '..');
// Whole literal path.join() calls: the packaging test reads these paths statically.
const MODULE_URL = Object.freeze({
  recovery: pathToFileURL(path.join(META_ROOT, 'modules', 'recovery', 'backup.mjs')).href,
  engineArtifact: pathToFileURL(path.join(META_ROOT, 'modules', 'sync', 'engine-artifact.mjs')).href,
  backupState: pathToFileURL(path.join(META_ROOT, 'runtime', 'adapter', 'backup.mjs')).href
});

const USAGE = '  Usage: aigentry backup [--restore] SOURCE NEW_DIRECTORY'
  + ' --window TEXT --source-slots N --source-bytes N\n';

/** Option name to the key it sets. Each takes one value and may be given once. */
const VALUES = Object.freeze({
  '--window': 'window', '--source-slots': 'slots', '--source-bytes': 'bytes'
});

/** One printable line that does not start with a space or a dash. */
const WINDOW = /^(?![\s-])[^\p{C}]{1,200}$/u;
const COUNT = /^(?:0|[1-9][0-9]{0,15})$/;

/** The size limit the recovery module sets for the manifest of a backup. */
const MANIFEST_BYTES = 1024 * 1024;

/** @returns {{restore:boolean, operands:string[], window?:string, slots?:number, bytes?:number, usage?:string}} */
function parseBackupArgs(args) {
  const parsed = { restore: false, operands: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--restore') { parsed.restore = true; continue; }
    if (a === '--') continue;
    if (a === '') return { ...parsed, usage: 'an empty argument is not a directory' };
    if (!a.startsWith('-')) { parsed.operands.push(a); continue; }

    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    if (!Object.hasOwn(VALUES, name)) {
      // Named only when it looks like an option: anything else could be a path.
      return { ...parsed, usage: /^--?[A-Za-z][A-Za-z-]*$/.test(name) ? `unknown option ${name}` : 'unknown option' };
    }
    const key = VALUES[name];
    if (parsed[key] !== undefined) return { ...parsed, usage: `${name} was given more than once` };
    const value = eq === -1 ? args[++i] : a.slice(eq + 1);
    if (key === 'window') {
      if (value === undefined || !WINDOW.test(value)) {
        return { ...parsed, usage: `${name} needs one line of text, at most 200 characters` };
      }
      parsed.window = value;
    } else {
      if (value === undefined || !COUNT.test(value) || !Number.isSafeInteger(Number(value))) {
        return { ...parsed, usage: `${name} needs a whole number` };
      }
      parsed[key] = Number(value);
    }
  }
  return parsed;
}

/** An error's own words, cut at the first absolute path. A path can contain spaces, so nothing after it is kept. */
function reasonOf(error) {
  const text = String((error && error.message) || '')
    .split(/\b[A-Za-z]:[\\/]|(?<![\w.-])[\\/]/)[0]
    .replace(/[\s:,'"`(]+$/, '');
  return text || (error && error.code) || 'failed';
}

/** The manifest a backup carries. Read only, and never through a link. */
function readManifest(source) {
  const fd = fs.openSync(path.join(source, 'manifest'),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MANIFEST_BYTES) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

/** @returns {Promise<number>} exit code: 0 verified · 1 failed or refused · 2 usage · 7 a copy exists, unconfirmed */
async function run(rt, parsed) {
  const { restore, operands, usage, window, slots, bytes } = parseBackupArgs(parsed.rest);
  if (usage) {
    rt.err(`  aigentry backup: ${usage}\n${USAGE}`);
    return EXIT.USAGE;
  }
  const verb = restore ? 'restore' : 'backup';
  if (operands.length !== 2) {
    rt.err(`  aigentry backup: expected SOURCE and NEW_DIRECTORY\n${USAGE}`);
    return EXIT.USAGE;
  }
  const [source, dest] = operands.map((p) => path.resolve(p));
  const refuse = (reason) => {
    rt.err(`  aigentry ${verb}: ${reason} — nothing was copied\n`);
    return EXIT.FAILED;
  };

  // `throwIfNoEntry: false` covers an absent path only. lstat still throws when a directory
  // above the operand is not searchable, and its message would carry the path.
  const look = (p, what) => {
    try {
      return { stat: fs.lstatSync(p, { throwIfNoEntry: false }) };
    } catch (error) {
      return { refused: refuse(`${what} could not be examined (${(error && error.code) || 'lstat failed'})`) };
    }
  };
  const from = look(source, 'SOURCE');
  if (from.refused) return from.refused;
  if (!from.stat) {
    rt.err(`  aigentry ${verb}: SOURCE does not exist\n`);
    return EXIT.FAILED;
  }
  const to = look(dest, 'NEW_DIRECTORY');
  if (to.refused) return to.refused;
  if (to.stat) {
    rt.err(`  aigentry ${verb}: NEW_DIRECTORY already exists (it must be a new directory)\n`);
    return EXIT.FAILED;
  }

  let recovery;
  try {
    recovery = await import(MODULE_URL.recovery);
  } catch (error) {
    return refuse(`the recovery module could not be loaded (${(error && error.code) || 'import failed'})`);
  }
  if (typeof recovery[verb] !== 'function') {
    return refuse(`the recovery module does not export ${verb}()`);
  }

  // Everything above only reads. Nothing below runs without the operator's own statement.
  const missing = Object.entries({ '--window': window, '--source-slots': slots, '--source-bytes': bytes })
    .filter(([, value]) => value === undefined).map(([name]) => name);
  if (missing.length) {
    refuse(`${missing.join(', ')} required`);
    rt.err('  First stop everything that writes to, compacts or reclaims SOURCE. Then pass --window with a\n'
      + (restore
        ? '  name for that offline window, and the slot and byte counts you recorded for the original store\n'
          + '  when you opened the offline window its backup was taken in. Never copy them from the backup,\n'
          + '  its manifest or a receipt: that would only compare the backup with itself.\n'
          + '  The counts are checked. Whether the writers are stopped cannot be checked here.\n'
        : '  name for that offline window, and the slot and byte counts you recorded for SOURCE when it\n'
          + '  opened. The counts are checked. Whether the writers are stopped cannot be checked here.\n')
      + USAGE);
    return EXIT.FAILED;
  }
  const sourceState = { slots, bytes };

  // The recovery module compares the stated counts with the store for a backup, not for a
  // restore. There it holds the bytes to the backup's manifest, so the manifest is held to
  // the stated counts here, and the answer to the digest of that same manifest below.
  let manifest = null;
  if (restore) {
    try {
      manifest = readManifest(source);
    } catch (error) {
      return refuse(`SOURCE has no readable backup manifest (${(error && error.code) || 'not valid JSON'})`);
    }
    if (!manifest || manifest.slots !== slots || manifest.bytes !== bytes) {
      return refuse('the backup manifest in SOURCE does not state the --source-slots and --source-bytes given');
    }
  }

  let engine;
  try {
    const { resolveEngine } = await import(MODULE_URL.engineArtifact);
    engine = await resolveEngine(META_ROOT);
  } catch (error) {
    return refuse(`the engine could not be resolved (${(error && error.code) || 'resolve failed'})`);
  }
  if (engine.state !== 'absent' && engine.state !== 'present') {
    return refuse(`the local engine cannot be used (${engine.reason})`);
  }

  // Looks at the disk before saying what is there: a copy can be published and still fail.
  const unconfirmed = (reason) => {
    let present = true;
    try {
      present = Boolean(fs.lstatSync(dest, { throwIfNoEntry: false }));
    } catch { /* It cannot be ruled out, so it is reported as present. */ }
    rt.err(`  aigentry ${verb}: ${reason} — ${present
      ? 'NEW_DIRECTORY may hold a copy that nothing has confirmed; do not rely on it'
      : 'nothing was published'}\n`);
    return present ? EXIT.INCONCLUSIVE : EXIT.FAILED;
  };

  let answer;
  if (engine.state === 'absent') {
    try {
      answer = await recovery[verb](source, dest, { window, sourceState });
    } catch (error) {
      return unconfirmed(reasonOf(error));
    }
  } else {
    try {
      const { backupStore, restoreStore } = await import(MODULE_URL.backupState);
      const ask = restore ? restoreStore : backupStore;
      answer = await ask({
        source, destination: dest, intent: 'fresh', artifact: engine.artifact, window,
        // The adapter checks the counts for a backup and refuses them for a restore, where
        // they were already held to the manifest above.
        ...(restore ? {} : { sourceState })
      });
    } catch (error) {
      return unconfirmed(`the engine did not decide this operation (${(error && error.code) || 'failed'})`);
    }
  }
  if (!answer || answer.verified !== true) {
    const { state = 'not verified', reason } = answer || {};
    return unconfirmed(`${state}${reason ? ` (${reason})` : ''}`);
  }
  if (manifest && answer.digest !== manifest.digest) {
    return unconfirmed('SOURCE changed while it was being restored');
  }
  rt.out(`  aigentry ${verb}: modules/recovery/backup.mjs reported ${verb} complete\n`);
  // The record holds two counts and no digest, so success must not read as more than that.
  rt.err('  Only slot and byte counts were compared with your record, so a same-size change could go undetected.\n');
  return EXIT.OK;
}

module.exports = { parseBackupArgs, run };
