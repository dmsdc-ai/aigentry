/**
 * Installer planning for aigentry. Node >=18, ESM, core modules only.
 *
 *   import { planFor } from './plan.mjs';
 *   const plan = planFor({ manifest, index, prefix, compat, action: 'install', observed });
 *
 * A plan answers one question - *what would change under this prefix* - and answers it
 * without changing anything: this module reads package.json files and the artifact index,
 * and it writes nothing, creates nothing and spawns nothing. Applying a plan is
 * transaction.mjs's job, and a plan is the only thing that module will act on.
 *
 * Every accepted version comes from the one source of truth the preflight already uses,
 * shared/contracts/components.json, evaluated with shared/contracts/compat.cjs's semver
 * subset. No declared range is widened, lowered or rewritten here: an artifact that does
 * not satisfy the declared range is simply not selectable, and a component with no
 * selectable artifact is reported `unavailable` rather than installed from something else.
 *
 * An independently installed component (the independent telepty, typically a sibling
 * global install) is first-class: a copy that lives outside the target prefix and
 * satisfies the declared range keeps the component out of the plan entirely, and a target
 * path that *is* that copy is refused. The installer never writes over a copy it does not
 * own, and it never installs a second copy over a working independent one.
 */

export const PLAN_SCHEMA = 'aigentry.installer.plan/v1';

// The archived terminal remains visible to compatibility probes only.
export function isArchivedTerminal(value) {
  if (typeof value !== 'string') return false;
  const id = value.trim().toLowerCase();
  return id === 'aterm' || id === '@dmsdc-ai/aterm';
}

export const selectsArchivedTerminal = (only) => Array.isArray(only) && only.some(isArchivedTerminal);

/** Steps that write something when the plan is applied. */
const WRITING_STATES = Object.freeze(['install', 'update']);

/** Exit codes, identical to the CLI's: 0 ok · 1 blocked · 7 inconclusive. */
const EXIT = Object.freeze({ OK: 0, BLOCKED: 1, INCONCLUSIVE: 7 });

export const isWritingStep = (step) => WRITING_STATES.includes(step.state);

/**
 * The newest artifact that satisfies `accepts`, or null.
 *
 * Selection is strictly inside the declared range. An artifact whose version cannot be
 * compared with the range (the compat subset returns null) is not selected and is counted
 * as undecided, so an unparseable artifact can never be silently installed.
 * @returns {{entry:object|null, undecided:string[]}}
 */
export function selectArtifact(entries, accepts, compat) {
  let best = null;
  let bestVersion = null;
  const undecided = [];
  for (const entry of entries) {
    const fits = compat.satisfies(entry.version, accepts);
    if (fits === null) {
      undecided.push(entry.version);
      continue;
    }
    if (fits !== true) continue;
    const parsed = compat.parseVersion(entry.version);
    if (!parsed) {
      undecided.push(entry.version);
      continue;
    }
    if (!best || compat.compareCore(parsed, bestVersion) > 0) {
      best = entry;
      bestVersion = parsed;
    }
  }
  return { entry: best, undecided };
}

/** Compare two version strings through the compat subset. null when not comparable. */
function newer(compat, left, right) {
  const a = compat.parseVersion(left);
  const b = compat.parseVersion(right);
  if (!a || !b) return null;
  return compat.compareCore(a, b) > 0;
}

/**
 * One component's step.
 * @param {object} input component, its declared gate, the installed copy and the artifacts
 */
function planComponent(input) {
  const { component, compat, entries, installed, independent, action, targetPath, selected } = input;
  const accepts = (component.gate && component.gate.accepts) || '*';
  const declared = component.declared == null ? null : component.declared;
  const base = {
    name: component.name,
    pkg: component.pkg,
    required: Boolean(component.required),
    kind: component.kind || (component.required ? 'bundled' : 'optional'),
    // Decided when the plan is made, never inferred while it runs: a wrapper that guessed at
    // execution time would be guessing from the same conditions it is there to check. An
    // un-annotated component defaults to `unknown`, which stops the plan before that step —
    // `unknown` is not `not_required`. Values: required | not_required | unknown (provisional).
    network: component.network ?? 'unknown',
    declared,
    accepts,
    target: targetPath,
    from: installed ? installed.version : null,
    ...(installed?.identity ? { preimage: installed.identity } : {}),
    to: null,
    artifact: null,
    independent: independent ? { version: independent.version, root: independent.root } : null
  };

  if (input.unsafeTarget) {
    return { ...base, state: 'blocked', detail: input.unsafeTarget };
  }

  if (installed?.identityMismatch) {
    return { ...base, state: 'blocked', detail: `target package.json does not declare the name ${component.pkg}` };
  }

  const inRange = (version) => version != null && compat.satisfies(version, accepts) === true;
  const artifact = selected.entry
    ? {
      version: selected.entry.version,
      path: selected.entry.path,
      digest: selected.entry.digest,
      root: selected.entry.root
    }
    : null;

  // An independent copy that satisfies the declared range keeps the component out of the
  // plan: nothing is installed over it and nothing of it is modified.
  if (!installed && independent && inRange(independent.version)) {
    return {
      ...base,
      state: 'independent',
      artifact,
      detail: `an independent copy v${independent.version} satisfies ${accepts}; `
        + 'it is outside this prefix and is neither modified nor duplicated'
    };
  }

  if (!selected.entry) {
    if (installed && inRange(installed.version)) {
      return {
        ...base,
        state: 'satisfied',
        detail: `v${installed.version} at the prefix already satisfies ${accepts}; `
          + 'no artifact is needed'
      };
    }
    const detail = entries.length === 0
      ? `no local artifact is published for ${component.pkg}`
      : `no local artifact for ${component.pkg} satisfies ${accepts}`
        + (selected.undecided.length ? ` (${selected.undecided.length} not comparable)` : '');
    if (!component.required && !installed) return { ...base, state: 'skipped', detail: `${detail} (optional)` };
    return { ...base, state: 'unavailable', detail };
  }

  if (!installed) {
    return { ...base, state: 'install', to: artifact.version, artifact, detail: `not present at the prefix; install v${artifact.version}` };
  }
  if (installed.version === artifact.version) {
    return { ...base, state: 'satisfied', artifact, detail: `v${installed.version} is already the selected artifact` };
  }
  if (!inRange(installed.version)) {
    return {
      ...base,
      state: 'update',
      to: artifact.version,
      artifact,
      detail: `v${installed.version} is outside ${accepts}; replace with v${artifact.version}`
    };
  }
  if (action === 'install') {
    return {
      ...base,
      state: 'satisfied',
      artifact,
      detail: `v${installed.version} satisfies ${accepts}; install leaves it alone (use update to move to v${artifact.version})`
    };
  }
  const isNewer = newer(compat, artifact.version, installed.version);
  if (isNewer === null) {
    return {
      ...base,
      state: 'unknown',
      artifact,
      detail: `v${installed.version} and artifact v${artifact.version} are not comparable`
    };
  }
  if (!isNewer) {
    return {
      ...base,
      state: 'satisfied',
      artifact,
      detail: `v${installed.version} is not older than the newest in-range artifact v${artifact.version}`
    };
  }
  return {
    ...base,
    state: 'update',
    to: artifact.version,
    artifact,
    detail: `v${installed.version} → v${artifact.version} (both inside ${accepts})`
  };
}

/**
 * Build the plan for one prefix.
 *
 * @param {object} input
 * @param {object} input.manifest  shared/contracts/components.json, already validated
 * @param {object} input.index     artifact index from artifacts.loadIndex (or null)
 * @param {string} input.prefix    the install prefix; packages land in <prefix>/node_modules
 * @param {object} input.compat    shared/contracts/compat.cjs
 * @param {'install'|'update'} input.action
 * @param {object} input.observed  { [pkg]: { target, independent } } copies read from disk
 * @param {string[]} [input.only]  restrict the plan to these component names
 * @param {Object<string,string>} [input.unsafeTargets] pkg → why its target path is unsafe
 * @returns {object} the plan (pure data; nothing has been written)
 */
export function planFor(input) {
  const { manifest, compat, prefix, action } = input;
  const index = input.index || null;
  const observed = input.observed || {};
  const unsafeTargets = input.unsafeTargets || {};
  const only = Array.isArray(input.only) && input.only.length ? input.only : null;

  // Reject mixed requests atomically, even if the manifest omits the diagnostic row.
  const archived = selectsArchivedTerminal(only);
  const components = archived ? [] : manifest.components.filter((c) =>
    !isArchivedTerminal(c.pkg) && !isArchivedTerminal(c.name) && (!only || only.includes(c.name)));
  const steps = components.map((component) => {
    const slot = observed[component.pkg] || {};
    const entries = index ? index.artifacts.filter((entry) => entry.pkg === component.pkg) : [];
    const accepts = (component.gate && component.gate.accepts) || '*';
    const step = planComponent({
      component,
      compat,
      entries,
      installed: slot.target || null,
      independent: slot.independent || null,
      action,
      targetPath: input.targetPathFor ? input.targetPathFor(component.pkg) : null,
      selected: selectArtifact(entries, accepts, compat),
      unsafeTarget: slot.unsafeTarget || unsafeTargets[component.pkg] || null
    });
    // `update` never installs a component the prefix does not have: that is `install`'s job.
    if (action === 'update' && step.state === 'install') {
      return {
        ...step,
        state: 'absent',
        to: null,
        detail: `${component.pkg} is not installed at this prefix; run install, not update`
      };
    }
    // An optional component is installed separately by definition. A plain `install` never
    // pulls one in just because a local artifact happens to exist; `--only NAME` asks for it.
    if (!only && !component.required && step.state === 'install') {
      return {
        ...step,
        state: 'skipped',
        to: null,
        detail: `${component.pkg} is optional and installed separately; `
          + `add --only ${component.name} to install v${step.artifact.version} from the local artifacts`
      };
    }
    return step;
  });

  const summary = { total: steps.length };
  for (const step of steps) summary[step.state] = (summary[step.state] || 0) + 1;

  // A required component this prefix cannot satisfy blocks the plan; so does a target path
  // that is not safe to write. An optional component never blocks.
  const blocking = steps
    .filter((step) => step.state === 'blocked' || (step.state === 'unavailable' && step.required))
    .map((step) => step.name);
  if (archived) blocking.push('aterm');
  const inconclusive = steps.filter((step) => step.state === 'unknown').map((step) => step.name);
  const writes = steps.filter(isWritingStep);

  const verdict = blocking.length ? 'blocked' : inconclusive.length ? 'inconclusive' : 'pass';
  return Object.freeze({
    schema: PLAN_SCHEMA,
    action,
    prefix,
    artifactRoot: index ? index.root : null,
    steps: Object.freeze(steps),
    writes: writes.length,
    summary,
    blocking: Object.freeze(blocking),
    inconclusive: Object.freeze(inconclusive),
    verdict,
    exitCode: verdict === 'blocked' ? EXIT.BLOCKED : verdict === 'inconclusive' ? EXIT.INCONCLUSIVE : EXIT.OK,
    assertions: Object.freeze({
      network: false,
      downloads: false,
      shellInterpolation: false,
      declaredRangesChanged: false,
      appliedAnything: false,
      statement: 'A plan describes what an apply would change. Nothing has been installed, '
        + 'updated, started or restarted to produce it, and no version below is proof that '
        + 'an install succeeded.'
    })
  });
}

/** Human-readable rendering of a plan. Returns a string; writes nothing. */
export function renderPlan(plan, { applied = false } = {}) {
  const icon = {
    install: '+', update: '↑', satisfied: '=', independent: 'i',
    unavailable: '✗', blocked: '✗', skipped: '–', absent: '–', unknown: '?'
  };
  const lines = [
    '',
    `  aigentry ${plan.action} — ${applied ? 'applied' : 'plan only (nothing was written)'}`,
    '',
    `  prefix          ${plan.prefix}`,
    `  artifacts       ${plan.artifactRoot || '— (none given)'}`,
    '',
    '  Component        Installed   Artifact    Action',
    '  ───────────────  ──────────  ──────────  ──────────────'
  ];
  for (const step of plan.steps) {
    const from = step.from ? `v${step.from}` : '—';
    const to = step.artifact ? `v${step.artifact.version}` : '—';
    lines.push(`  ${icon[step.state] || '?'} ${step.name.padEnd(13)}  ${from.padEnd(10)}  ${to.padEnd(10)}  ${step.state}`);
  }
  lines.push('', '  Detail:');
  for (const step of plan.steps) lines.push(`    ${step.name}: ${step.detail}`);
  lines.push('',
    `  ${plan.writes} component(s) would be written · verdict ${plan.verdict.toUpperCase()} (exit ${plan.exitCode})`);
  if (plan.blocking.length) lines.push(`  blocking: ${plan.blocking.join(', ')}`);
  if (plan.inconclusive.length) lines.push(`  inconclusive: ${plan.inconclusive.join(', ')}`);
  if (plan.blocking.includes('aterm')) {
    lines.push('  aterm is archived and detection-only. Remove it from --only to proceed.');
  } else if (!applied) {
    lines.push('  Nothing was installed, updated, started or restarted. Re-run with --apply to act on this plan.');
  }
  lines.push(`  ${plan.assertions.statement}`, '');
  return lines.join('\n') + '\n';
}
