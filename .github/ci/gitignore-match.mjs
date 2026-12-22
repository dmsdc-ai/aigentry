// .github/ci/gitignore-match.mjs — enough of the gitignore pattern language to answer one
// question offline: does a rule in this file match a path this branch carries?
//
// WHY IT EXISTS. The authority on that question is git, and the hosted job asks git (ci.yml:
// `git ls-files` through `git check-ignore --stdin`). But a sandbox with no repository cannot,
// and a rule that contradicts the tree should fail in a second on a reviewer's machine too.
// So: the rules this file actually uses, evaluated honestly, and nothing beyond them. The
// shapes supported are the ones `.gitignore` contains — a trailing `/` (directory), a leading
// `!` (negation, last match wins), `**`, `*`, `?`, and an anchoring `/` at the start or in the
// middle. A pattern using anything else is REFUSED at read time rather than quietly mis-read.

const SUPPORTED = /^[!]?[A-Za-z0-9_.*?/\-]+$/;

export function readRules(text) {
  const rules = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (!SUPPORTED.test(line)) {
      throw new Error(`gitignore-match: the pattern ${JSON.stringify(line)} uses a shape this reader does not implement; add it with a case, do not guess`);
    }
    const negated = line.startsWith('!');
    let pattern = negated ? line.slice(1) : line;
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/');
    if (pattern.startsWith('/')) pattern = pattern.slice(1);
    rules.push({ pattern, negated, dirOnly, anchored, source: line });
  }
  return rules;
}

// A gitignore pattern is a glob over path SEGMENTS: `*` and `?` never cross a `/`, and `**`
// stands for any number of whole segments.
function toRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      const slash = pattern[i + 2] === '/';
      out += slash ? '(?:[^/]+/)*' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

// Does one rule match this path, or any directory above it? A directory rule matches the path
// when it matches one of its parents; a file rule matches the path itself as well.
function matches(rule, filePath) {
  const re = toRegExp(rule.pattern);
  const parts = filePath.split('/');
  const candidates = [];
  for (let i = 1; i <= parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    const isDir = i < parts.length;
    if (rule.dirOnly && !isDir) continue;
    candidates.push(rule.anchored ? prefix : parts.slice(i - 1, i).join('/'));
    if (!rule.anchored) {
      // An unanchored pattern matches a segment at any depth; an anchored one is measured
      // from the root of the repository.
      if (re.test(parts[i - 1])) return true;
      continue;
    }
    if (re.test(prefix)) return true;
  }
  return false;
}

// LAST MATCH WINS, which is what makes a negation able to re-include something an earlier rule
// excluded. git will not descend into an excluded DIRECTORY, so re-including a file under one
// takes a rule that re-includes the directory itself — that is why the exception in
// `.gitignore` is written `!runtime/compat/fixtures/**/dist/` and not a file pattern.
export function ignoredBy(filePath, rules) {
  let verdict = false;
  for (const rule of rules) {
    if (!matches(rule, filePath)) continue;
    verdict = !rule.negated;
  }
  return verdict;
}
