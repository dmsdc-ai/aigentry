#!/usr/bin/env node
// What a ref may do: rehearse, publish, or nothing. One pure function plus a thin command
// line, no dependency, Node 20.11 compatible (nothing newer than that floor is used).
//
// The version is read from package.json by the CALLER and passed in; it is never derived
// from the tag. A tag can name a version the tree does not build, so the tag only has to
// AGREE with the manifest (the pattern this takes from the sibling repository's release
// workflow). The workflow that calls this script arrives with revision 7; the script and its
// cases land here first because test/release-guard.test.js is inside main's test/*.test.js
// glob and runs with main's own suites from this commit on.
//
// Refusals are NAMED. Every one of them is a closed token, so a workflow can branch on
// `reason=` without parsing English, and a new refusal cannot arrive as an unknown string.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const TAG_PREFIX = 'refs/tags/';
const BRANCH_PREFIX = 'refs/heads/';
// The one dist-tag a prerelease of this package may take. `latest` is never moved: the
// plan fixes 0.2.0 as latest and this guard is what keeps it there.
const ALLOWED_DIST_TAG = 'next';
// Every content flag a TAG requires, in the order they are reported. The names are the
// decision's own vocabulary; the command line and the workflow map onto them.
const CONTENT_FLAGS = ['compatFixtures', 'journeys', 'entryRehomed', 'engineManifest'];

const refuse = (reason) => ({
  ok: false,
  mode: 'refuse',
  version: '',
  distTag: '',
  reason,
  exitCode: 1,
});

export function decide(input) {
  const ref = String((input && input.ref) || '');
  const version = String((input && input.version) || '');
  const distTag = String((input && input.distTag) || '');
  const content = (input && input.content) || {};

  // A branch publishes nothing, so it is answered before any version or content question:
  // a rehearsal on a tree whose content has not landed is still a useful rehearsal.
  if (ref.startsWith(BRANCH_PREFIX) && ref.length > BRANCH_PREFIX.length) {
    return { ok: true, mode: 'rehearsal', version, distTag: '', reason: '', exitCode: 0 };
  }
  // Anything that is not a `v`-prefixed tag ref or a branch ref names nothing this guard
  // governs — a bare tag name, a pull-request merge ref, an empty ref, a tag without the
  // `v` prefix. None of them is read as a release.
  if (!ref.startsWith(TAG_PREFIX)) return refuse('malformed-ref');
  const tag = ref.slice(TAG_PREFIX.length);
  if (!/^v[0-9]/.test(tag)) return refuse('malformed-ref');

  if (!version) return refuse('no-version');
  if (tag !== `v${version}`) return refuse('tag-version-mismatch');
  // A prerelease is a version with a hyphen part (semver 9). The plan admits prereleases
  // only, so 0.3.0 is refused here even though it is a perfectly good version.
  if (!version.includes('-')) return refuse('not-a-prerelease');
  if (distTag !== ALLOWED_DIST_TAG) return refuse('dist-tag-not-next');
  // the revised detect design: a tag run cannot read another run's flags, so the guard job (it
  // arrives with revision 7)
  // RECOMPUTES every flag from the checkout and is also told which rows
  // .github/ci/expected-content.tsv still calls `awaiting`. Publishing while a piece is
  // awaiting would ship a package whose own gates were skipped, so a tag refuses — by name,
  // and naming every awaiting piece rather than only the first.
  const awaiting = (input && input.awaiting) || [];
  if (awaiting.length) return refuse(`content-awaiting:${awaiting.join(',')}`);
  for (const flag of CONTENT_FLAGS) {
    if (content[flag] !== true) return refuse(`content-missing:${flag}`);
  }
  return { ok: true, mode: 'publish', version, distTag, reason: '', exitCode: 0 };
}

// $GITHUB_OUTPUT lines. Values are closed tokens — a version, a dist-tag, a reason from the
// list above — so none of them can carry a newline and forge a second output key.
export function formatOutputs(d) {
  return [
    `ok=${d.ok}`,
    `mode=${d.mode}`,
    `version=${d.version}`,
    `dist-tag=${d.distTag}`,
    `reason=${d.reason}`,
  ].join('\n');
}

// --option value only. Each option maps to one field; an unknown option is exit 2 rather
// than an ignored argument, because an ignored `--dist-tag` would be a silent `latest`.
const OPTIONS = {
  '--ref': 'ref',
  '--version': 'version',
  '--dist-tag': 'distTag',
  '--compat-fixtures': 'compatFixtures',
  '--journeys': 'journeys',
  '--entry-rehomed': 'entryRehomed',
  '--engine-manifest': 'engineManifest',
  // A comma-separated list, exactly as `content-gate.mjs awaiting` prints the piece names.
  '--awaiting': 'awaiting',
};

// `run` is the whole command line minus process I/O, so it is testable without spawning
// anything. Nothing here reads the filesystem, the environment or the network.
export function run(argv) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 2) {
    const field = OPTIONS[argv[i]];
    if (!field) {
      return { code: 2, stdout: '', stderr: `release-guard: unknown option ${argv[i]}\n` };
    }
    if (i + 1 >= argv.length) {
      return { code: 2, stdout: '', stderr: `release-guard: ${argv[i]} needs a value\n` };
    }
    raw[field] = argv[i + 1];
  }
  const content = {};
  // Exactly the string `true` is true. Anything else — `yes`, `1`, an empty string, an
  // absent flag — is false, so a step that failed to compute a flag cannot publish on it.
  for (const flag of CONTENT_FLAGS) content[flag] = raw[flag] === 'true';
  const awaiting = (raw.awaiting || '').split(',').map((p) => p.trim()).filter(Boolean);
  const d = decide({ ref: raw.ref, version: raw.version, distTag: raw.distTag, content, awaiting });
  return {
    code: d.exitCode,
    stdout: formatOutputs(d) + '\n',
    stderr: d.ok ? '' : `release-guard: refusing ${raw.ref || '(no ref)'}: ${d.reason}\n`,
  };
}

// The process wrapper, and the only part that touches process state. `GITHUB_OUTPUT` is
// appended to when GitHub set it; the same lines always go to stdout as well, so a local
// run shows the decision too.
// pathToFileURL, not a hand-built `file://` string: on Windows a drive letter and
// backslashes would never compare equal to import.meta.url, and the command line would
// then silently do nothing on one of the three systems this has to work on.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = run(process.argv.slice(2));
  process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (process.env.GITHUB_OUTPUT && result.stdout) {
    appendFileSync(process.env.GITHUB_OUTPUT, result.stdout);
  }
  process.exit(result.code);
}
