// adapter/cli-route.mjs — ask the engine what a command line would route to.
//
// B02. This module is a **question**, not a command line. Given the words after
// the program name and whether a terminal is attached, it asks the engine's
// `cli-route` op and returns the kernel's decision as it came back:
//
//   * which route (help, query, service, sub-command, usage refusal);
//   * the exit status, or that the sub-command decides it (`exit: null`);
//   * the channel the message belongs on;
//   * whether a service plan may be acted on without asking first;
//   * the refusal reason, the single word that may be echoed, and the syntax
//     line that *is* allowed.
//
// What it does not do, by construction:
//   * it starts nothing and spawns nothing but the engine — no component, no
//     installer, no sub-command, no service;
//   * it resolves no binary: the artifact is the caller's argument, and there
//     is no PATH lookup, no default path and no environment variable read here
//     (the acceptance file reads `AIGENTRY_RUNTIME_BIN`, exactly as the other
//     adapters' acceptance files do, and hands the path in);
//   * it prints nothing — not the decision, not a refusal, not a diagnostic;
//   * it decides nothing. Every answer is the kernel's. This module does not
//     know a verb from a component, and must not learn.
//
// Nothing is switched over by this module existing. The hub's router
// (`bin/aigentry.js` → `lib/commands.js`) keeps deciding real invocations; no
// existing adapter, bin or hub file is touched by this part.

import { requestBatch } from './client.mjs';

/** The engine op this module asks. Deliberately the only one. */
export const OP = 'cli-route';

const VERSION = 1;

/** A caller handed something this module will not guess at. */
export class RouteQuestionError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'RouteQuestionError';
    this.reason = reason;
  }
}

function checkWords(words) {
  if (!Array.isArray(words)) throw new RouteQuestionError('words_must_be_array');
  for (const word of words) {
    // Empty and repeated words are legal command lines and are passed through;
    // a non-string is a caller mistake and is never coerced.
    if (typeof word !== 'string') throw new RouteQuestionError('words_must_be_strings');
  }
  return words.slice();
}

/**
 * Ask the engine how `words` would be routed.
 *
 * @param {object} question
 * @param {string[]} question.words    the words after the program name, in order
 * @param {boolean} question.terminal  whether a terminal is attached
 * @param {object} question.artifact   `{ path, platform, arch, sha256 }` for the
 *                                     engine, exactly as `client.mjs` wants it
 * @param {string} question.cwd        working directory for the engine child
 * @returns {Promise<object>} the kernel's decision, unchanged
 */
export async function askRoute({ words, terminal, artifact, cwd, run }) {
  const payload = { words: checkWords(words), terminal: terminal === true };
  if (!artifact || typeof artifact.path !== 'string') {
    throw new RouteQuestionError('artifact_path_required');
  }

  const { settlements } = await requestBatch({
    artifact,
    cwd,
    requests: [{ version: VERSION, id: '1', op: OP, payload }],
    ...(run ? { run } : {})
  });

  const settlement = settlements[0];
  if (!settlement || settlement.status !== 'ok') {
    // An unknown or refused outcome stays that way: nothing is retried and no
    // decision is invented. A question that could not be asked has no answer,
    // and the engine's own category word is the whole explanation.
    const status = settlement ? settlement.status : 'missing';
    throw new RouteQuestionError(
      status === 'error' ? `engine_${settlement.error}` : `engine_${status}`
    );
  }
  // The result bytes are handed back as the engine wrote them; this is the one
  // place they are turned into a value, and nothing is re-serialised.
  return JSON.parse(settlement.resultText);
}
