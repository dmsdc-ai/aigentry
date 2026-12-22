#!/usr/bin/env node
// A REPLAY of a recorded telepty 0.11.4 MCP stdio session. NOT a live server.
//
// What this is: `recording.json` holds the exchanges a real staged telepty
// 0.11.4 root was observed to make, recorded with the client pointed at a port
// nothing listens on (see `header.daemonReach`). This child answers from that
// recording and nothing else.
//
// What it is for: the compat stdio cases check that OUR side still sends what
// the released server was seen to accept. A request that differs from the
// recording is therefore a finding, not a miss — it is REFUSED by name and the
// child exits non-zero, so no case can pass by accident.
//
// What it is not: evidence about a running telepty, a daemon, a network, or
// any version other than the one in the header. A case that passes here is
// "replayed", never "live".
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(HERE, '..', 'recording.json');
const { header, exchanges } = JSON.parse(fs.readFileSync(FILE, 'utf8'));

/** One stable key per request: the method and its parameters, never the id. */
const keyOf = (method, params) => `${method} ${JSON.stringify(params ?? {}, Object.keys(params ?? {}).sort())}`;

const answers = new Map();
for (const e of exchanges) answers.set(keyOf(e.method, e.params), e.answer);

const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

/** A request the recording does not contain ends the run, named and non-zero. */
function refuse(id, method, params) {
  const detail = `replay-fixture: no recorded exchange for ${keyOf(method, params)}`;
  if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32601, message: detail } });
  process.stderr.write(`${detail}\n`
    + `this fixture is ${header.what}\n`
    + 'our side sent something the released server was never observed to accept\n');
  process.exit(3);
}

let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { refuse(undefined, '<unparsable>', {}); return; }
    const key = keyOf(msg.method, msg.params);
    if (!answers.has(key)) { refuse(msg.id, msg.method, msg.params); return; }
    const answer = answers.get(key);
    if (answer === null) continue;          // a notification: recorded, no reply
    write({ ...answer, id: msg.id });        // the id is the caller's, as recorded
  }
});

process.stdin.on('end', () => process.exit(0));
