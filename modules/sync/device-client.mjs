// Portable wire encoding for replica.mjs, which itself imports Node crypto.
const string = x => typeof x === 'string' && x.length > 0;
const index = x => Number.isSafeInteger(x) && x >= 0;
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
function check(ok) {
  if (!ok) throw new Error('Invalid sync data');
}

function canonical(x) {
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  if (record(x)) return '{' + Object.keys(x).sort()
    .map(k => JSON.stringify(k) + ':' + canonical(x[k])).join(',') + '}';
  return JSON.stringify(x);
}

function copy(value) {
  check(safeSyncData(value));
  return JSON.parse(JSON.stringify(value));
}

// Historical bodies can fail current admission rules. Keep them private and
// let sync reject each unsafe delivery before signing, preserving FIFO by key.
function copyLocalState(value) {
  check(safeSyncData(value, { shapeOnly: true }));
  const doc = JSON.parse(JSON.stringify(value));
  check(record(doc) && Array.isArray(doc.edits));
  const edits = doc.edits.map(row => {
    if (!['pending', 'rejected', 'quarantined'].includes(row.status)) return row;
    return { ...row, delivery: { ...row.delivery, body: null } };
  });
  check(safeSyncData({ ...doc, edits }));
  return doc;
}

function key({ source, kind, id, body, changeId }) {
  check(['task', 'note'].includes(kind) && (string(id) || Number.isFinite(id)) &&
    string(changeId) && record(body));
  return source + '/' + kind + '/' + (typeof id === 'number' ? 'n:' : 's:') + id;
}

// journal.mjs checks retained bodies at doc.entities[key].retained[i].body.
const privatePem = /-----BEGIN [^-]*PRIVATE KEY-----/i;
const forbidden = new Set(['privatekey', 'secretkey', 'secret', 'password', 'pwd', 'passwd', 'passphrase',
  'apikey', 'accesstoken', 'refreshtoken', 'credential', 'credentials', 'authorization', 'token']);

// Reject executable serialization hooks before handing edits to the JSON client.
export function safeSyncData(value, { isProxy = () => false, shapeOnly = false,
  journalDepth, replica = false, wire = false } = {}) {
  const seen = new WeakSet();
  try {
    inspect(value, 0, replica ? 'document' : '');
    return true;
  } catch {
    return false;
  }

  function inspect(value, depth, role) {
    if (journalDepth !== undefined) check(depth + journalDepth <= 32);
    if (typeof value === 'string') {
      check(shapeOnly || !privatePem.test(value));
      return;
    }
    if (value === null || typeof value === 'boolean') return;
    if (Number.isFinite(value)) return check(!wire || !Object.is(value, -0));
    check(depth <= 64 && typeof value === 'object' && !isProxy(value) && !seen.has(value));
    seen.add(value);
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    check(array ? proto === Array.prototype : proto === Object.prototype || proto === null);
    let arrayIndex = 0;
    // Keep ordinary d and k fields legal outside a JWK. Never read value.kty.
    const members = array ? null : new Set();
    let rsa = false;
    for (const name of Reflect.ownKeys(value)) {
      if (array && name === 'length') continue;
      check(typeof name === 'string' && (!array || name === String(arrayIndex++)));
      // A change ID like redential produces c:redential. Only exempt index
      // names here, never the values or similarly named user objects.
      const indexed = role === 'changes' && name.startsWith('c:') && name.length > 2;
      const reserved = !shapeOnly && forbidden.has(name.toLowerCase().replace(/[^a-z]/g, ''));
      check(shapeOnly || !privatePem.test(name));
      check(!reserved || indexed);
      const field = Object.getOwnPropertyDescriptor(value, name);
      check(field.enumerable && Object.hasOwn(field, 'value'));
      if (!array && !shapeOnly) {
        const member = name.toLowerCase();
        members.add(member);
        if (member === 'kty' && typeof field.value === 'string') {
          rsa ||= field.value.trim().toUpperCase() === 'RSA';
        }
      }
      inspect(field.value, depth + 1, role === 'document' && name === 'changes' ? 'changes' : '');
      if (reserved) {
        const row = field.value;
        check(record(row) && string(row.deviceId) && string(row.payloadDigest) &&
          index(row.seq) && string(row.key) && row.result?.key === row.key);
      }
    }
    seen.delete(value);
    if (array) check(arrayIndex === value.length);
    else if (members.has('kty')) {
      check(!members.has('d') && !members.has('k'));
      if (rsa) check(!['p', 'q', 'dp', 'dq', 'qi', 'oth'].some(key => members.has(key)));
    }
  }
}

function safeBody(value, journalDepth) {
  return safeSyncData(value, { journalDepth });
}

// Smallest configured journal (layout 1, replica v2) after one enrollment
// and one landing. A nonzero base on an empty journal retains a missing
// side. A matching or stale head would also require its own durable history.
// Never charge other devices, existing bodies or pending work to this edit.
function standaloneJournal(delivery) {
  const { device: deviceId, source, kind, id, changeId, base, body } = delivery;
  const entityKey = key(delivery);
  const seq = 2;
  const digest = '0'.repeat(64);
  const device = { deviceId, source, status: 'approved', quarantined: false, spkiSha256: digest };
  const side = { seq, changeId, deviceId, body, payloadDigest: digest, bodyDigest: digest };
  const entity = { key: entityKey, source, kind, id, head: null, retained: [], history: [] };
  const conflicts = [];
  let result;
  if (base === 0) {
    entity.head = { ...side, revision: 1 };
    entity.history.push({ revision: 1, changeId, seq });
    result = { status: 'committed', key: entityKey, revision: 1 };
  } else {
    const reason = 'missing-base';
    entity.retained.push({ ...side, base, reason });
    conflicts.push({ seq, key: entityKey, changeId, reason });
    result = { status: 'conflict', reason, key: entityKey, headRevision: 0,
      retainedChangeId: changeId, retains: 'both' };
  }
  const change = { payloadDigest: digest, deviceId, key: entityKey, seq, result };
  return { layout: 1, seq, doc: {
    version: 2, seq, entities: { [entityKey]: entity }, changes: { ['c:' + changeId]: change },
    devices: { ['d:' + deviceId]: device }, conflicts, quarantine: [], refusalsDropped: 0,
    pending: [], held: [], recoveries: [],
  } };
}

// Head depth is 5, retained depth is 6. Keep the body-only API for callers
// without delivery metadata. Admission always checks the framed version.
export function fitsJournalBody(body, retained = true, delivery) {
  if ((delivery && !safeSyncData(delivery)) || !safeBody(body, retained ? 6 : 5)) return false;
  const value = delivery ? standaloneJournal({ ...delivery, body }) : body;
  return new TextEncoder().encode(JSON.stringify(value)).length <= 1024 * 1024 - 4096;
}

// http.mjs limits the entire JSON request. Reserve a base64 Ed25519 proof before signing.
function fitsPush(delivery, proof = 'x'.repeat(88)) {
  const json = JSON.stringify({ op: 'push', delivery: { ...delivery, proof } });
  return new TextEncoder().encode(json).length <= 1024 * 1024;
}

const editErrors = new Set(['malformed-delivery', 'bad-changeId', 'bad-kind', 'bad-id',
  'bad-base', 'bad-body', 'invalid-body']);
const accepted = ['committed', 'unchanged', 'conflict'];

// One owner per private state adapter. write replaces the document atomically.
// consume must durably upsert each side by (key, changeId, seq) before resolving.
export function createDeviceClient({ deviceId, source, state, sign, transport, consume,
  intervalMs = 15000 }, beginPull = undefined, ordinaryLocal = undefined) {
  check(string(deviceId) && safeSyncData(deviceId) && ['current', 'legacy'].includes(source) &&
    [state?.read, state?.write, sign, transport, consume].every(fn => typeof fn === 'function') &&
    index(intervalMs) && intervalMs > 0 && intervalMs <= 2147483647);

  function validate(edit) {
    check(record(edit) && edit.device === deviceId && edit.source === source && index(edit.base) &&
      Object.keys(edit).length === 7);
    key(edit);
  }

  // Serialize storage only. An unavailable peer cannot block local saves.
  let tail = Promise.resolve();
  function access(fn, save = false) {
    const operation = tail.then(async () => {
      const saved = await state.read();
      const doc = saved === null ? { version: 1, deviceId, source, since: 0, blocked: false, edits: [] }
        : copyLocalState(saved);
      check(doc.version === 1 && doc.deviceId === deviceId && doc.source === source &&
        index(doc.since) && typeof doc.blocked === 'boolean' && Array.isArray(doc.edits));
      const ids = new Set();
      for (const { delivery, status } of doc.edits) {
        validate(delivery);
        check(!ids.has(delivery.changeId) && ['pending', 'rejected', 'quarantined', ...accepted].includes(status));
        ids.add(delivery.changeId);
      }
      const result = fn(doc);
      if (save) await state.write(copyLocalState(doc));
      return result;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  let running = false, timer, flight, generation = 0;
  async function enqueue(input, beforeAppend) {
    let edit;
    try {
      edit = copy(input);
    } catch {
      throw new Error('Invalid sync data');
    }
    check(record(edit) && Object.keys(edit).every(k =>
      ['changeId', 'kind', 'id', 'base', 'body', 'device', 'source'].includes(k)));
    const delivery = { device: deviceId, source, ...edit };
    validate(delivery);
    const status = await access(doc => {
      // The state read has settled. Keep the guard and local write in one turn.
      if (beforeAppend !== undefined) check(beforeAppend() === true);
      const prior = doc.edits.find(row => row.delivery.changeId === delivery.changeId);
      if (prior) {
        check(canonical(prior.delivery) === canonical(delivery));
        return prior.status;
      }
      check(fitsJournalBody(delivery.body, true, delivery) && fitsPush(delivery));
      const status = doc.blocked ? 'quarantined' : 'pending';
      doc.edits.push({ delivery, status });
      return status;
    }, true);
    if (running && status === 'pending') wake();
    return status;
  }

  async function quarantine(active, local) {
    await access(doc => {
      if (local) check(active());
      doc.blocked = true;
      for (const row of doc.edits) if (row.status === 'pending') row.status = 'quarantined';
    }, true);
    return 'quarantined';
  }

  async function sync(epoch, pass) {
    const local = pass.local;
    const active = () => epoch === generation;
    async function request(op, payload, fields) {
      const proof = await sign(new TextEncoder().encode(canonical(payload)));
      check(string(proof) && active());
      if (op === 'push' && !fitsPush(fields, proof)) {
        return { status: 'rejected', reason: 'invalid-body', ack: null };
      }
      const message = { ...fields, proof };
      const frame = op === 'push' ? { op, delivery: message } : { op, query: message };
      const result = local ? await transport(frame, active, pass) : await transport(frame, active);
      check(active() && safeSyncData(result, { wire: true }) && record(result));
      return JSON.parse(JSON.stringify(result));
    }

    const { edits, since, blocked } = await access(doc => doc);
    if (blocked) return 'quarantined';
    // Rebuild dependencies in FIFO order on each reconnect, including after restart.
    const denied = new Set();
    const queued = new Set();
    for (const { delivery, status } of edits) {
      if (!active()) return 'stopped';
      if (status === 'rejected') denied.add(key(delivery));
      if (status !== 'pending' || denied.has(key(delivery)) || queued.has(key(delivery))) continue;

      // A saved edit may already have a head receipt. Only the server
      // knows whether a head-sized edit needs conflict retention.
      const result = fitsJournalBody(delivery.body, false, delivery) && fitsPush(delivery)
        ? await request('push', delivery, copy(delivery))
        : { status: 'rejected', reason: 'invalid-body', ack: null };
      if (result.status === 'quarantined') return quarantine(active, local);
      if (result.status === 'queued') {
        // Legacy unbound replies stop the pass without authorizing a pull.
        if (result.changeId === undefined && result.ack === undefined && result.key === undefined) return 'queued';
        check(result.ack === null && result.changeId === delivery.changeId &&
          (result.key === undefined || result.key === key(delivery)));
        queued.add(key(delivery));
        continue;
      }
      const { ack } = result;
      if (result.status === 'rejected') {
        check(ack === null && (result.changeId === undefined || result.changeId === delivery.changeId) &&
          (result.key === undefined || result.key === key(delivery)));
        denied.add(key(delivery));
        // Unknown denials only defer this key for the current pass.
        if (!editErrors.has(result.reason)) continue;
      } else {
        check(accepted.includes(result.status) && result.key === key(delivery) &&
          ack?.changeId === delivery.changeId && string(ack.commit) && index(ack.seq) && ack.seq > 0);
        if (result.status === 'conflict') check(result.retainedChangeId === delivery.changeId);
        else check(result.revision === delivery.base + (result.status === 'committed' ? 1 : 0));
      }
      await access(doc => {
        const row = doc.edits.find(item => item.delivery.changeId === delivery.changeId);
        check(active() && row?.status === 'pending' && canonical(row.delivery) === canonical(delivery));
        row.status = result.status;
      }, true);
    }

    if (!active()) return 'stopped';
    const query = { device: deviceId, since };
    // Capture the observer before transport. A later grant cannot inherit this pull.
    const batch = beginPull?.(since);
    const result = await request('pull', { pull: true, ...query }, query);
    if (local && !active()) return 'stopped';
    if (result.status === 'quarantined') return quarantine(active, local);
    if (result.status === 'rejected') return 'rejected';
    check(result.status === 'ok' && result.deviceId === deviceId && index(result.cursor) &&
      result.cursor >= since && Array.isArray(result.changes));
    let previous = since;
    for (const side of result.changes) {
      check(side.source === source && side.key === key(side) &&
        safeBody(side.body, side.retained === true ? 5 : 4) &&
        index(side.seq) && side.seq > previous && side.seq <= result.cursor &&
        (side.retained === true ? side.revision === null :
          side.retained === undefined && index(side.revision) && side.revision > 0));
      previous = side.seq;
    }
    if (batch?.commit) {
      if (!active()) return 'stopped';
      if (result.changes.some(side => queued.has(side.key))) return 'queued';
      // One serialized turn owns both signed writes and synchronous delivery.
      await access(doc => {
        check(active() && !doc.blocked && doc.since === since);
        check(batch.commit(doc, result, active) === true);
      });
      if (!active()) return 'stopped';
    } else {
      // An interrupted local batch must match even on an empty or gap-only pull.
      batch?.validate(result.changes);
      for (const side of result.changes) {
        if (!active()) return 'stopped';
        // Do not project an older head over a queued edit or advance past it.
        if (queued.has(side.key)) return 'queued';
        check(await consume(copy(side)) !== false);
        await access(doc => { check(active()); doc.since = side.seq; }, true);
      }
      if (result.cursor > previous) await access(doc => { check(active()); doc.since = result.cursor; }, true);
    }
    if (queued.size) return 'queued';
    return denied.size ? 'rejected' : 'ok';
  }

  function reconnect() {
    // A manual pass may predate start(). Adopt its original deadline only
    // if it still belongs to this generation.
    if (flight?.local && running && flight.epoch !== generation) {
      flight.cancel?.();
      flight = undefined;
    }
    if (!flight) {
      const epoch = generation;
      const local = ordinaryLocal?.() === true;
      const pass = { epoch, local, automatic: local && running };
      flight = pass;
      pass.promise = sync(epoch, pass).catch(() => epoch === generation ? 'retry' : 'stopped')
        .finally(() => { if (flight === pass) flight = undefined; });
    } else if (flight.local && running && !flight.automatic) {
      flight.automatic = true;
      flight.arm?.();
    }
    return flight.promise;
  }

  // Own a handle only while it is pending. Forget it before clearing it.
  function disarm() {
    const pending = timer;
    timer = undefined;
    if (pending !== undefined) clearTimeout(pending);
  }

  function schedule(run) {
    const scheduled = setTimeout(() => {
      if (timer !== scheduled) return;
      timer = undefined; // It fired, so there is nothing left to clear.
      run();
    }, intervalMs);
    timer = scheduled;
  }

  function wake() {
    disarm();
    const epoch = generation;
    return reconnect().then(status => {
      if (running && generation === epoch) {
        disarm();
        if (status === 'quarantined') running = false;
        else if (ordinaryLocal?.()) {
          schedule(() => { if (running && generation === epoch) wake(); });
        } else schedule(wake);
      }
      return status;
    });
  }

  function stop() {
    generation++;
    running = false;
    disarm();
    if (flight?.automatic) {
      const prior = flight;
      flight = undefined;
      prior.cancel?.();
    }
  }

  return { enqueue, reconnect, start() { running = true; return wake(); }, stop,
    snapshot: () => access(copy) };
}
