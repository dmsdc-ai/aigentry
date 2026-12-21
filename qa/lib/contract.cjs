'use strict';
/**
 * Shape checks for the shared v4 contract.
 *
 * Every validator returns a list of human readable problems, one per violated
 * clause, so a report says which field broke rather than "schema invalid".
 * Unknown extra fields are never a problem: the contract requires unknown
 * fields to be preserved, so this file only ever checks for what must exist.
 */

const SOURCES = ['current', 'legacy'];
const KINDS = ['task', 'note'];
const TASK_STATUS = ['todo', 'doing', 'review', 'done'];
const TASK_PRIORITY = ['high', 'mid', 'low'];

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isString = value => typeof value === 'string';

/** GET /api/state */
function validateState(body) {
  const problems = [];
  if (!isObject(body)) return ['GET /api/state did not return a JSON object'];
  if (body.schemaVersion !== 1) problems.push(`schemaVersion must be 1, got ${JSON.stringify(body.schemaVersion)}`);
  if (typeof body.slots !== 'number') problems.push(`slots must be a number, got ${JSON.stringify(body.slots)}`);
  if (!isString(body.storeId)) problems.push(`storeId must be a string, got ${JSON.stringify(body.storeId)}`);
  for (const key of ['records', 'conflicts', 'sessions', 'hosts', 'devices']) {
    if (!Array.isArray(body[key])) problems.push(`${key} must be an array, got ${JSON.stringify(body[key])}`);
  }
  if (!isObject(body.capabilities)) problems.push('capabilities must be an object');
  else if (typeof body.capabilities.sessions !== 'boolean') {
    problems.push(`capabilities.sessions must be a boolean, got ${JSON.stringify(body.capabilities.sessions)}`);
  }
  if (Array.isArray(body.records)) {
    body.records.forEach((record, index) => problems.push(...validateRecord(record, `records[${index}]`)));
  }
  if (Array.isArray(body.conflicts)) {
    body.conflicts.forEach((entry, index) => problems.push(...validateConflict(entry, `conflicts[${index}]`)));
  }
  return problems;
}

function validateRecord(record, where) {
  const problems = [];
  if (!isObject(record)) return [`${where} is not an object`];
  if (!SOURCES.includes(record.source)) problems.push(`${where}.source must be current or legacy, got ${JSON.stringify(record.source)}`);
  if (!KINDS.includes(record.kind)) problems.push(`${where}.kind must be task or note, got ${JSON.stringify(record.kind)}`);
  if (!isString(record.id) || record.id.length === 0) problems.push(`${where}.id must be a non-empty string`);
  if (!Number.isInteger(record.revision) || record.revision < 1) problems.push(`${where}.revision must be a positive integer, got ${JSON.stringify(record.revision)}`);
  if (!isObject(record.body)) problems.push(`${where}.body must be an object`);
  else problems.push(...validateBody(record.kind, record.body, `${where}.body`));
  return problems;
}

function validateConflict(entry, where) {
  const problems = [];
  if (!isObject(entry)) return [`${where} is not an object`];
  if (typeof entry.slot !== 'number') problems.push(`${where}.slot must be a number`);
  if (!isString(entry.changeId)) problems.push(`${where}.changeId must be a string`);
  if (!SOURCES.includes(entry.source)) problems.push(`${where}.source must be current or legacy`);
  if (!KINDS.includes(entry.kind)) problems.push(`${where}.kind must be task or note`);
  if (!isString(entry.id)) problems.push(`${where}.id must be a string`);
  if (!Number.isInteger(entry.base)) problems.push(`${where}.base must be an integer`);
  if (!Number.isInteger(entry.head)) problems.push(`${where}.head must be an integer`);
  if (!isObject(entry.body)) problems.push(`${where}.body must be an object`);
  return problems;
}

/** Task and note bodies. Extra fields are allowed and must survive a round trip. */
function validateBody(kind, body, where) {
  const problems = [];
  if (kind === 'task') {
    for (const field of ['title', 'project', 'note']) {
      if (!isString(body[field])) problems.push(`${where}.${field} must be a string`);
    }
    if (!TASK_STATUS.includes(body.status)) problems.push(`${where}.status must be one of ${TASK_STATUS.join('|')}, got ${JSON.stringify(body.status)}`);
    if (!TASK_PRIORITY.includes(body.priority)) problems.push(`${where}.priority must be one of ${TASK_PRIORITY.join('|')}, got ${JSON.stringify(body.priority)}`);
  } else if (kind === 'note') {
    for (const field of ['title', 'project', 'body', 'tags']) {
      if (!isString(body[field])) problems.push(`${where}.${field} must be a string`);
    }
    if (body.taskId !== undefined && !isString(body.taskId)) problems.push(`${where}.taskId must be a string when present`);
  }
  return problems;
}

/** POST /api/change and POST /api/resolve responses. */
function validateChangeResponse(body) {
  const problems = [];
  if (!isObject(body)) return ['the change response is not a JSON object'];
  if (!('receipt' in body)) problems.push('the change response has no receipt');
  if (typeof body.conflict !== 'boolean') problems.push(`conflict must be a boolean, got ${JSON.stringify(body.conflict)}`);
  return problems;
}

/** GET /api/session-state */
function validateSessionState(body) {
  const problems = [];
  if (!isObject(body)) return ['GET /api/session-state did not return a JSON object'];
  if (!Array.isArray(body.sessions)) problems.push('sessions must be an array');
  if (!Array.isArray(body.hosts)) problems.push('hosts must be an array');
  if (!isObject(body.capabilities) || typeof body.capabilities.sessions !== 'boolean') {
    problems.push('capabilities.sessions must be a boolean');
  }
  if (Array.isArray(body.sessions)) {
    body.sessions.forEach((session, index) => {
      const where = `sessions[${index}]`;
      if (!isObject(session)) return problems.push(`${where} is not an object`);
      for (const field of ['id', 'role', 'cli', 'taskId', 'state', 'host']) {
        if (!isString(session[field])) problems.push(`${where}.${field} must be a string`);
      }
      if (!Array.isArray(session.log) || !session.log.every(isString)) problems.push(`${where}.log must be an array of strings`);
      return undefined;
    });
  }
  if (Array.isArray(body.hosts)) {
    body.hosts.forEach((host, index) => {
      const where = `hosts[${index}]`;
      if (!isObject(host)) return problems.push(`${where} is not an object`);
      for (const field of ['id', 'name', 'state']) {
        if (!isString(host[field])) problems.push(`${where}.${field} must be a string`);
      }
      if (!Array.isArray(host.capabilities) || !host.capabilities.every(isString)) {
        problems.push(`${where}.capabilities must be an array of strings`);
      }
      return undefined;
    });
  }
  return problems;
}

/** Non-2xx responses must be JSON { error }. */
function validateErrorResponse(body) {
  if (!isObject(body)) return ['an error response must be a JSON object'];
  return isString(body.error) ? [] : [`an error response must carry a string 'error' field, got ${JSON.stringify(body.error)}`];
}

module.exports = {
  validateState,
  validateRecord,
  validateConflict,
  validateBody,
  validateChangeResponse,
  validateSessionState,
  validateErrorResponse,
  TASK_STATUS,
  TASK_PRIORITY,
};
