/**
 * A synthetic second device, in this process, for the journeys that need two.
 *
 * Store31 item 3. REC04 (`../in/12-recovery.md:22`) and E2E08's two-device legs
 * need a peer on the far side of the sync path. A real second machine is **not
 * reachable from this sandbox and is not simulated as one**: what this builds is
 * a peer *channel* — the product's own `modules/sync/peer-channel.mjs` server and
 * client, with the client's `exchange` wired straight to the server function in
 * memory. No socket, no port, no second process, and no stub of the product: the
 * handshake, the signatures, the nonces and the freshness windows are the
 * product's own code, and the far side's writes land in a real journal through
 * `modules/sync/journal.mjs`.
 *
 * What is synthetic is the far side's *service*: `apps/server/device-sync.mjs`
 * is not part of this staged tree, so the `handle` the peer server calls is
 * implemented here, to the reply contract `modules/sync/device-client.mjs`
 * states and checks (`:270-299` for a push, `:306-315` for a pull). It decides
 * nothing the product decides; it commits, numbers, and answers.
 *
 * ## Why product code cannot import this
 *
 * Three independent guarantees, in order of strength:
 *
 * 1. **It does not ship.** The applied bundle enumerates its files one by one in
 *    `modules/installer/local-release.mjs`; `runtime/acceptance/**` is not in
 *    that list, so this file is not installed on a user's machine at all.
 * 2. **Nothing points at it.** No file under `bin/`, `modules/`, `apps/` or
 *    `shared/` references `acceptance/fixtures`; the accompanying acceptance case
 *    asserts that by reading the tree, so a future import fails the suite.
 * 3. **It refuses to load outside a test.** The guard below throws on import
 *    unless the acceptance harness set `AIGENTRY_TEST_FIXTURES=1`, so even an
 *    accidental import from product code is a loud failure and never a quiet
 *    second code path.
 */

if (process.env.AIGENTRY_TEST_FIXTURES !== '1') {
  throw new Error(
    'synthetic-peer is a test fixture: it is never part of the product, and it ' +
    'loads only with AIGENTRY_TEST_FIXTURES=1',
  );
}

import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import path from 'node:path';

const string = (x) => typeof x === 'string' && x.length > 0;

/** The same logical key the device client computes (`device-client.mjs:35`). */
const keyOf = ({ source, kind, id }) =>
  `${source}/${kind}/${typeof id === 'number' ? 'n:' : 's:'}${id}`;

/** A fresh ed25519 pair; dummy material, generated per run and never stored. */
const pair = () => generateKeyPairSync('ed25519');

/** The coordinator-shaped document the journal accepts. */
const emptyDoc = () => ({
  version: 2, seq: 0, entities: {}, changes: {}, conflicts: [], quarantine: [],
  refusalsDropped: 0, devices: {}, pending: [], held: [], recoveries: [],
});

/**
 * Build the pair.
 *
 * `modules` is the product's own `modules/sync` directory of the tree under
 * test, imported by the caller so that the fixture never decides which product
 * it is exercising.
 */
export async function syntheticPeer({ root, deviceId = 'device-2', source = 'current', modules }) {
  const { createPeerServer, createPeerClient } = await import(
    path.join(modules, 'peer-channel.mjs'));
  const { openJournal } = await import(path.join(modules, 'journal.mjs'));

  const serverKeys = pair();
  const deviceKeys = pair();
  const scope = { serverId: 'peer-1', storeId: 'store-1', generation: 1 };

  const journal = openJournal(path.join(root, 'peer-journal'), undefined, 'create');
  journal.read();
  let doc = emptyDoc();

  // Every request the far side has already answered, by logical key: REC04's
  // "the committed write remains" is this, and a resend is answered from it.
  const committed = new Map();

  /** Responses dropped on the way back, and the ones that were asked for. */
  const log = { handled: 0, delivered: 0, dropped: 0 };
  let dropNext = false;

  async function handle(request) {
    log.handled += 1;
    if (request.op === 'pull') {
      return {
        status: 'ok',
        deviceId: request.query.device,
        cursor: doc.seq,
        changes: [...committed.values()]
          .filter((row) => row.seq > request.query.since)
          .sort((a, b) => a.seq - b.seq)
          .map((row) => ({
            source: row.delivery.source,
            kind: row.delivery.kind,
            id: row.delivery.id,
            changeId: row.delivery.changeId,
            key: keyOf(row.delivery),
            body: row.delivery.body,
            seq: row.seq,
            revision: row.revision,
          })),
      };
    }

    const delivery = request.delivery;
    const logical = keyOf(delivery);
    const held = committed.get(logical);

    // A resend of a request already committed is answered from what is held and
    // writes nothing a second time. A *different* body under the same logical id
    // is a conflict, never an overwrite (REC04's second half).
    if (held !== undefined) {
      if (held.delivery.changeId === delivery.changeId) {
        return { status: 'unchanged', key: logical, revision: held.revision,
          ack: { changeId: delivery.changeId, commit: held.commit, seq: held.seq } };
      }
      return { status: 'conflict', key: logical, retainedChangeId: delivery.changeId,
        ack: { changeId: delivery.changeId, commit: held.commit, seq: held.seq } };
    }

    // A real commit into a real journal: the token is the journal's own receipt.
    const next = { ...doc, seq: doc.seq + 1 };
    const commit = await journal.commit(next);
    doc = next;
    const row = { delivery, seq: doc.seq, revision: delivery.base + 1, commit };
    committed.set(logical, row);
    return { status: 'committed', key: logical, revision: row.revision,
      ack: { changeId: delivery.changeId, commit, seq: row.seq } };
  }

  const respond = createPeerServer({
    ...scope, privateKey: serverKeys.privateKey,
    devices: new Map([[deviceId, deviceKeys.publicKey]]),
    handle,
  });

  /**
   * The loopback. The server answers in this process; when the response is
   * dropped the far side has already committed and only the reply is lost,
   * which is exactly REC04's injection — not a failure to write.
   */
  const exchange = async (frame) => {
    const reply = await respond(frame);
    if (frame.type === 'commit' && dropNext) {
      dropNext = false;
      log.dropped += 1;
      throw new Error('Peer response lost');
    }
    log.delivered += 1;
    return reply;
  };

  return Object.freeze({
    exchange,
    deviceId,
    source,
    scope,
    serverKey: serverKeys.publicKey,
    devicePrivateKey: deviceKeys.privateKey,
    /** Lose the response to the next committed exchange, once. */
    loseNextResponse() { dropNext = true; },
    /** What the far side durably holds, by logical key. */
    held: () => new Map([...committed].map(([k, row]) =>
      [k, { changeId: row.delivery.changeId, seq: row.seq, commit: row.commit,
        revision: row.revision, body: row.delivery.body }])),
    writes: () => committed.size,
    sequence: () => doc.seq,
    log: () => ({ ...log }),
    journalDir: journal.dir,
    close() { /* in-process only: nothing to tear down */ },
  });
}

export { keyOf, string };
