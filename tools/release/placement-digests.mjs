import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Same entry limits and root depth as modules/installer/artifacts.mjs.
const caps = { depth: 32, entries: 20_000, file_bytes: 32 * 2 ** 20, tree_bytes: 256 * 2 ** 20 };
const segment = /^(?!\.{1,2}$)[A-Za-z0-9._@~+-]{1,255}$/;
const empty = value => Array.isArray(value) && value.length === 0;
const natural = value => Number.isSafeInteger(value) && value >= 0;

function check(ok, message) {
  if (!ok) throw new TypeError(message);
}

function keys(value) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'expected object');
  return Object.keys(value).sort();
}

function fields(value, required, optional = []) {
  check(keys(value).every(k => required.includes(k) || optional.includes(k)) &&
    required.every(k => Object.hasOwn(value, k)), 'missing or unknown inventory field');
}

function label(value) {
  check(typeof value === 'string' && segment.test(value), 'invalid identifier');
}

function parts(path) {
  check(typeof path === 'string', 'expected path');
  const names = path.split('/');
  check(names.length <= caps.depth && names.every(name => segment.test(name) && !name.endsWith('.')),
    'invalid placement path');
  check(!/(?:^|\/)node_modules\/@dmsdc-ai\/aterm(?:\/|$)/i.test(path), 'archived terminal');
  return names;
}

function validateCopy(path, row, destinations, used, target) {
  fields(row, ['kind', 'path', 'archive', 'bytes', 'sha256', 'executable'], ['native']);
  check(row.kind === 'file' && natural(row.bytes) && row.bytes <= caps.file_bytes &&
    typeof row.executable === 'boolean' && typeof row.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(row.sha256), 'invalid regular file');
  if (Object.hasOwn(row, 'native')) {
    label(row.native);
    check(target === row.native || target.startsWith(row.native + '-'), 'foreign native copy');
  }
  check(parts(row.path).every(name => name.toLowerCase() !== 'node_modules'), 'nested member');
  check(path === row.path || path.endsWith('/' + row.path), 'member path mismatch');
  const dest = path === row.path ? '' : path.slice(0, -row.path.length - 1);
  check(Object.hasOwn(destinations, dest) && destinations[dest] === row.archive, 'archive mismatch');
  used.add(dest);
}

function predictTree(tree, sources, root, target, members) {
  // Retention summaries are advisory and keyed by source ID.
  const summaries = keys(tree).filter(k => k.startsWith('retained_') &&
    Object.hasOwn(sources, k.slice(9).replace(/_max_bytes$/, '')));
  fields(tree, ['directories', 'regular_copies', 'destinations', 'projection', 'baseline',
    'excluded', 'regular_files', 'upper_bounds', 'over_budget'],
    ['foreign_directories', 'native_directory', ...summaries]);
  const { directories, regular_copies: copies, destinations, projection, baseline, excluded } = tree;
  check(tree.over_budget === false && empty(tree.upper_bounds) &&
    Array.isArray(directories) && Array.isArray(excluded), 'incomplete or over-budget tree');
  const files = keys(copies);
  check(files.length > 0 && files.length === tree.regular_files &&
    files.length + directories.length <= caps.entries, 'invalid entry count');

  const children = new Map([['', []]]);
  const seen = new Set();
  let depth = 1;
  function add(path, directory) {
    const names = parts(path);
    check(!seen.has(path.toLowerCase()), 'duplicate or conflicting path');
    seen.add(path.toLowerCase());
    const name = names.pop();
    const parent = children.get(names.join('/'));
    check(parent, 'missing directory');
    parent.push(name);
    if (directory) {
      depth = Math.max(depth, names.length + 2);
      check(depth <= caps.depth, 'directory depth exceeded');
      children.set(path, []);
    }
  }
  // A prefix sorts before its descendants, regardless of input order.
  for (const path of [...directories].sort()) add(path, true);

  const placements = keys(destinations);
  check(Object.hasOwn(destinations, '') && destinations[''] === root, 'missing root mapping');
  for (const dest of placements) {
    const id = destinations[dest];
    label(id);
    check(Object.hasOwn(sources, id) && children.has(dest), 'unknown source or destination');
    if (dest) {
      const suffix = 'node_modules/' + sources[id].name;
      check(dest === suffix || dest.endsWith('/' + suffix), 'source name mismatch');
    }
  }

  const used = new Set();
  let bytes = 0;
  let largest = 0;
  for (const path of files) {
    add(path, false);
    const row = copies[path];
    validateCopy(path, row, destinations, used, target);
    const key = row.archive + '/' + row.path;
    const prior = members.get(key);
    check(!prior || ['bytes', 'sha256', 'executable', 'native'].every(k => prior[k] === row[k]),
      'inconsistent archive member');
    members.set(key, row);
    bytes += row.bytes;
    largest = Math.max(largest, row.bytes);
  }
  check(used.size === placements.length, 'empty placement');
  for (const path of excluded) {
    parts(path);
    check(!seen.has(path.toLowerCase()), 'conflicting exclusion');
    seen.add(path.toLowerCase());
  }
  const stats = { depth, entries: files.length + directories.length, tree_bytes: bytes, file_bytes: largest };
  fields(projection, Object.keys(caps));
  fields(baseline, Object.keys(caps));
  for (const [k, value] of Object.entries(stats)) {
    check(value <= caps[k] && projection[k] === value, 'invalid projection: ' + k);
    check(natural(baseline[k]) && baseline[k] >= value &&
      (excluded.length || baseline[k] === value), 'invalid baseline: ' + k);
  }

  // Emit a directory before visiting its sorted children. A flat sort would
  // put "a.txt" before "a/z", changing the installer digest.
  const hash = createHash('sha256');
  function visit(parent) {
    for (const name of children.get(parent).sort()) {
      const path = parent ? parent + '/' + name : name;
      if (children.has(path)) {
        hash.update(path + '\0d\0\0\n');
        visit(path);
      } else {
        const row = copies[path];
        hash.update([path, row.executable ? 'x' : 'f', row.bytes, row.sha256].join('\0') + '\n');
      }
    }
  }
  visit('');
  return { files: files.length, directories: directories.length, bytes, digest: hash.digest('hex') };
}

/** Compute untrusted predictions from a parsed, complete placement report. */
export function predictPlacementDigests(plan) {
  check(plan?.schema === 'fixture.placement/v1' && plan.test_only === true &&
    plan.activation === false && plan.approval === false && plan.validation === false &&
    plan.complete_inventory === true && empty(plan.missing), 'complete test-only inventory required');
  fields(plan, ['schema', 'test_only', 'activation', 'approval', 'validation', 'complete_inventory',
    'missing', 'limits', 'sources', 'trees'], ['pins', 'headers', 'blockers', 'compressed_bytes',
    'compressed_limit', ...keys(plan).filter(k => k.endsWith('_over_budget'))]);
  fields(plan.limits, Object.keys(caps));
  check(Object.keys(caps).every(k => plan.limits[k] === caps[k]), 'unsupported limits');
  const { sources, trees } = plan;
  for (const id of keys(sources)) {
    label(id);
    const source = sources[id];
    fields(source, ['name', 'version', 'prefix', 'integrity']);
    check(typeof source.name === 'string' && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(source.name) &&
      source.name !== '@dmsdc-ai/aterm' && typeof source.version === 'string' && source.version.length &&
      ['package', 'node'].includes(source.prefix) && typeof source.integrity === 'string' &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(source.integrity), 'invalid source');
  }
  const targets = keys(trees);
  check(targets.length > 0, 'missing targets');
  const roots = keys(trees[targets[0]]);
  check(roots.length > 0, 'missing roots');
  if (Object.hasOwn(plan, 'headers')) {
    check(JSON.stringify(keys(plan.headers)) === JSON.stringify(targets), 'incomplete target set');
  }
  if (Object.hasOwn(plan, 'blockers')) {
    check(JSON.stringify(keys(plan.blockers)) === JSON.stringify(roots), 'incomplete root set');
  }
  const members = new Map();
  const totals = { trees: 0, files: 0, directories: 0, bytes: 0 };
  const predictions = Object.fromEntries(targets.map(target => {
    label(target);
    check(JSON.stringify(keys(trees[target])) === JSON.stringify(roots), 'inconsistent roots');
    return [target, Object.fromEntries(roots.map(root => {
      label(root);
      const result = predictTree(trees[target][root], sources, root, target, members);
      totals.trees++;
      for (const k of ['files', 'directories', 'bytes']) {
        totals[k] += result[k];
        check(natural(totals[k]), 'aggregate overflow');
      }
      return [root, result];
    }))];
  }));
  return { prediction_only: true, trusted: false, totals, trees: predictions };
}

function readPlan(file) {
  check(lstatSync(file).isFile(), 'expected regular plan file');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
  const plan = JSON.parse(text);
  // JSON.parse silently overwrites duplicate keys. Scan the already valid
  // JSON, skipping quoted contents and decoding escaped keys before comparison.
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      check(!stack.at(-1).has(key), 'duplicate JSON key');
      stack.at(-1).add(key);
    }
  }
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    check(process.argv.length === 3, 'usage: node placement-digests.mjs PLAN.json');
    const result = predictPlacementDigests(readPlan(process.argv[2]));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    console.error(error instanceof TypeError ? error.message : 'cannot read or parse placement plan');
    process.exitCode = 1;
  }
}
