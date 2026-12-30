#!/usr/bin/env node
// Asks an INSTALLED package the questions a new user asks first: which version is this, is
// there help, what is my status — and does the product reach the engine it ships.
//
//   check-install.mjs <npm prefix> <expected version>
//
// Every question goes through the command npm installed, on Windows too: a package whose
// aigentry.cmd does not start gives its user nothing, however good the script behind it is.
// The engine is asked through the package's own resolver. Running the file directly would
// pass for a package whose commands look for the engine somewhere else.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot, resolveInRepo } from '../../.github/ci/repo-path.mjs';
import { TARGETS, sha256 } from './assemble-engines.mjs';

const WINDOWS = process.platform === 'win32';

function check(ok, message) {
  if (!ok) throw new Error(message);
}

/** An npm prefix this run created: inside the checkout or the runner's temporary folder. */
export function existingPrefix(arg) {
  const found = resolveInRepo(arg, repoRoot(), { kind: 'directory', alsoAllow: process.env.RUNNER_TEMP });
  check(found.ok, found.reason);
  return found.path;
}

/** Runs the installed `aigentry` command. `args` are this repository's own words, never input. */
export function runInstalled(prefix, args, options = {}) {
  const command = path.join(prefix, WINDOWS ? 'aigentry.cmd' : path.join('bin', 'aigentry'));
  check(existsSync(command), `npm created no aigentry command at ${command}`);
  const settings = { encoding: 'utf8', timeout: 120_000, ...options };
  if (!WINDOWS) return spawnSync(command, args, settings);
  check(!/["%&|<>^!]/.test(command), `cmd.exe would read more than a path in ${command}`);
  // Node starts a .cmd file only through cmd.exe. The outer quotes belong to /s; the inner
  // ones keep a path with spaces in one piece.
  return spawnSync('cmd.exe', ['/d', '/s', '/c', `""${command}" ${args.join(' ')}"`],
    { ...settings, windowsVerbatimArguments: true });
}

function ask(prefix, args) {
  const run = runInstalled(prefix, args);
  check(run.status === 0,
    `aigentry ${args.join(' ')} exited ${run.status ?? run.signal ?? run.error?.code}: ${run.stderr}`);
  return run.stdout;
}

async function main([prefixArg, version]) {
  check(prefixArg && version, 'usage: check-install.mjs <npm prefix> <expected version>');
  const prefix = existingPrefix(prefixArg);
  const root = path.join(prefix, ...(WINDOWS ? [] : ['lib']), 'node_modules', '@dmsdc-ai', 'aigentry');

  check(ask(prefix, ['--version']).trim() === version, `the installed package is not ${version}`);
  check(ask(prefix, ['--help']).includes('aigentry'), 'help says nothing');
  // `status --json` answers 0 on a computer where nothing runs yet; the report says what is missing.
  const status = JSON.parse(ask(prefix, ['status', '--json']));
  check(status.schema === 'aigentry.status/v1' && status.version === version, 'status does not describe this version');

  const host = `${process.platform}-${process.arch}`;
  const target = TARGETS.find((t) => t.host === host);
  check(target, `no engine is published for ${host}`);
  const engine = path.join(root, 'runtime', 'engines', host, target.file);
  const index = JSON.parse(readFileSync(path.join(root, 'runtime', 'engines', 'index.json'), 'utf8'));
  const declared = index.engines.find((e) => e.path === `${host}/${target.file}`)?.sha256;
  check(sha256(readFileSync(engine)) === declared, `the installed ${host} engine is not the one its manifest declares`);

  const resolver = await import(pathToFileURL(path.join(root, 'modules', 'sync', 'engine-artifact.mjs')).href);
  const answer = await resolver.resolveEngine(root);
  check(answer.state === resolver.PRESENT,
    `the installed product cannot use its engine: ${answer.state}${answer.reason ? ` (${answer.reason})` : ''}`);
  check(realpathSync(answer.artifact.path) === realpathSync(engine) && answer.artifact.sha256 === declared,
    'the product resolved an engine other than the packaged one');

  console.log(`${host}: the aigentry command answers as ${version}, and its packaged engine answered a request`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::check-install: ${error.message}`);
    process.exitCode = 1;
  });
}
