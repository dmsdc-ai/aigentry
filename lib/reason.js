'use strict';

/**
 * Why something failed, in words that are safe to print: the reason a module of this package
 * wrote, else `fallback` with the error code. A raw message is never printed, because a
 * filesystem or loader message carries absolute paths.
 * @param {any} error
 * @param {string} fallback
 * @returns {string}
 */
function reasonOf(error, fallback) {
  if (error && typeof error.reason === 'string' && error.reason) return error.reason;
  return error && typeof error.code === 'string' && error.code ? `${fallback} (${error.code})` : fallback;
}

module.exports = { reasonOf };
