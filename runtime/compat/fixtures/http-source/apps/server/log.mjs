/**
 * One structured line per notable event, on stderr (task #1366).
 *
 * stdout carries exactly one thing - the listening URL - so a script can read it
 * without parsing around diagnostics. Everything else is a single JSON line on
 * stderr: machine-readable, greppable, and never a half-formatted multi-line
 * dump. Request paths are logged, request bodies and headers are not.
 */

export function logEvent(event, detail = {}) {
  const line = { time: new Date().toISOString(), event, ...detail };
  let text;
  try {
    text = JSON.stringify(line);
  } catch {
    text = JSON.stringify({ time: line.time, event, detail: 'unserializable' });
  }
  process.stderr.write(`${text}\n`);
}

export const describeError = (error) =>
  (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
