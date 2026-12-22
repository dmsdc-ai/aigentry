'use strict';

// Aigentry compatibility contract — read-only preflight for @dmsdc-ai/aigentry 0.1.1.
//
// Hard boundaries of this module (asserted in every report it produces):
//   * Node >= 18 builtins only (fs, path). No dependency, no `require` of a component.
//   * No network: nothing here opens a socket or resolves a host.
//   * No spawning: `child_process` is never required, so no `command -v`, no `npm`, no CLI.
//   * No lifecycle and no mutation: nothing is installed, updated, started or restarted,
//     and no dependency range is ever rewritten.
//   * A version read from a package.json is a *declaration of what is on disk*. It is not
//     evidence that an install or update succeeded and not evidence that a component works.
//     No function here ever returns such a claim.

const fs = require('fs');
const path = require('path');

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MANIFEST_SCHEMA = 'aigentry.components/v1';
const REPORT_SCHEMA = 'aigentry.compat/v1';

/** Verdict exit codes. 7 = inconclusive: never collapsed into "ok". */
const EXIT = Object.freeze({ OK: 0, BLOCKED: 1, INCONCLUSIVE: 7 });

/** Worst-first precedence used to fold several copies of one component into one state. */
const STATE_RANK = Object.freeze({
  missing: 0, incompatible: 1, unknown: 2, skew: 3, ok: 4, unavailable: 5
});

// ── semver subset (declared ranges of this package only) ─────────────────────

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** @returns {{major:number,minor:number,patch:number,prerelease:string|null}|null} */
function parseVersion(value) {
  const m = VERSION_RE.exec(String(value == null ? '' : value).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], prerelease: m[4] || null };
}

function compareCore(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/** Upper bound (exclusive) of `^x.y.z`, following npm's zero-major rules. */
function caretCeiling(v) {
  if (v.major > 0) return { major: v.major + 1, minor: 0, patch: 0, prerelease: null };
  if (v.minor > 0) return { major: 0, minor: v.minor + 1, patch: 0, prerelease: null };
  return { major: 0, minor: 0, patch: v.patch + 1, prerelease: null };
}

function tildeCeiling(v) {
  return { major: v.major, minor: v.minor + 1, patch: 0, prerelease: null };
}

/**
 * One comparator against one version.
 * @returns {boolean|null} null = this comparator is not expressible in the supported subset.
 */
function matchComparator(version, comparator) {
  const token = comparator.trim();
  if (!token || token === '*' || token === 'x' || token === 'latest') return true;
  const m = /^(\^|~|>=|<=|>|<|=)?\s*v?(.+)$/.exec(token);
  if (!m) return null;
  const op = m[1] || '=';
  const target = parseVersion(m[2]);
  if (!target) return null;
  // A prerelease on either side is deliberately not inferred: only an exact string match counts.
  if (version.prerelease || target.prerelease) {
    if (op === '=' || op === '^' || op === '~') {
      return compareCore(version, target) === 0 && version.prerelease === target.prerelease ? true : null;
    }
    return null;
  }
  const c = compareCore(version, target);
  switch (op) {
    case '=': return c === 0;
    case '>': return c > 0;
    case '>=': return c >= 0;
    case '<': return c < 0;
    case '<=': return c <= 0;
    case '^': return c >= 0 && compareCore(version, caretCeiling(target)) < 0;
    case '~': return c >= 0 && compareCore(version, tildeCeiling(target)) < 0;
    default: return null;
  }
}

/**
 * Does `version` satisfy `range`? Supports `*`, exact, `^`, `~`, comparators, space-separated
 * conjunction and `||` alternation — the whole syntax used by this package's declared ranges.
 * A partial version inside a comparator (`>=18`) stays undecidable here on purpose; the
 * engines-only widening lives in `satisfiesEngine` below and is not inherited by this subset.
 * @returns {boolean|null} null = undecidable here (unparseable version or unsupported syntax).
 *                         Callers must surface null as `unknown`, never as pass or fail.
 */
function satisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return null;
  if (range == null || range === '' || range === '*') return true;
  let sawUndecidable = false;
  for (const alternative of String(range).split('||')) {
    const comparators = alternative.trim().split(/\s+/).filter(Boolean);
    if (!comparators.length) continue;
    let all = true;
    for (const comparator of comparators) {
      const r = matchComparator(v, comparator);
      if (r === null) { sawUndecidable = true; all = false; break; }
      if (r === false) { all = false; break; }
    }
    if (all) return true;
  }
  return sawUndecidable ? null : false;
}

// ── engine range (engines.node only) ─────────────────────────────────────────

/**
 * A `>=N` minimum written as a bare major, optionally separated from the operator
 * by whitespace (`>= 18`). The minimum must be an exact nonnegative integer:
 * no leading zeros (`>=018`), no trailing dot (`>=18.`), no partial line (`>=18.1`, `>=18.x`)
 * and no sign. Anything else is left undecidable rather than guessed.
 */
const ENGINE_MINIMUM_RE = /(^|\s)>=\s*v?(0|[1-9]\d*)(?=\s|$)/g;

/**
 * Rewrite only the `>=N` comparators of an engine range to the equivalent `>=N.0.0`, leaving
 * every other comparator exactly as declared. Zero-filling the minor and the patch is what
 * `engines: { node: '>=18' }` means, and the rewrite is confined to this function: no declared
 * dependency range is changed and the general `satisfies` subset is untouched.
 * @returns {string|null|undefined} the range with bare-major minimums expanded.
 */
function expandEngineRange(range) {
  if (range == null) return range;
  return String(range)
    .split('||')
    .map((alternative) => alternative
      .trim()
      .replace(ENGINE_MINIMUM_RE, (_match, lead, major) => `${lead}>=${major}.0.0`)
      .split(/\s+/)
      .filter(Boolean)
      .join(' '))
    .join(' || ');
}

/**
 * Does a runtime version satisfy an `engines`-style range? The supported subset is the one
 * `satisfies` implements plus a bare-major minimum (`>=18`). Only a valid stable version can
 * be decided: an unparseable version and a prerelease runtime both stay null (unknown), so a
 * nightly or rc build is never silently passed and never failed.
 * @returns {boolean|null} null = undecidable; callers surface it as `unknown`.
 */
function satisfiesEngine(version, range) {
  const v = parseVersion(version);
  if (!v || v.prerelease) return null;
  return satisfies(version, expandEngineRange(range));
}

// ── manifest ────────────────────────────────────────────────────────────────

function readJsonFile(file) {
  let text;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_PACKAGE_JSON_BYTES) return null;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const DEFAULT_MANIFEST_FILE = path.join(__dirname, 'components.json');

/**
 * The package's own identity, read from the package.json that ships beside the manifest
 * (`<root>/shared/contracts/components.json` → `<root>/package.json`).
 *
 * the packaging rule: version and engines are package.json's to declare. The manifest used to repeat
 * them and the two copies drifted a whole release apart, which is the failure mode any
 * second copy has. Read here, the preflight cannot name a version the package does not
 * have, and a release bump needs no second edit to stay true. When package.json cannot
 * be read the identity is null, which leaves the node gate `unknown` — inconclusive,
 * never a pass.
 */
function packageIdentity(manifestFile) {
  const pkg = readJsonFile(path.join(path.dirname(manifestFile), '..', '..', 'package.json'));
  if (!pkg) return null;
  const node = pkg.engines && typeof pkg.engines.node === 'string' ? pkg.engines.node : undefined;
  return {
    name: typeof pkg.name === 'string' ? pkg.name : null,
    version: typeof pkg.version === 'string' ? pkg.version : null,
    engines: node === undefined ? {} : { node }
  };
}

/** Load and validate the component manifest. Throws on a malformed contract (fail fast). */
function loadManifest(file = DEFAULT_MANIFEST_FILE) {
  const manifest = readJsonFile(file);
  if (!manifest) throw new Error(`compat: component manifest is missing or not valid JSON: ${file}`);
  const validated = validateManifest(manifest, file);
  return Object.assign({}, validated, { package: packageIdentity(file) });
}

function validateManifest(manifest, origin = '<inline>') {
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(`compat: ${origin} has schema '${manifest.schema}', expected '${MANIFEST_SCHEMA}'`);
  }
  if (!Array.isArray(manifest.components) || !manifest.components.length) {
    throw new Error(`compat: ${origin} declares no components`);
  }
  for (const c of manifest.components) {
    if (!c || typeof c.name !== 'string' || typeof c.pkg !== 'string') {
      throw new Error(`compat: ${origin} has a component without a name/pkg`);
    }
    if (!c.gate || typeof c.gate !== 'object') {
      throw new Error(`compat: ${origin} component '${c.name}' has no gate`);
    }
  }
  return manifest;
}

// ── observation (fs reads only) ─────────────────────────────────────────────

/**
 * Read one installed copy from a package root. Only package.json is read — the component's
 * own code is never loaded, so nothing in it can run.
 * @returns {{version:string|null, root:string, source:string, identityMismatch?:boolean}|null}
 */
function readInstalled(root, source, expectedName) {
  const pkg = readJsonFile(path.join(root, 'package.json'));
  if (!pkg) return null;
  // Preserve an occupied root without crediting another package's version.
  if (expectedName !== undefined && pkg.name !== expectedName) {
    return { version: null, root, source, identityMismatch: true };
  }
  return { version: typeof pkg.version === 'string' ? pkg.version : null, root, source };
}

/** First existing `<root>/node_modules/<pkg>` across `roots`, as a declared copy. */
function findInRoots(pkgName, roots, source) {
  for (const root of roots) {
    const dir = path.join(root, 'node_modules', ...pkgName.split('/'));
    const found = readInstalled(dir, source, pkgName);
    if (found) return found;
  }
  return null;
}

/**
 * Observe what is on disk for every manifest component. Pure fs.
 * @param {object} manifest
 * @param {{bundledRoots?:string[], independentRoots?:string[]}} where
 * @returns {Object<string,{bundled:object|null, independent:object|null}>}
 */
function observeFromDisk(manifest, where = {}) {
  const bundledRoots = where.bundledRoots || [];
  const independentRoots = where.independentRoots || [];
  const observed = {};
  for (const c of manifest.components) {
    observed[c.pkg] = {
      bundled: findInRoots(c.pkg, bundledRoots, 'bundled'),
      independent: findInRoots(c.pkg, independentRoots, 'independent')
    };
  }
  return observed;
}

// ── evaluation (pure) ───────────────────────────────────────────────────────

function worse(a, b) {
  if (!a) return b;
  if (!b) return a;
  return STATE_RANK[a] <= STATE_RANK[b] ? a : b;
}

function isArchivedTerminal(c) {
  // The 0.1.1 manifest still declares a required, blocking dependency.
  return c.pkg === '@dmsdc-ai/aterm' && c.required === false && c.declared === null;
}

/** Gate one observed copy against one accepted range. */
function gateCopy(copy, accepts, archived) {
  if (!copy) return null;
  if (copy.identityMismatch) {
    return { ...copy, state: 'incompatible', detail: `package.json at ${copy.root} has a missing or mismatched package name` };
  }
  if (copy.version == null) {
    return { ...copy, state: 'unknown', detail: `package.json at ${copy.root} declares no version` };
  }
  const fits = satisfies(copy.version, accepts);
  if (fits === null) {
    return { ...copy, state: 'unknown', detail: `v${copy.version} cannot be compared with '${accepts}'` };
  }
  return {
    ...copy,
    state: fits ? 'ok' : 'incompatible',
    detail: `v${copy.version} ${fits ? 'is within' : 'is outside'} the ${archived ? 'historical' : 'declared'} range ${accepts}`
  };
}

function evaluateComponent(c, observedFor, policy) {
  const slot = observedFor || { bundled: null, independent: null };
  const accepts = (c.gate && c.gate.accepts) || '*';
  const independentAccepts = (c.independent && c.independent.accepts) || accepts;

  const archived = isArchivedTerminal(c);
  const copies = {
    bundled: gateCopy(slot.bundled, accepts, archived),
    independent: gateCopy(slot.independent, independentAccepts, archived)
  };
  const present = [copies.bundled, copies.independent].filter(Boolean);

  let state;
  let detail;
  if (!present.length) {
    state = c.required ? 'missing' : 'unavailable';
    detail = c.required
      ? `${c.pkg} was not found in the inspected roots`
      : `${c.pkg} was not found in the inspected roots (optional)`;
  } else {
    state = present.map((p) => p.state).reduce(worse, null);
    if (state === 'ok' && copies.bundled && copies.independent
      && copies.bundled.version !== copies.independent.version) {
      state = 'skew';
    }
    detail = present
      .map((p) => `${p.source === 'independent' ? 'independent' : 'bundled'} ${p.detail}`)
      .join('; ');
    if (state === 'skew') detail += '; the two copies differ (advisory, not a failure)';
  }

  const blocking = Boolean(c.gate && c.gate.blocking)
    && (policy.blockOn || []).indexOf(state) !== -1;

  return {
    name: c.name,
    pkg: c.pkg,
    bin: c.bin == null ? null : c.bin,
    role: c.role || null,
    kind: c.kind || (c.required ? 'bundled' : 'optional'),
    required: Boolean(c.required),
    declared: c.declared == null ? null : c.declared,
    accepts,
    platforms: c.platforms || null,
    state,
    blocking,
    detail,
    note: c.note || null,
    copies: {
      bundled: copies.bundled && {
        version: copies.bundled.version, root: copies.bundled.root,
        state: copies.bundled.state, detail: copies.bundled.detail
      },
      independent: copies.independent && {
        version: copies.independent.version, root: copies.independent.root,
        state: copies.independent.state, detail: copies.independent.detail,
        label: (c.independent && c.independent.label) || 'independently installed copy'
      }
    },
    remedy: archived ? null : present.some((copy) => copy.identityMismatch)
      ? `Check that the installed package declares the name ${c.pkg}.`
      : remedyFor(c, state)
  };
}

/** A remedy is a suggestion for the operator. This module never performs one. */
function remedyFor(c, state) {
  if (state === 'ok' || state === 'unavailable' || state === 'skew') return null;
  if (state === 'unknown') return `Inspect the installed ${c.pkg} package.json by hand; this preflight did not decide.`;
  if (state === 'missing') {
    return c.kind === 'optional'
      ? `${c.pkg} is installed separately; install it only if this component is wanted.`
      : `${c.pkg} is a declared dependency of this package and was not found. Resolve the install before relying on it.`;
  }
  return `Installed ${c.pkg} is outside the declared range ${c.declared || c.gate.accepts}. `
    + 'Either install a copy inside the declared range or decide a dependency bump outside this preflight; '
    + 'this task does not change any declared range.';
}

function nodeGate(manifest, nodeVersion) {
  const required = (manifest.package && manifest.package.engines && manifest.package.engines.node) || '*';
  const running = String(nodeVersion || '').replace(/^v/, '');
  // The engines range is read with the engines subset (`>=18` is a real minimum, not a guess).
  // `required` is reported exactly as declared below; it is never rewritten.
  const fits = satisfiesEngine(running, required);
  return {
    id: 'node.engine',
    required,
    running,
    state: fits === null ? 'unknown' : fits ? 'ok' : 'incompatible',
    blocking: fits === false,
    detail: fits === null
      ? `node '${running}' could not be compared with engines.node ${required}`
      : `node ${running} ${fits ? 'satisfies' : 'does not satisfy'} engines.node ${required}`
  };
}

/**
 * Build the machine-readable compatibility report.
 * @param {{manifest:object, observed:object, nodeVersion?:string, platform?:string, arch?:string}} input
 */
function evaluate(input) {
  const manifest = validateManifest(input.manifest || {}, input.origin || '<inline>');
  const policy = manifest.policy || { blockOn: ['missing', 'incompatible'] };
  const observed = input.observed || {};

  const node = nodeGate(manifest, input.nodeVersion);
  const components = manifest.components.map((c) => evaluateComponent(c, observed[c.pkg], policy));

  const summary = { total: components.length, ok: 0, skew: 0, incompatible: 0, missing: 0, unavailable: 0, unknown: 0 };
  for (const r of components) summary[r.state] = (summary[r.state] || 0) + 1;

  const blocking = components.filter((r) => r.blocking).map((r) => r.name);
  if (node.blocking) blocking.unshift('node.engine');
  const inconclusive = components
    .filter((r) => r.state === 'unknown' && r.required)
    .map((r) => r.name)
    .concat(node.state === 'unknown' ? ['node.engine'] : []);

  const verdict = blocking.length ? 'blocked' : inconclusive.length ? 'inconclusive' : 'pass';

  return {
    schema: REPORT_SCHEMA,
    manifestVersion: manifest.manifestVersion || null,
    package: manifest.package || null,
    platform: input.platform || null,
    arch: input.arch || null,
    node,
    components,
    summary,
    blocking,
    inconclusive,
    verdict,
    exitCode: verdict === 'blocked' ? EXIT.BLOCKED : verdict === 'inconclusive' ? EXIT.INCONCLUSIVE : EXIT.OK,
    assertions: {
      readOnly: true,
      network: false,
      spawnedProcesses: false,
      lifecycleActions: false,
      dependencyRangesChanged: false,
      installVerified: false,
      updateVerified: false,
      statement: 'Versions below were read from package.json files on disk. They are declarations, '
        + 'not proof that any install or update succeeded and not proof that a component runs.'
    }
  };
}

// ── rendering ───────────────────────────────────────────────────────────────

const ICON = { ok: '✓', skew: '!', incompatible: '✗', missing: '✗', unknown: '?', unavailable: '–' };

/** Human-readable rendering of a report from `evaluate`. Returns a string; writes nothing. */
function render(report) {
  const pkg = report.package || {};
  const lines = [
    '',
    `  aigentry compatibility preflight — ${pkg.name || 'package'} v${pkg.version || '?'} (read-only)`,
    '',
    `  ${ICON[report.node.state] || '?'} node.engine        ${report.node.detail}`,
    '',
    '  Component        Declared    Installed            State',
    '  ───────────────  ──────────  ───────────────────  ──────────────'
  ];
  for (const r of report.components) {
    const copies = [];
    if (r.copies.bundled) copies.push(`v${r.copies.bundled.version || '?'}`);
    if (r.copies.independent) copies.push(`indep v${r.copies.independent.version || '?'}`);
    const seen = copies.length ? copies.join(' / ') : '—';
    lines.push(`  ${ICON[r.state] || '?'} ${r.name.padEnd(13)}  ${(r.declared || '—').padEnd(10)}  ${seen.padEnd(19)}  ${r.state}${r.blocking ? ' (blocks)' : r.required ? '' : ' (optional)'}`);
  }
  lines.push('', '  Detail:');
  for (const r of report.components) {
    lines.push(`    ${r.name}: ${r.detail}`);
    if (r.remedy) lines.push(`      → ${r.remedy}`);
  }
  const s = report.summary;
  lines.push('',
    `  ${s.ok} ok · ${s.skew} skew · ${s.incompatible} incompatible · ${s.missing} missing · ${s.unavailable} unavailable · ${s.unknown} unknown`);
  if (report.blocking.length) lines.push(`  blocking: ${report.blocking.join(', ')}`);
  if (report.inconclusive.length) lines.push(`  inconclusive: ${report.inconclusive.join(', ')}`);
  lines.push('',
    `  ${report.verdict.toUpperCase()} (exit ${report.exitCode})`,
    '  Nothing was installed, updated, started or restarted; no network was used.',
    `  ${report.assertions.statement}`,
    '');
  return lines.join('\n') + '\n';
}

module.exports = {
  EXIT,
  MANIFEST_SCHEMA,
  REPORT_SCHEMA,
  DEFAULT_MANIFEST_FILE,
  caretCeiling,
  compareCore,
  evaluate,
  evaluateComponent,
  expandEngineRange,
  findInRoots,
  loadManifest,
  observeFromDisk,
  parseVersion,
  readInstalled,
  readJsonFile,
  render,
  satisfies,
  satisfiesEngine,
  validateManifest
};
