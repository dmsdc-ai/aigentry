'use strict';

// `aigentry context select`: options, exit code and output only. It shows the context that
// would be sent and the ground for every item. The selection belongs to the local engine and
// the reader modules/context/select.mjs. No item text is ever printed and nothing is written.

const path = require('path');

const { EXIT, findVerb } = require('./registry');
const { reasonOf } = require('./reason');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const VALUES = Object.freeze(['project', 'role', 'task', 'items', 'limit']);

/**
 * @param {string[]} args  the arguments after `context`
 * @returns {{options:object}|{usage:string}|{refusal:string, options:object}}
 */
function parseOptions(args) {
  if (args[0] !== 'select') return { usage: 'the only subcommand is select' };
  const options = { project: null, role: null, task: '', items: null, limit: null, json: args.includes('--json') };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') continue;
    if (arg === '--billing' || arg === '--cost') {
      return { refusal: 'context_select/estimate_presented_as_billing', options };
    }
    const name = arg.slice(2);
    // An argument may hold item text, so only an option's name is ever echoed.
    if (!arg.startsWith('--')) return { usage: 'unexpected argument' };
    if (!VALUES.includes(name)) return { usage: `unknown option ${arg.split('=')[0]}` };
    const value = args[++i];
    if (!value || value.startsWith('--')) return { usage: `${arg} needs a value` };
    if (name === 'limit' && !/^\d+$/.test(value)) return { usage: '--limit needs a whole number' };
    // Items come from a file. On the command line they would reach shell history and process lists.
    if (name === 'items' && !value.endsWith('.json')) return { refusal: 'context_select/items_in_argv', options };
    options[name] = name === 'limit' ? Number(value) : value;
  }
  if (!options.project) return { refusal: 'context_select/project_not_stated', options };
  if (!options.role) return { refusal: 'context_select/role_not_stated', options };
  if (!options.items) return { usage: '--items FILE is required' };
  return { options };
}

/** A refusal in the shape of the reader's own answer. */
function refusalAnswer(refusal, options, detail) {
  const exits = {
    'context_select/estimate_presented_as_billing': EXIT.USAGE,
    // Nobody observed the fact, so this is undecided and not a refusal of the item.
    'context_select/items_not_observed': EXIT.INCONCLUSIVE
  };
  return {
    schema: 'aigentry.context-select/v1',
    verb: 'context select',
    provisional: true,
    provisional_note: 'the verb word is provisional and may be renamed',
    read_only: true,
    state: 'refused',
    exit: exits[refusal] === undefined ? EXIT.REFUSED : exits[refusal],
    refusals: [refusal],
    input_revision: null,
    stated: { project: options.project, role: options.role, limit_tokens: options.limit },
    observed: detail ? { limit: null, detail } : { limit: null },
    included: [],
    excluded: [],
    estimate: null
  };
}

/** Ids, grounds and fact names only. */
function render(a) {
  const lines = [`  aigentry context select — ${a.state}`, `  input revision: ${a.input_revision || 'not observed'}`,
    `  provider limit: ${a.observed.limit === null ? 'not observed' : `${a.observed.limit} tokens (observed)`}`];
  if (a.stated.limit_tokens !== null) lines.push(`  --limit ${a.stated.limit_tokens}: stated by you, not used as the limit`);
  for (const r of a.refusals) lines.push(`  refused: ${r}`);
  for (const item of a.included) {
    const missing = item.facts_not_observed.length ? ` [not observed: ${item.facts_not_observed.join(', ')}]` : '';
    lines.push(`  + ${item.id} — ${item.ground} · permission ${item.permission}${missing}`);
  }
  for (const item of a.excluded) lines.push(`  - ${item.id} — ${item.ground}`);
  if (a.estimate) lines.push(`  estimate: ${a.estimate.total_estimated_tokens} tokens (${a.estimate.basis}), never a billing figure`);
  return `${lines.join('\n')}\n`;
}

/** @returns {Promise<number>} 0 selected · 1 failed · 2 usage · 4 refused · 7 inconclusive */
async function run(rt, parsed) {
  const { options, usage, refusal } = parseOptions(parsed.rest);
  if (usage) {
    rt.err(`aigentry context: ${usage}\n  Usage: ${findVerb('context').usage}\n`);
    return EXIT.USAGE;
  }
  let answer;
  let answered = false; // true once the reader itself answered
  if (refusal) {
    answer = refusalAnswer(refusal, options);
  } else {
    try {
      const { selectContext } = await import('../modules/context/select.mjs');
      answer = await selectContext({
        itemsFile: path.resolve(options.items),
        project: options.project,
        role: options.role,
        task: options.task,
        statedLimit: options.limit,
        metaRoot: PACKAGE_ROOT
      });
      answered = true;
    } catch (error) {
      if (!error || error.name !== 'SelectRefused') {
        rt.err(`aigentry context: ${reasonOf(error, 'the selection could not be made')}\n`);
        return EXIT.FAILED;
      }
      answer = refusalAnswer(error.refusal, options, error.detail);
    }
  }
  if (options.json) rt.out(`${JSON.stringify(answer, null, 2)}\n`);
  else (answered ? rt.out : rt.err)(render(answer));
  return answer.exit;
}

module.exports = { parseOptions, run };
