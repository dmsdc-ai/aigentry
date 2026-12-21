'use strict';
/**
 * Error kinds and exit codes for the browser QA harness.
 *
 * Three outcomes are deliberately distinct, because conflating them is how a
 * harness reports "probably fixed":
 *   - CheckFailure   the product did something the contract forbids  -> fail
 *   - Inconclusive   the harness could not observe the thing at all  -> inconclusive
 *   - PreflightError the harness itself cannot run (no browser, no
 *                    Playwright, no target app, unsafe data root)    -> blocked
 * An Inconclusive result is never counted as a pass.
 */

class CheckFailure extends Error {
  /** @param {string} message @param {object} [detail] */
  constructor(message, detail) {
    super(message);
    this.name = 'CheckFailure';
    this.detail = detail || {};
  }
}

class Inconclusive extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'Inconclusive';
    this.detail = detail || {};
  }
}

class PreflightError extends Error {
  /** @param {string} message @param {string[]} [remedies] */
  constructor(message, remedies) {
    super(message);
    this.name = 'PreflightError';
    this.remedies = remedies || [];
  }
}

class BackendError extends PreflightError {
  constructor(message, remedies, log) {
    super(message, remedies);
    this.name = 'BackendError';
    this.log = log || '';
  }
}

const EXIT = {
  ok: 0,
  checksFailed: 1,
  preflight: 2,
  backend: 3,
  internal: 4,
};

/** Assert a product expectation. Throws a legible CheckFailure. */
function assert(condition, message, detail) {
  if (!condition) throw new CheckFailure(message, detail);
}

/** Assert a precondition the harness needs in order to observe anything. */
function assume(condition, message, detail) {
  if (!condition) throw new Inconclusive(message, detail);
}

module.exports = { CheckFailure, Inconclusive, PreflightError, BackendError, EXIT, assert, assume };
