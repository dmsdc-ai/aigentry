'use strict';
// Contract for scripts/release-guard.mjs: what a ref is allowed to do.
// Naming and style follow main's own test/ suites (CommonJS, node:test, node:assert/strict),
// so main's `test` job (3 OS x 2 Node, node --test test/*.test.js) runs this file unchanged.
// No shell, no network, no fixture: the guard is a pure function plus a thin command line.
// The implementation is ESM, so it is reached through dynamic import() — available in
// CommonJS since Node 12 and therefore safe on main's 20.11.0 floor.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const GUARD = path.join(__dirname, '..', 'scripts', 'release-guard.mjs');
let decide;
let formatOutputs;
let run;

before(async () => {
  const mod = await import(pathToFileURL(GUARD).href);
  decide = mod.decide;
  formatOutputs = mod.formatOutputs;
  run = mod.run;
});

// Every content flag true: the happy shape each case below varies ONE thing from.
const CONTENT = Object.freeze({
  compatFixtures: true,
  journeys: true,
  entryRehomed: true,
  engineManifest: true,
});

const ask = (over) =>
  decide(
    Object.assign(
      {
        ref: 'refs/tags/v0.3.0-next.0',
        version: '0.3.0-next.0',
        distTag: 'next',
        content: Object.assign({}, CONTENT),
      },
      over
    )
  );

describe('release-guard: the happy path', () => {
  it('a tag that equals v + the package version publishes', () => {
    const d = ask({});
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'publish');
    assert.equal(d.version, '0.3.0-next.0');
    assert.equal(d.distTag, 'next');
    assert.equal(d.reason, '');
  });

  it('the decision is machine-readable as key=value lines', () => {
    const lines = formatOutputs(ask({})).split('\n');
    assert.ok(lines.includes('ok=true'));
    assert.ok(lines.includes('mode=publish'));
    assert.ok(lines.includes('version=0.3.0-next.0'));
    assert.ok(lines.includes('dist-tag=next'));
    assert.ok(lines.includes('reason='));
    for (const line of lines) assert.match(line, /^[a-z-]+=[^\n]*$/);
  });
});

describe('release-guard: a branch ref', () => {
  it('answers rehearsal and never publish', () => {
    const d = ask({ ref: 'refs/heads/feature/1384-v6-runtime' });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'rehearsal');
    assert.equal(d.reason, '');
  });

  it('is a rehearsal even when content flags are false: nothing is shipped', () => {
    const d = ask({
      ref: 'refs/heads/feature/1384-v6-runtime',
      content: Object.assign({}, CONTENT, { journeys: false }),
    });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'rehearsal');
  });

  it('a rehearsal never carries a dist-tag, so nothing downstream can publish on one', () => {
    assert.equal(ask({ ref: 'refs/heads/main' }).distTag, '');
  });
});

describe('release-guard: refusals', () => {
  // Each refusal: not ok, mode refuse, a NAMED reason, and the exit code the CLI uses.
  const refuses = (d, reason) => {
    assert.equal(d.ok, false, `expected a refusal, got ${JSON.stringify(d)}`);
    assert.equal(d.mode, 'refuse');
    assert.equal(d.reason, reason);
    assert.equal(d.exitCode, 1);
  };

  it('refuses a tag that differs from the package version', () => {
    refuses(ask({ ref: 'refs/tags/v0.3.0-next.1' }), 'tag-version-mismatch');
  });

  it('refuses a version that is not a prerelease', () => {
    refuses(ask({ ref: 'refs/tags/v0.3.0', version: '0.3.0' }), 'not-a-prerelease');
  });

  it('refuses dist-tag latest outright', () => {
    refuses(ask({ distTag: 'latest' }), 'dist-tag-not-next');
  });

  it('refuses any dist-tag that is not next', () => {
    refuses(ask({ distTag: 'beta' }), 'dist-tag-not-next');
  });

  it('refuses a tag when a content flag is false, and names which one', () => {
    for (const flag of Object.keys(CONTENT)) {
      const content = Object.assign({}, CONTENT);
      content[flag] = false;
      refuses(ask({ content }), `content-missing:${flag}`);
    }
  });

  it('refuses a malformed ref', () => {
    for (const ref of ['v0.3.0-next.0', 'refs/pull/7/merge', '', 'refs/tags/', 'refs/tags/0.3.0-next.0']) {
      refuses(ask({ ref }), 'malformed-ref');
    }
  });

  it('refuses a missing version rather than deriving one from the tag', () => {
    refuses(ask({ version: '' }), 'no-version');
  });
});

describe('release-guard: the command line', () => {
  // `run(argv)` is the whole command line minus process I/O, so the argument parsing is
  // covered without spawning anything: no shell, no child process, no network.
  const argv = (over) => [
    '--ref', over.ref || 'refs/tags/v0.3.0-next.0',
    '--version', 'version' in over ? over.version : '0.3.0-next.0',
    '--dist-tag', over.distTag || 'next',
    '--compat-fixtures', over.compatFixtures || 'true',
    '--journeys', over.journeys || 'true',
    '--entry-rehomed', over.entryRehomed || 'true',
    '--engine-manifest', over.engineManifest || 'true',
  ];

  it('prints key=value lines and exits 0 on the happy path', () => {
    const r = run(argv({}));
    assert.equal(r.code, 0);
    assert.ok(r.stdout.split('\n').includes('mode=publish'));
  });

  it('exits non-zero with the named reason on a refusal', () => {
    const r = run(argv({ distTag: 'latest' }));
    assert.equal(r.code, 1);
    assert.ok(r.stdout.split('\n').includes('reason=dist-tag-not-next'));
    assert.match(r.stderr, /dist-tag-not-next/);
  });

  it('treats any flag value that is not exactly true as false', () => {
    const r = run(argv({ journeys: 'yes' }));
    assert.equal(r.code, 1);
    assert.ok(r.stdout.split('\n').includes('reason=content-missing:journeys'));
  });

  it('refuses an unknown option instead of ignoring it', () => {
    const r = run(['--ref', 'refs/heads/x', '--publish-anyway']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /--publish-anyway/);
  });

  it('a branch ref needs no version and answers rehearsal', () => {
    const r = run(['--ref', 'refs/heads/feature/1384-v6-runtime']);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.split('\n').includes('mode=rehearsal'));
  });
});

describe('release-guard: a tag refuses while any content row is still awaiting', () => {
  // the revised detect design, last objection: a tag run cannot read another run's flags, so the
  // guard recomputes every flag from the checkout AND is told which rows
  // .github/ci/expected-content.tsv still calls `awaiting`. A tag published while a piece is
  // awaiting would ship a package whose own gates never ran.
  it('refuses a tag while a piece is awaiting, naming the piece', () => {
    const d = ask({ awaiting: ['engine-manifest'] });
    assert.equal(d.ok, false);
    assert.equal(d.mode, 'refuse');
    assert.equal(d.reason, 'content-awaiting:engine-manifest');
    assert.equal(d.exitCode, 1);
  });

  it('names every awaiting piece, not just the first', () => {
    const d = ask({ awaiting: ['journeys', 'engine-manifest'] });
    assert.equal(d.reason, 'content-awaiting:journeys,engine-manifest');
  });

  it('publishes when nothing is awaiting', () => {
    assert.equal(ask({ awaiting: [] }).mode, 'publish');
  });

  it('still REHEARSES on a branch while pieces are awaiting: nothing is shipped there', () => {
    const d = ask({ ref: 'refs/heads/feature/1384-v6-runtime', awaiting: ['journeys'] });
    assert.equal(d.ok, true);
    assert.equal(d.mode, 'rehearsal');
  });

  it('takes the awaiting list on the command line as the scanner prints it', () => {
    const r = run([
      '--ref', 'refs/tags/v0.3.0-next.0',
      '--version', '0.3.0-next.0',
      '--dist-tag', 'next',
      '--compat-fixtures', 'true', '--journeys', 'true',
      '--entry-rehomed', 'true', '--engine-manifest', 'true',
      '--awaiting', 'engine-manifest',
    ]);
    assert.equal(r.code, 1);
    assert.ok(r.stdout.split('\n').includes('reason=content-awaiting:engine-manifest'));
  });
});
