'use strict';
/**
 * Aigentry workbench — Obsidian client (task #1366).
 *
 * One interface, not a second one: the view embeds the *same* local web UI that
 * the desktop and mobile clients load, served by the local aigentry server over
 * a fixed loopback URL. The plugin owns the frame, the safety rules and the
 * vault handoff; it does not re-implement the workbench, does not talk to
 * /api/change and does not read note contents.
 *
 * Hard rules enforced here:
 *   - the frame may only ever point at a validated loopback origin
 *     (http://127.0.0.1:PORT, http://localhost:PORT or http://[::1]:PORT, with
 *     no path, query, fragment or credentials). Anything else is refused and
 *     the frame is never mounted;
 *   - the frame is sandboxed down to scripts, forms and its own origin, so the
 *     embedded page can neither navigate the Obsidian window nor open one; if
 *     it still manages to leave the allowed origin, the guard unmounts it and
 *     reports a blocked navigation instead of following it;
 *   - the only vault action is opening an existing note by link path through
 *     the workspace. No vault file is ever read, enumerated or sent anywhere;
 *   - no process is started, nothing is downloaded, no dependency is required.
 *     When the server is not running, the view says so and tells the user which
 *     launcher to run; starting it stays a user action.
 *
 * Plain CommonJS on purpose: Obsidian loads main.js directly, so there is no
 * build step and no bundler to trust. `obsidian` is resolved lazily so the pure
 * helpers at the bottom stay importable by the offline tests, which have no
 * Obsidian runtime.
 */

/** Fixed, non-negotiable frame policy. */
const VIEW_TYPE = 'aigentry-workbench';
const VIEW_TITLE = 'Aigentry workbench';
const VIEW_ICON = 'layout-dashboard';
const DEFAULT_PORT = 7777;
/** Loopback literals only: no DNS name can be aimed at another host. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const MIN_PORT = 1024;
const MAX_PORT = 65535;
const MAX_URL_CHARS = 64;
/** Sandbox: scripts and forms for the app, same-origin for the guard. Nothing that can escape the frame. */
const FRAME_SANDBOX = 'allow-scripts allow-forms allow-same-origin';
const PROBE_PATH = '/api/state';
const GUARD_INTERVAL_MS = 2000;
/** The one message the embedded page may ask the plugin for. */
const OPEN_NOTE_MESSAGE = 'aigentry:open-note';
const MAX_VAULT_PATH_CHARS = 255;

const DEFAULT_SETTINGS = Object.freeze({
  serverUrl: 'http://127.0.0.1:' + DEFAULT_PORT,
  openNotesInVault: true,
});

/* ------------------------------------------------------------------ *
 * Pure helpers. No Obsidian, no DOM, no I/O - these are the tested core.
 * ------------------------------------------------------------------ */

/**
 * Validate a server URL. Returns { ok: true, origin, url } for a safe fixed
 * loopback address, or { ok: false, reason } with the exact refusal. Fails
 * closed: an unparsable, non-http, non-loopback, port-less, path-carrying or
 * credential-carrying value is refused, never repaired into something nearby.
 */
function parseLoopbackUrl(value) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
    return { ok: false, reason: 'Enter a URL such as http://127.0.0.1:' + DEFAULT_PORT };
  }
  if (value.length > MAX_URL_CHARS) return { ok: false, reason: 'URL is too long' };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, reason: 'Not a URL: expected http://127.0.0.1:' + DEFAULT_PORT };
  }
  if (parsed.protocol !== 'http:') return { ok: false, reason: 'Only http:// on loopback is allowed' };
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, reason: 'A URL with credentials is refused' };
  if (!LOOPBACK_HOSTS.includes(parsed.hostname)) {
    return { ok: false, reason: 'Host must be ' + LOOPBACK_HOSTS.join(', ') + ' - no other host is reachable from this view' };
  }
  if (parsed.port === '') return { ok: false, reason: 'A port is required, for example :' + DEFAULT_PORT };
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    return { ok: false, reason: 'Port must be between ' + MIN_PORT + ' and ' + MAX_PORT };
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'The URL must be a bare origin: no path, query or fragment' };
  }
  const origin = parsed.protocol + '//' + parsed.hostname + ':' + port;
  return { ok: true, origin, port, url: origin + '/' };
}

/**
 * Settings as the plugin will actually use them. Unknown and malformed fields
 * fall back to the default instead of propagating, and the result reports
 * whether anything had to be repaired so the user can be told once.
 */
function sanitizeSettings(stored) {
  const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const notes = [];
  let serverUrl = DEFAULT_SETTINGS.serverUrl;
  if (Object.hasOwn(raw, 'serverUrl')) {
    const parsed = parseLoopbackUrl(raw.serverUrl);
    if (parsed.ok) serverUrl = parsed.origin;
    else notes.push('Saved server URL refused (' + parsed.reason + '); using ' + DEFAULT_SETTINGS.serverUrl);
  }
  let openNotesInVault = DEFAULT_SETTINGS.openNotesInVault;
  if (Object.hasOwn(raw, 'openNotesInVault')) {
    if (typeof raw.openNotesInVault === 'boolean') openNotesInVault = raw.openNotesInVault;
    else notes.push('Saved "open notes in vault" was not a boolean; using the default');
  }
  return { settings: { serverUrl, openNotesInVault }, notes };
}

/**
 * True only for a GET /api/state body in the shared contract shape. The view
 * uses this to tell "the server answered" from "something else is on that
 * port", and it is a gate, not a parser: nothing is coerced.
 */
function isStateShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.slots !== 'number' || !Number.isFinite(value.slots)) return false;
  for (const key of ['records', 'conflicts', 'sessions', 'hosts', 'devices']) {
    if (!Array.isArray(value[key])) return false;
  }
  const capabilities = value.capabilities;
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return false;
  if (typeof capabilities.sessions !== 'boolean') return false;
  return typeof value.storeId === 'string';
}

/** One short line describing a reachable store, for the view header. */
function describeState(state) {
  const conflicts = state.conflicts.length;
  return state.records.length + ' records · ' + state.slots + ' slots · ' +
    (conflicts === 0 ? 'no conflicts' : conflicts + ' conflict' + (conflicts === 1 ? '' : 's')) +
    (state.capabilities.sessions ? ' · sessions live' : ' · sessions off');
}

/**
 * A vault-relative markdown path the plugin is willing to *open*. Rejects
 * absolute paths, traversal, URLs, backslashes, control characters, hidden
 * segments and anything that is not a .md file. Opening still goes through the
 * workspace, which can only reach files that already exist in this vault.
 */
function isOpenableVaultPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VAULT_PATH_CHARS) return false;
  if (value !== value.trim()) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  if (value.startsWith('/') || value.includes('://') || value.includes('//')) return false;
  if (!value.toLowerCase().endsWith('.md')) return false;
  return value.split('/').every(segment =>
    segment.length > 0 && segment !== '.' && segment !== '..' && !segment.startsWith('.'));
}

/**
 * The vault handoff a message from the embedded page may request, or null when
 * the message is anything else. Origin is checked by the caller against the one
 * allowed origin; this checks the payload itself.
 */
function readOpenNoteMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.type !== OPEN_NOTE_MESSAGE) return null;
  if (!isOpenableVaultPath(data.path)) return null;
  return { path: data.path };
}

/* ------------------------------------------------------------------ *
 * Obsidian runtime. Only defined when the host API is present.
 * ------------------------------------------------------------------ */

// snapshot begin
/** Explicit opt-in read-only snapshot view. Never opened or loaded automatically. */
const SNAPSHOT_VIEW_TYPE = 'aigentry-workbench-snapshot';
const SNAPSHOT_TITLE = 'Aigentry 작업대 스냅샷 (읽기 전용)';
function snapshotSummary(state) {
  const conflicts = state.conflicts.length;
  return '읽기 전용 스냅샷 · 기록 ' + state.records.length + ' · 슬롯 ' + state.slots +
    (conflicts ? ' · 충돌 ' + conflicts : ' · 충돌 없음');
}
// snapshot end
let obsidian = null;
try {
  // Obsidian provides this module to plugins at load time; absent under tests.
  obsidian = require('obsidian');
} catch {
  obsidian = null;
}

// snapshot begin
function inertDocumentText(source) {
  const tags = new Set(['html', 'head', 'title', 'body', 'p', 'div', 'span',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'pre', 'br', 'hr', 'meta']);
  const stack = [];
  let text = '';
  let offset = 0;
  const token = /<[^<>]*>/y;
  while (offset < source.length) {
    if (source[offset] !== '<') {
      const end = source.indexOf('<', offset);
      const next = end < 0 ? source.length : end;
      if (!stack.includes('head') && !stack.includes('title')) text += source.slice(offset, next);
      offset = next;
      continue;
    }
    token.lastIndex = offset;
    const match = token.exec(source);
    if (!match) return null;
    const part = match[0];
    offset = token.lastIndex;
    if (/^<!doctype html\s*>$/i.test(part)) {
      if (match.index !== 0) return null;
      continue;
    }
    const parsed = /^<(\/?)([a-z][a-z0-9]*)([\s\S]*?)>$/i.exec(part);
    if (!parsed) return null;
    const [, close, name, attrs] = parsed;
    const tag = name.toLowerCase();
    if (!tags.has(tag)) return null;
    if (close) {
      if (attrs.trim() || stack.pop() !== tag) return null;
    } else {
      // No URLs, styles, handlers, refresh, custom elements or active content.
      const allowed = !attrs.trim() ||
        (tag === 'html' && /^\s+lang\s*=\s*["'][a-z-]+["']\s*$/i.test(attrs)) ||
        (tag === 'meta' && /^\s+charset\s*=\s*["']utf-8["']\s*$/i.test(attrs));
      if (!allowed || (tag === 'meta' && !/charset/i.test(attrs))) return null;
      if (!['br', 'hr', 'meta'].includes(tag)) stack.push(tag);
      if (stack.length > 64) return null;
    }
    if (['p', 'div', 'li', 'br', 'hr', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) text += '\n';
  }
  if (stack.length) return null;
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (all, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()];
    const value = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
      ? String.fromCodePoint(value) : '\ufffd';
  }).trim();
}

/** Fixed loopback GET: no redirects, credentials, cookie jar, proxy or subrequests. */
function readLocalDocument(parsed, ownCancel) {
  return new Promise(resolve => {
    let request;
    let timer;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      resolve(result);
    };
    const fail = () => finish({ ok: false });
    try {
      const url = new URL(parsed.url);
      // Pin localhost to loopback rather than permit an external DNS result.
      const hostname = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '');
      request = require('http').request({ hostname, port: url.port, path: '/', method: 'GET',
        agent: false, maxHeaderSize: 16384,
        headers: { Host: url.host, Accept: 'text/html', 'Accept-Encoding': 'identity' } }, response => {
        const headers = response.headers;
        // Conservatively respect all framing restrictions, including ones we cannot evaluate.
        if (response.statusCode !== 200 || headers.location || headers.refresh ||
            headers['x-frame-options'] || /(?:^|[;,])\s*frame-ancestors\b/i.test(headers['content-security-policy'] || '') ||
            !/^text\/html(?:\s*;\s*charset\s*=\s*utf-8)?\s*$/i.test(headers['content-type'] || '')) {
          response.destroy(); fail(); return;
        }
        // Encoded or large HTML belongs to the existing browser route, never
        // to the bounded static renderer. Do not decompress or buffer it here.
        if (headers['content-encoding']) {
          finish({ ok: true, text: null }); response.destroy(); return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 65536) { finish({ ok: true, text: null }); response.destroy(); return; }
          chunks.push(chunk);
        });
        response.on('error', fail);
        response.on('aborted', fail);
        response.on('end', () => {
          if (!response.complete) { fail(); return; }
          try {
            const bytes = require('buffer').Buffer.concat(chunks);
            const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            finish({ ok: true, text: inertDocumentText(source) });
          } catch { fail(); }
        });
      });
      request.on('error', fail);
      timer = setTimeout(fail, 5000);
      ownCancel(fail);
      if (!settled) request.end();
    } catch { fail(); }
  });
}
// snapshot end
let AigentryWorkbenchPlugin = null;

if (obsidian && obsidian.Plugin) {
  const { ItemView, Notice, Plugin, PluginSettingTab, Setting, requestUrl } = obsidian;

// snapshot begin
let nativeSequence = 0;
function mountNative(body, raw, resume, reconnect, live, announce, clearNotice) {
const document = body.ownerDocument;
if (!document) throw Error('Detached container');
const prefix = 'aigentry-native-' + (++nativeSequence) + '-';
const shell = document.createElement('div');
shell.className = 'aigentry-native';
shell.lang = 'ko';
const root = document.createElement('div');
root.className = 'root';
// The leaf owns the already-attached announcer across renderer replacements.
let disposed = false;
const isNarrow = () => shell.clientWidth <= 700;
const persist = { mode: 'memory' };
const terminalText = '';
const unavailable = { disabled: true, title: '읽기 전용' };
const RESUME_FILTERS = ['view','projectId','statusFilter','query','noteQuery','sessFilter','hostId','queueScope'];
function refreshState() {
  const keys = ['storeId','pane','taskId','taskSource','noteId','noteSource','sessionId', ...RESUME_FILTERS];
  const conflict = selectedConflict && { kind: selectedConflict.kind, id: selectedConflict.id,
    source: sourceOf(selectedConflict), slot: selectedConflict.slot, changeId: selectedConflict.changeId };
  reconnect({ ...Object.fromEntries(keys.map(key => [key, state[key]])), conflict });
}
function snapshotLabel() {
  if (!state.lastSync) return '스냅샷 시각 미확인';
  try { return '스냅샷 ' + new Date(state.lastSync).toLocaleTimeString('ko-KR') + ' 기준'; } catch (e) { return '스냅샷'; }
}
// Duplicate identities make selection and focus ambiguous, so the snapshot is refused.
function uniqueIdentities(snap) {
  const distinct = (rows, key) => {
    const seen = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const value = key(obj(row));
      if (value === '') continue;
      if (seen.has(value)) return false;
      seen.add(value);
    }
    return true;
  };
  return distinct(snap.sessions, row => str(row.id)) && distinct(snap.hosts, row => str(row.id)) &&
    distinct(snap.conflicts, row => String(row.slot)) && distinct(snap.conflicts, row => str(row.changeId));
}
// Keep a refreshed selection only when the same identity is proven present.
function restoreSelection(prev) {
  // Lost identities per view kind; only the visible view decides the pane and the sentence.
  const lost = {};
  for (const kind of ['task', 'note']) {
    const id = str(prev[kind + 'Id']);
    if (!id) continue;
    const rec = state.records.find(row => matches(row, kind, id, str(prev[kind + 'Source']) || 'current'));
    if (rec) { state[kind + 'Id'] = rec.id; state[kind + 'Source'] = sourceOf(rec); }
    else { state[kind + 'Id'] = state[kind + 'Source'] = ''; lost[kind] = true; }
  }
  const sessionId = str(prev.sessionId);
  if (sessionId && state.sessions.some(x => x.id === sessionId)) state.sessionId = sessionId;
  else if (sessionId) { state.sessionId = ''; lost.sess = true; }
  const wanted = prev.conflict;
  // A carried conflict counts only for the record still selected; any other is discarded silently.
  const here = wanted && state[wanted.kind + 'Id'] === wanted.id && state[wanted.kind + 'Source'] === wanted.source ? wanted : null;
  const conflict = here ? state.conflicts.find(c => matches(c, here.kind, here.id, here.source) &&
    c.slot === here.slot && c.changeId === here.changeId) || null : null;
  const recordKept = !!here && !!recordOf(here.kind, here.id, here.source);
  const conflictLost = !!here && here.changeId !== null && !conflict;
  if (conflictLost && !recordKept) lost[here.kind] = true;
  // A dropped conflict on a kept record leaves a selection that matches no conflict, so none is shown.
  selectedConflict = conflict || (recordKept ? { kind: here.kind, id: here.id, source: here.source, slot: null, changeId: null } : null);
  const kind = { bench: 'task', know: 'note' }[state.view];
  const proven = state.view === 'sess' ? !!sessionId && state.sessionId === sessionId
    : !!kind && !!str(prev[kind + 'Id']) && state[kind + 'Id'] === str(prev[kind + 'Id']) &&
      (!here || here.kind !== kind || (!!conflict && conflict.kind === kind && conflict.id === state[kind + 'Id']) ||
        (!conflict && recordKept && here.kind === kind && here.id === state[kind + 'Id'] && here.source === state[kind + 'Source']));
  const dropped = lost[state.view === 'sess' ? 'sess' : kind] === true;
  state.pane = prev.pane === 'detail' && proven && !dropped ? 'detail' : 'list';
  if (dropped) return '새로고침 후 선택한 항목을 확인할 수 없어 목록으로 돌아왔습니다.';
  return conflictLost && here.kind === kind ? '선택한 충돌을 더 이상 확인할 수 없습니다. 항목은 그대로 표시합니다.' : '';
}
const VIEWS = [
  { id: 'bench', label: '작업대', icon: 'bench' },
  { id: 'sess', label: '세션', icon: 'session' },
  { id: 'know', label: '지식', icon: 'book' },
  { id: 'sync', label: '동기화', icon: 'sync' },
  { id: 'host', label: '호스트', icon: 'host' },
];
const STATUS = { todo: '할 일', doing: '진행 중', review: '검토', done: '완료' };
const PRIORITY = { high: '높음', mid: '보통', low: '낮음' };
const FIELDS = { task: ['title', 'project', 'status', 'priority', 'note'], note: ['title', 'project', 'tags', 'body', 'taskId'] };
const FIELD_LABEL = { title: '제목', project: '프로젝트', status: '상태', priority: '우선순위', note: '메모', tags: '태그', body: '본문', taskId: '연결된 작업' };
const KIND_LABEL = { task: '작업', note: '노트' };
const SSTATE = {
  approval: { label: '승인 대기', icon: 'shield', cls: 'blue' },
  running: { label: '실행 중', icon: 'play', cls: 'ink' },
  paused: { label: '일시정지', icon: 'pause', cls: 'line' },
  hold: { label: '멈춤 · HOLD', icon: 'hold', cls: 'amber' },
  idle: { label: '대기', icon: 'clock', cls: 'line' },
  done: { label: '완료', icon: 'check', cls: '' },
};
const MAX_TITLE = 120;
const MAX_TEXT = 4000;
const QUEUE_KINDS = { task: true, note: true };

/* ───────── 신뢰할 수 없는 응답을 다루는 변환기 ───────── */
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : '');
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : typeof v === 'string' && /^-?[0-9]+$/.test(v) ? Number(v) : 0);
const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const strList = (v) => arr(v).map(str).filter((x) => x !== '');
function ago(ms) {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 0 || diff < 45000) return '방금';
  if (diff < 3600000) return Math.round(diff / 60000) + '분 전';
  if (diff < 86400000) return Math.round(diff / 3600000) + '시간 전';
  try { return new Date(ms).toLocaleDateString('ko-KR'); } catch (e) { return ''; }
}
const MODE_LABEL = { idb: 'IndexedDB', ls: '로컬 저장소', memory: '메모리만 · 저장 안 됨' };
function normRecord(raw, fromCache) {
  const row = obj(raw);
  const kind = str(row.kind);
  const id = str(row.id);
  if (!QUEUE_KINDS[kind] || !id) return null;
  const record = { source: row.source === 'legacy' ? 'legacy' : 'current', kind, id, revision: num(row.revision), body: obj(row.body) };
  // Normalization can otherwise turn an unknown source or string revision into a candidate.
  if (kind === 'note' && id.startsWith('work-context-')) {
    record.contextHead = row.source === 'current' && Number.isSafeInteger(row.revision) && row.revision > 0
      && (!fromCache || row.contextHead === true);
    if (fromCache && record.contextHead) record.contextStamp = str(row.contextStamp);
  }
  return record;
}
function normConflict(raw) {
  const row = obj(raw);
  const kind = str(row.kind);
  const id = str(row.id);
  if (!QUEUE_KINDS[kind] || !id) return null;
  return {
    slot: num(row.slot), changeId: str(row.changeId), source: row.source === 'legacy' ? 'legacy' : 'current',
    id, kind, base: num(row.base), head: num(row.head), body: obj(row.body),
  };
}
function normSession(raw) {
  const row = obj(raw);
  const id = str(row.id);
  if (!id) return null;
  return { id, role: str(row.role), cli: str(row.cli), taskId: str(row.taskId), state: str(row.state), host: str(row.host), log: strList(row.log) };
}
function normHost(raw) {
  const row = obj(raw);
  const id = str(row.id);
  if (!id) return null;
  return { id, name: str(row.name) || id, state: str(row.state), capabilities: strList(row.capabilities) };
}
function normDevice(raw) {
  const row = obj(raw);
  const id = str(row.id);
  if (!id && !str(row.name)) return null;
  return { id: id, name: str(row.name) || id, role: str(row.role) || str(row.kind), state: str(row.state), seen: str(row.lastSeen) || str(row.at) };
}
function normState(raw, fromCache = false) {
  const row = obj(raw);
  return {
    schemaVersion: num(row.schemaVersion),
    slots: num(row.slots),
    storeId: str(row.storeId),
    records: arr(row.records).map(record => normRecord(record, fromCache)).filter(Boolean),
    conflicts: arr(row.conflicts).map(normConflict).filter(Boolean),
    sessions: arr(row.sessions).map(normSession).filter(Boolean),
    hosts: arr(row.hosts).map(normHost).filter(Boolean),
    devices: arr(row.devices).map(normDevice).filter(Boolean),
    desktopEditor: Object.hasOwn(row, 'desktopEditor') && row.desktopEditor === true,
    capabilities: { sessions: obj(row.capabilities).sessions === true },
  };
}

/* ───────── 상태: 서버 응답 + 이 기기의 대기열 ───────── */
const state = {
  view: 'bench', pane: 'list',
  online: true,
  loaded: false, loadError: null, refreshing: false, actionBusy: false,
  schemaVersion: 0, slots: 0, storeId: '',
  desktopEditor: false,
  records: [], conflicts: [], sessions: [], hosts: [], devices: [], capabilities: { sessions: false },
  projectId: 'all', statusFilter: 'all', query: '', taskId: '', taskSource: '',
  noteId: '', noteSource: '', noteQuery: '', sessionId: '', sessFilter: 'all', hostId: '',
  queueScope: 'all', pickerOpen: false, newSession: { role: '', cli: '', host: '' },
  drafts: {}, formError: null, creating: null,
  queue: [], audit: [], preserved: {}, seq: 1, lastSync: 0, swState: '',
};

/* ───────── DOM 도우미: 문자열은 항상 텍스트 노드로만 들어간다 ───────── */
const SVG_NS = 'http://www.w3.org/2000/svg';
function appendKids(el, kids) {
  for (const kid of kids) {
    if (kid == null || kid === false) continue;
    if (Array.isArray(kid)) appendKids(el, kid);
    else el.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }
}
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  const props = attrs || {};
  for (const key of Object.keys(props)) {
    const value = props[key];
    if (value == null || value === false || key === 'value') continue;
    if (key === 'class') el.className = value;
    else if (['id','for','list','name','aria-describedby'].includes(key)) el.setAttribute(key, prefix + value);
    else if (key.startsWith('on')) {
      if (!props.disabled) el.addEventListener(key.slice(2), event => {
        if (!disposed && root.contains(el)) { clearNotice(); value(event); }
      });
    }
    else if (key === 'checked' || key === 'disabled' || key === 'open') el[key] = true;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  appendKids(el, kids);
  if (props.value != null) el.value = props.value; // select는 option이 붙은 뒤에 값 지정
  return el;
}
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const key of Object.keys(attrs || {})) el.setAttribute(key, String(attrs[key]));
  appendKids(el, kids);
  return el;
}
function icon(name, cls) {
  return s('svg', { class: 'ic' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', focusable: 'false' }, s('use', { href: '#' + prefix + 'i-' + name }));
}
function mark(cls) {
  return s('svg', { class: cls || '', viewBox: '0 0 32 32', 'aria-hidden': 'true', focusable: 'false' }, s('use', { href: '#' + prefix + 'i-mark' }));
}
function statusGlyph(status, size) {
  const px = size || 16;
  const svg = s('svg', { width: px, height: px, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
  if (status === 'done') {
    appendKids(svg, [s('circle', { cx: 8, cy: 8, r: 6.5, fill: '#0d1017' }), s('path', { d: 'M5 8.3l2 2 4-4.4', fill: 'none', stroke: '#f6f4ef', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })]);
  } else if (status === 'doing') {
    appendKids(svg, [s('circle', { cx: 8, cy: 8, r: 5.75, fill: 'none', stroke: '#1f44ff', 'stroke-width': 1.5 }), s('path', { d: 'M8 2.25a5.75 5.75 0 010 11.5z', fill: '#1f44ff' })]);
  } else if (status === 'review') {
    appendKids(svg, [s('circle', { cx: 8, cy: 8, r: 5.75, fill: 'none', stroke: '#1f44ff', 'stroke-width': 1.5 }), s('circle', { cx: 8, cy: 8, r: 2.4, fill: '#1f44ff' })]);
  } else {
    svg.appendChild(s('circle', { cx: 8, cy: 8, r: 5.75, fill: 'none', stroke: '#8b8f9a', 'stroke-width': 1.5 }));
  }
  return svg;
}

/* ───────── 조회 ───────── */
const recordsOf = (kind) => state.records.filter((r) => r.kind === kind);
const sourceOf = row => row.source === 'legacy' ? 'legacy' : 'current';
const matches = (row, kind, id, source) => row.kind === kind && row.id === id && sourceOf(row) === source;
function recordOf(kind, id, source) {
  const row = state.records.find(row => matches(row, kind, id, source || 'current'));
  return row || (!source && state.records.find(row => matches(row, kind, id, 'legacy'))) || null;
}
let selectedConflict = null;
function detailConflict(kind, id, source) {
  const selected = selectedConflict;
  if (!selected || !matches(selected, kind, id, source)) return conflictOf(kind, id, source);
  return state.conflicts.find(c => matches(c, kind, id, source) &&
    c.slot === selected.slot && c.changeId === selected.changeId) || null;
}
const conflictOf = (kind, id, source = 'current') => state.conflicts.find(c => matches(c, kind, id, source)) || null;
const opOf = (kind, id, source = 'current') => state.queue.find(op => op.storeId === state.storeId && matches(op, kind, id, source)) || null;
const selectedRecord = kind => recordOf(kind, state[kind + 'Id'], state[kind + 'Source']);
function rowFid(prefix, rec) {
  const duplicate = isLegacy(rec) && recordOf(rec.kind, rec.id, 'current');
  return (duplicate ? 'legacy:' : '') + prefix + ':' + rec.id;
}
function ownerLabel(row) {
  return '저장소 ' + (row.storeId ?? state.storeId) + ' · ' + (isLegacy(row) ? '레거시' : '현재') +
    ' · ' + KIND_LABEL[row.kind] + ' ' + row.id;
}
const field = (rec, name) => str(obj(rec.body)[name]);
const titleOf = (rec) => field(rec, 'title') || '(제목 없음)';
const tagList = (text) => String(text).split(',').map((t) => t.trim()).filter(Boolean);
const sessionMeta = (sess) => (Object.hasOwn(SSTATE, sess.state) && SSTATE[sess.state]) || { label: sess.state || '상태 알 수 없음', icon: 'clock', cls: 'line' };
const hostById = (id) => state.hosts.find((x) => x.id === id) || null;
const hostLabel = (id) => { const host = hostById(id); return host ? host.name : id || '호스트 미지정'; };
function ambiguousTask(id) {
  return !!id && !!recordOf('task', id, 'current') && !!recordOf('task', id, 'legacy');
}
const uniqueTask = id => ambiguousTask(id) ? null : recordOf('task', id);
const sessionsForTask = task => uniqueTask(task.id) !== task
  ? [] : state.sessions.filter(session => session.taskId === task.id);
const approvals = () => state.sessions.filter((x) => x.state === 'approval');
const isLegacy = (rec) => rec.source === 'legacy';
const histories = new Map();
const untagged = new WeakSet();
// Old rows share the original current disk key. Once ownership is ambiguous,
// leave that row untouched and use a source-qualified key for new writes.
function separateHistory() {
  const history = state.preserved;
  for (const rec of state.records) {
    if (!isLegacy(rec)) continue;
    const key = historyKey(rec.kind, rec.id, 'current');
    if (untagged.has(history[key])) {
      history['unknown:' + key] = history[key];
      delete history[key];
    }
  }
}
function historyFor(storeId) {
  if (!histories.has(storeId)) histories.set(storeId, {});
  return histories.get(storeId);
}
const historyKey = (kind, id, source) => (source === 'legacy' ? 'legacy:' : '') + kind + ':' + id;
const preservedOf = (kind, id, source) => arr(state.preserved[historyKey(kind, id, source)]);
function linkedTaskFor(note) {
  const id = field(note, 'taskId');
  return id && uniqueTask(id);
}
function projectNames() {
  const seen = new Set();
  for (const rec of state.records) { const name = field(rec, 'project'); if (name) seen.add(name); }
  return Array.from(seen).sort((a, b) => a.localeCompare(b, 'ko'));
}
function snapshot(kind, rec) {
  const snap = {};
  for (const name of FIELDS[kind]) snap[name] = field(rec, name);
  return snap;
}
function show(name, value) {
  if (name === 'status') return (Object.hasOwn(STATUS, value) && STATUS[value]) || value || '(비어 있음)';
  if (name === 'priority') return (Object.hasOwn(PRIORITY, value) && PRIORITY[value]) || value || '(비어 있음)';
  return value || '(비어 있음)';
}
const fieldNames = (names) => names.map((f) => FIELD_LABEL[f] || f).join(', ');
function diffFields(kind, left, right) {
  return FIELDS[kind].filter((name) => str(obj(left)[name]) !== str(obj(right)[name]));
}
function filteredTasks() {
  const query = state.query.trim().toLowerCase();
  return recordsOf('task').filter((t) => {
    if (state.projectId !== 'all' && field(t, 'project') !== state.projectId) return false;
    if (state.statusFilter !== 'all' && field(t, 'status') !== state.statusFilter) return false;
    if (!query) return true;
    return (t.id + ' ' + field(t, 'title') + ' ' + field(t, 'note')).toLowerCase().includes(query);
  });
}
function filteredNotes() {
  const query = state.noteQuery.trim().toLowerCase();
  return recordsOf('note').filter((n) => {
    if (state.projectId !== 'all' && field(n, 'project') !== state.projectId) return false;
    if (!query) return true;
    return (n.id + ' ' + field(n, 'title') + ' ' + field(n, 'tags') + ' ' + field(n, 'body')).toLowerCase().includes(query);
  });
}
const filteredSessions = () => state.sessions.filter((x) => state.sessFilter === 'all' || x.state === state.sessFilter);
const desktopConflictHint = '읽기 전용 · 이 화면에서는 충돌을 정리할 수 없습니다';
function keepSelections() {
  for (const kind of ['task', 'note']) {
    const row = selectedRecord(kind) || recordsOf(kind)[0];
    state[kind + 'Id'] = row?.id || '';
    state[kind + 'Source'] = row?.source || '';
  }
  if (!state.sessions.some((x) => x.id === state.sessionId)) state.sessionId = state.sessions.length ? state.sessions[0].id : '';
  if (!hostById(state.hostId)) state.hostId = state.hosts.length ? state.hosts[0].id : '';
  if (state.projectId !== 'all' && !projectNames().includes(state.projectId)) state.projectId = 'all';
}
function applyState(data, fromCache) {
  state.schemaVersion = data.schemaVersion;
  state.slots = data.slots;
  if (state.storeId !== data.storeId) {
    selectedConflict = null;
    state.taskId = state.noteId = state.taskSource = state.noteSource = '';
  }
  state.storeId = data.storeId;
  state.preserved = historyFor(state.storeId);
  if (state.formError && state.formError.storeMismatch && state.creating && state.creating.storeId === state.storeId) {
    state.formError = null;
  }
  state.records = data.records;
  separateHistory();
  state.conflicts = data.conflicts;
  state.sessions = data.sessions;
  // Older snapshots inferred agent-sessions from a listing. Require a fresh report.
  state.hosts = fromCache
    ? data.hosts.map(host => ({
        ...host,
        capabilities: host.capabilities.filter(capability => capability !== 'agent-sessions'),
      }))
    : data.hosts;
  state.devices = data.devices;
  state.desktopEditor = data.desktopEditor === true;
  state.capabilities = data.capabilities;
  state.loaded = true;
  if (!fromCache) { state.lastSync = Date.now(); state.loadError = null; }
  keepSelections();
}
// Reject incomplete responses before normalization can silently remove rows.
function uniqueHeads(rows) {
  const seen = new Set();
  for (const row of rows) {
    const key = JSON.stringify([sourceOf(row), row.kind, str(row.id)]);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}
function validSnapshot(raw) {
  const validRow = row => row && (row.kind === 'task' || row.kind === 'note') &&
    (row.source === 'current' || row.source === 'legacy') && str(row.id).trim() && obj(row.body) === row.body;
  const natural = n => Number.isSafeInteger(n) && n >= 0;
  return typeof raw.storeId === 'string' && raw.storeId.trim() &&
    Array.isArray(raw.records) && raw.records.every(row => validRow(row) && natural(row.revision) && row.revision > 0) && uniqueHeads(raw.records) &&
    Array.isArray(raw.conflicts) && raw.conflicts.every(row => validRow(row) && natural(row.slot) &&
      natural(row.base) && natural(row.head) && typeof row.changeId === 'string' && row.changeId.trim());
}
function draftKey(kind, rec) {
  if (rec.isNew) return kind + ':';
  // Keep existing current-record draft keys stable.
  const key = [state.storeId, kind, rec.id];
  if (isLegacy(rec)) key.push('legacy');
  return JSON.stringify(key);
}
function createButton(kind) {
  const button = h('button', { type: 'button', class: 'btn', 'data-fid': 'new:' + kind,
    ...unavailable }, icon('plus'), '새 ' + KIND_LABEL[kind]);
  return button;
}
function findFid(fid) {
  return Array.from(root.querySelectorAll('[data-fid]')).find((el) => el.dataset.fid === fid) || null;
}
function focusOwner(el) {
  for (let node = el; node && node !== root; node = node.parentElement) {
    if (node.dataset?.owner) return node.dataset.owner;
  }
  return null;
}
function captureFocus() {
  const active = document.activeElement;
  if (!active || !root.contains(active) || !active.dataset || !active.dataset.fid) return null;
  let start = null;
  let end = null;
  try { start = active.selectionStart; end = active.selectionEnd; } catch (error) { /* 선택 범위가 없는 요소 */ }
  return { fid: active.dataset.fid, owner: focusOwner(active), start, end };
}
function render(focusFid) {
  const kept = captureFocus();
  const scrolls = Object.create(null);
  for (const el of root.querySelectorAll('[data-scroll]')) scrolls[el.dataset.scroll] = el.scrollTop;
  root.replaceChildren(h('button', { type: 'button', class: 'skip', onclick: () => findFid('view-head')?.focus() }, '본문으로 건너뛰기'), buildApp());
  for (const el of root.querySelectorAll('[data-scroll]')) if (scrolls[el.dataset.scroll]) el.scrollTop = scrolls[el.dataset.scroll];
  const fid = focusFid || (kept && kept.fid);
  if (!fid) return;
  const target = findFid(fid);
  if (!target || target.disabled || (!focusFid && kept.owner !== focusOwner(target))) {
    if (kept?.owner) {
      const heading = findFid('detail-head') || findFid('view-head');
      heading?.focus();
      live.textContent = '선택한 항목이나 편집 상태가 변경되었습니다. ' +
        (heading?.getAttribute('aria-label') || heading?.textContent || '');
    }
    return;
  }
  target.focus({ preventScroll: !focusFid });
  if (!focusFid && kept && typeof kept.start === 'number' && typeof target.setSelectionRange === 'function') {
    try { target.setSelectionRange(kept.start, kept.end); } catch (error) { /* 범위를 지원하지 않는 입력 */ }
  }
}
function buildApp() {
  const view = VIEWS.find((v) => v.id === state.view) || VIEWS[0];
  const body = { bench: benchView, sess: sessionsView, know: knowledgeView, sync: syncView, host: hostsView }[view.id]();
  return h('div', { class: 'app', id: 'app', 'data-view': view.id, 'data-pane': state.pane },
    rail(), topbar(view), h('div', { class: 'view', id: 'app-main', tabindex: '-1', role: 'region', 'aria-label': view.label }, body), foot());
}
function rail() {
  const counts = { sess: state.capabilities.sessions ? approvals().length : 0, sync: state.queue.length + state.conflicts.length };
  return h('nav', { class: 'rail', 'aria-label': '주요 화면' },
    h('div', { class: 'rail-mark' }, mark()),
    VIEWS.map((v) => h('button', { type: 'button', 'aria-current': v.id === state.view ? 'page' : null, 'data-fid': 'nav:' + v.id, title: v.label, onclick: () => goView(v.id) },
      icon(v.icon), h('span', { class: 't' }, v.label),
      counts[v.id] ? h('span', { class: 'cnt' + (v.id === 'sync' && state.conflicts.length ? ' warn' : '') }, counts[v.id],
        h('span', { class: 'sr' }, v.id === 'sess' ? '건 승인 대기' : '건 동기화 대기')) : null)));
}
function topbar(view) {
  const pending = state.queue.length;
  const conflicts = state.conflicts.length;
  let sub;
  if (view.id === 'bench') sub = (state.projectId === 'all' ? '전체 프로젝트' : state.projectId) + ' · 작업 ' + recordsOf('task').length;
  else if (view.id === 'sess') sub = state.capabilities.sessions ? '마지막 보고 · 세션 ' + state.sessions.length + ' · 승인 대기 ' + approvals().length : '세션 이용 불가';
  else if (view.id === 'know') sub = '노트 ' + recordsOf('note').length;
  else if (view.id === 'sync') sub = state.desktopEditor
    ? snapshotLabel()
    : state.lastSync ? '마지막 동기화 ' + ago(state.lastSync) : '아직 동기화하지 않음';
  else sub = state.hosts.length ? '마지막 보고 · 호스트 ' + state.hosts.length : '호스트 정보 없음';
  return h('header', { class: 'top' },
    h('h1', { tabindex: '-1', 'data-fid': 'view-head' }, view.label), h('span', { class: 'sub' }, sub), h('span', { class: 'grow' }),
    conflicts ? h('button', { type: 'button', class: 'pill bad', 'data-fid': 'top:conf', onclick: () => goView('sync') }, icon('branch'), '충돌 ' + conflicts) : null,
    pending ? h('button', { type: 'button', class: 'pill warn', 'data-fid': 'top:queue', onclick: () => goView('sync') }, icon('clock'), '대기 ' + pending) : null,
    state.hosts.length ? h('button', { type: 'button', class: 'pill hide-narrow', 'data-fid': 'top:host', 'aria-label': '기본 호스트 ' + hostLabel(state.hostId), onclick: () => goView('host') }, icon('host'), '기본 ' + hostLabel(state.hostId)) : null,
    h('button', {
      type: 'button', class: 'pill' + (state.online ? '' : ' off'), 'data-fid': 'top:online',
      title: '다시 불러오기', disabled: state.refreshing,
      onclick: refreshState,
    }, h('span', { class: 'led' }), state.refreshing ? '불러오는 중' : '읽기 전용 스냅샷',
      h('span', { class: 'sr' }, ' · 다시 불러오기')));
}
function foot() {
  const left = [state.storeId ? '저장소 ' + state.storeId : '저장소 미확인', '스키마 v' + state.schemaVersion,
    '기록 ' + state.records.length, '슬롯 ' + state.slots, MODE_LABEL[persist.mode]].join(' · ');
  return h('footer', { class: 'foot' },
    h('span', null, left),
    h('span', { class: 'keys' }, h('kbd', null, '1'), '–', h('kbd', null, '5'), ' 화면  ', h('kbd', null, '/'), ' 검색  ', h('kbd', null, '↑'), h('kbd', null, '↓'), ' 목록  ', ' · 읽기 전용'));
}

/* 공용 조각 */
function chip(label, pressed, onclick, fid, count) {
  return h('button', { type: 'button', class: 'chip', 'aria-pressed': String(pressed), 'data-fid': fid, onclick }, label, count != null ? h('b', null, count) : null);
}
function sessBadge(sess) {
  const meta = sessionMeta(sess);
  return h('span', { class: 'bdg ' + meta.cls }, sess.state === 'running' ? h('span', { class: 'pulse' }) : icon(meta.icon), meta.label);
}
function syncBadge(kind, rec) {
  if (conflictOf(kind, rec.id, rec.source)) return h('span', { class: 'bdg red' }, icon('branch'), '충돌');
  const op = opOf(kind, rec.id, rec.source);
  if (op && op.fatal) return h('span', { class: 'bdg red' }, icon('alert'), (state.desktopEditor ? '결과 미확인' : '전송 실패'));
  return op ? h('span', { class: 'bdg amber' }, icon('clock'), '대기열') : null;
}
function syncChip(kind, rec) {
  return syncBadge(kind, rec) || (state.online ? h('span', { class: 'bdg blue' }, icon('check'), state.desktopEditor ? '읽기 전용' : '동기화됨') : h('span', { class: 'bdg line' }, '오프라인 · 보낼 변경 없음'));
}
function legacyBadge(rec) {
  return isLegacy(rec) ? h('span', { class: 'bdg amber' }, '레거시 · 읽기 전용') : null;
}
function listKeys(event) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const items = Array.from(event.currentTarget.querySelectorAll('.row-item'));
  const index = items.indexOf(document.activeElement);
  const next = index < 0 ? null : items[index + (event.key === 'ArrowDown' ? 1 : -1)];
  if (next) { event.preventDefault(); next.focus(); }
}
function searchBox(label, value, oninput) {
  return h('div', { class: 'search' }, icon('search'),
    h('input', { type: 'search', 'aria-label': label, placeholder: label, value, autocomplete: 'off', spellcheck: 'false', maxlength: 80, 'data-fid': 'search', oninput }));
}
function currentRowFid() {
  if (state.view === 'sess') return 'sess:' + state.sessionId;
  const kind = state.view === 'bench' ? 'task' : 'note';
  const rec = selectedRecord(kind);
  return rec && rowFid(kind, rec);
}
function backButton() {
  return h('button', { type: 'button', class: 'btn quiet back', 'data-fid': 'back', onclick: () => { state.pane = 'list'; render(currentRowFid()); } }, icon('back'), '목록');
}
function selectRow(patch) {
  selectedConflict = null;
  const narrow = isNarrow();
  Object.assign(state, patch, { pane: 'detail', formError: null, creating: null });
  render(narrow ? 'detail-head' : null);
}
function goView(id, patch) {
  state.view = id;
  state.pane = 'list';
  state.formError = null;
  state.creating = null;
  Object.assign(state, patch || {});
  render();
}
function openTask(id, source = recordOf('task', id)?.source) { goView('bench', { taskId: id, taskSource: source, pane: 'detail', statusFilter: 'all', query: '' }); render('detail-head'); }
function openNote(id, source = recordOf('note', id)?.source) { goView('know', { noteId: id, noteSource: source, pane: 'detail', noteQuery: '' }); render('detail-head'); }
function openSession(id) { goView('sess', { sessionId: id, pane: 'detail', sessFilter: 'all' }); render('detail-head'); }
function openRecord(kind, id, source, conflict = null) {
  if (conflict && !state.conflicts.includes(conflict)) return;
  selectedConflict = conflict;
  if (kind === 'task') openTask(id, source); else openNote(id, source);
}
function loadingOrEmpty(message) {
  if (!state.loaded) return h('div', { class: 'empty' }, state.loadError ? '불러오지 못했습니다 · ' + state.loadError : '불러오는 중…',
    state.loadError ? h('button', { type: 'button', class: 'btn', 'data-fid': 'retry', onclick: () => refreshState() }, '다시 시도') : null);
  return h('div', { class: 'empty' }, message);
}

/* ───────── 작업대 ───────── */
function benchView() {
  return h('div', { class: 'wb' }, projectSide(), taskListPane(), taskDetailPane());
}
function projectSide() {
  const entry = (id, label) => {
    const open = recordsOf('task').filter((t) => (id === 'all' || field(t, 'project') === id) && field(t, 'status') !== 'done').length;
    return h('button', { type: 'button', 'aria-current': state.projectId === id ? 'true' : null, 'data-fid': 'proj:' + id, onclick: () => { state.projectId = id; render(); } },
      h('span', null, label), h('span', { class: 'n' }, open, h('span', { class: 'u' }, ' 미완료')));
  };
  const names = projectNames();
  return h('aside', { class: 'side', 'aria-label': '프로젝트' },
    entry('all', '전체 프로젝트'),
    h('span', { class: 'lbl' }, '프로젝트 · ' + names.length),
    names.length ? names.map((name) => entry(name, name)) : h('p', { class: 'sep' }, '기록에 프로젝트 값이 없습니다.'));
}
function taskRow(t) {
  const sessions = sessionsForTask(t);
  const status = field(t, 'status');
  const priority = field(t, 'priority');
  return h('li', null, h('button', { type: 'button', class: 'row-item', 'aria-current': t.id === state.taskId && t.source === state.taskSource && !state.creating ? 'true' : null, 'data-fid': rowFid('task', t), 'data-owner': draftKey('task', t), onclick: () => selectRow({ taskId: t.id, taskSource: t.source }) },
    statusGlyph(status),
    h('span', { class: 'ri-body' },
      h('span', { class: 'ri-top' }, h('span', { class: 'mono id' }, t.id), h('span', { class: 'ri-title' }, titleOf(t))),
      h('span', { class: 'ri-meta' }, show('status', status), field(t, 'project') ? [' · ', field(t, 'project')] : null,
        priority ? ' · 우선 ' + show('priority', priority) : null,
        sessions.length ? ['마지막 보고 ', sessBadge(sessions[0])] : null, legacyBadge(t), syncBadge('task', t)))));
}
function taskListPane() {
  const list = h('ul', { 'aria-label': '작업 목록', onkeydown: listKeys });
  const count = h('span', { class: 'hint' });
  const clear = () => { Object.assign(state, { statusFilter: 'all', query: '' }); render('search'); };
  const fill = () => {
    const rows = filteredTasks();
    count.textContent = rows.length + '건';
    list.replaceChildren(...(rows.length ? rows.map(taskRow)
      : [h('li', { class: 'empty' }, recordsOf('task').length ? '조건에 맞는 작업이 없습니다.' : state.loaded ? '아직 작업이 없습니다.' : '불러오는 중…',
        recordsOf('task').length ? h('button', { type: 'button', class: 'btn', 'data-fid': 'reset', onclick: clear }, '필터 지우기') : null)]));
  };
  fill();
  const inProject = recordsOf('task').filter((t) => state.projectId === 'all' || field(t, 'project') === state.projectId);
  const statusChip = (id, label) => chip(label, state.statusFilter === id, () => { state.statusFilter = id; render(); }, 'st:' + id,
    id === 'all' ? inProject.length : inProject.filter((t) => field(t, 'status') === id).length);
  const names = projectNames();
  return h('section', { class: 'pane-list', 'aria-label': '작업' },
    h('div', { class: 'pane-head' },
      h('div', { class: 'only-compact' }, h('select', { 'aria-label': '프로젝트', 'data-fid': 'projsel', value: state.projectId,
        onchange: (e) => { const id = e.target.value; state.projectId = id === 'all' || names.includes(id) ? id : 'all'; render(); } },
        h('option', { value: 'all' }, '전체 프로젝트'), names.map((name) => h('option', { value: name }, name)))),
      h('div', { class: 'row' }, searchBox('작업 검색', state.query, (e) => { state.query = e.target.value; fill(); }),
        createButton('task')),
      h('div', { class: 'chips' }, statusChip('all', '전체'), Object.keys(STATUS).map((id) => statusChip(id, STATUS[id]))),
      count),
    h('div', { class: 'scroll', 'data-scroll': 'tasks' }, list));
}
function taskDetailPane() {
  const creating = state.creating && state.creating.kind === 'task' ? state.creating : null;
  const t = creating || selectedRecord('task');
  if (!t) return h('section', { class: 'pane-detail', 'aria-label': '작업 상세' }, backButton(), loadingOrEmpty('왼쪽에서 작업을 고르세요.'));
  return h('section', { class: 'pane-detail', 'aria-label': '작업 상세', 'data-scroll': draftKey('task', t), 'data-owner': draftKey('task', t) },
    h('div', { class: 'detail' },
      h('div', { class: 'd-head' },
        backButton(), h('span', { class: 'mono id' }, t.id),
        h('span', { class: 'bdg' }, statusGlyph(field(t, 'status'), 13), show('status', field(t, 'status'))),
        field(t, 'project') ? h('span', { class: 'bdg line' }, field(t, 'project')) : null,
        legacyBadge(t), syncChip('task', t), h('span', { class: 'bdg line' }, 'rev ' + t.revision)),
      h('h2', { class: 'd-title', tabindex: '-1', 'data-fid': 'detail-head', 'aria-label': titleOf(t) + ' · ' + ownerLabel(t) }, titleOf(t)),
      conflictBlock('task', t),
      editForm('task', t),
      storedTextSection('task', t),
      knowledgeSection(t),
      sessionSection(t)));
}
const FORM_SPEC = {
  task: [{ f: 'title', type: 'text' }, [{ f: 'status', type: 'select', options: STATUS }, { f: 'priority', type: 'select', options: PRIORITY }],
    { f: 'project', type: 'text', hint: '프로젝트 이름' }, { f: 'note', type: 'area', rows: 6 }],
  note: [{ f: 'title', type: 'text' }, { f: 'project', type: 'text', hint: '프로젝트 이름' }, { f: 'tags', type: 'text', hint: '쉼표로 구분' }, { f: 'body', type: 'area', rows: 11 }],
};
function editForm(kind, rec, onProjectInput) {
  const draft = snapshot(kind, rec);
  const locked = true;
  const error = null;
  const control = (spec) => {
    const id = 'f-' + spec.f;
    const common = { id, 'data-fid': id, disabled: locked, value: draft[spec.f] };
    let input;
    if (spec.type === 'select') {
      const current = str(draft[spec.f]);
      const unknown = current && !Object.prototype.hasOwnProperty.call(spec.options, current);
      input = h('select', Object.assign({ disabled: true }, common),
        unknown ? h('option', { value: current }, current + ' · 알 수 없는 값') : null,
        Object.keys(spec.options).map((value) => h('option', { value }, spec.options[value])));
    } else if (spec.type === 'area') {
      input = h('textarea', Object.assign({ rows: spec.rows, maxlength: MAX_TEXT, disabled: true }, common));
    } else {
      const invalid = spec.f === 'title' && error;
      input = h('input', Object.assign({ type: 'text', maxlength: spec.f === 'title' ? MAX_TITLE : 200, autocomplete: 'off',
        'aria-invalid': invalid ? 'true' : null, 'aria-describedby': invalid ? 'f-error' : null, list: spec.f === 'project' ? 'projects' : null,
        disabled: true }, common));
    }
    return h('div', { class: 'fld' }, h('label', { class: 'lbl', for: id }, (FIELD_LABEL[spec.f] || spec.f) + (spec.hint ? ' · ' + spec.hint : '')), input);
  };
  return h('div', { class: 'form' },
    FORM_SPEC[kind].map((spec) => (Array.isArray(spec) ? h('div', { class: 'two' }, spec.map(control)) : control(spec))),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', ...unavailable, 'data-fid': 'save' }, '저장'),
      h('span', { class: 'hint' }, '읽기 전용')));
}
function storedTextSection(kind, rec) {
  const spec = FORM_SPEC[kind].find((entry) => !Array.isArray(entry) && entry.type === 'area');
  const value = spec ? field(rec, spec.f) : '';
  if (!value) return null;
  return h('section', { class: 'sec', 'aria-label': '저장된 원문' },
    h('span', { class: 'lbl' }, (FIELD_LABEL[spec.f] || spec.f) + ' · 저장된 원문'),
    h('p', { class: 'box tight txt' }, value));
}
function conflictBlock(kind, rec) {
  const conflict = detailConflict(kind, rec.id, rec.source);
  if (!conflict) return null;
  const serverBody = obj(rec.body);
  const mineBody = obj(conflict.body);
  const diff = diffFields(kind, mineBody, serverBody);
  const column = (title, body, cls) => h('div', { class: 'ver ' + cls }, h('div', { class: 'ver-h' }, title),
    diff.length ? diff.map((name) => h('div', { class: 'ver-f' }, h('span', { class: 'k' }, FIELD_LABEL[name] || name), h('span', { class: 'v' }, show(name, str(obj(body)[name])))))
      : h('span', { class: 'hint' }, '내용이 같습니다.'));
  return h('section', { class: 'conflict', 'aria-label': '동기화 충돌 · ' + ownerLabel(rec), 'data-owner': JSON.stringify([draftKey(kind, rec), conflict.slot, conflict.changeId]) },
    h('div', { class: 'conflict-h' }, icon('branch'), h('strong', null, '같은 항목이 양쪽에서 바뀌었습니다'),
      h('span', null, '슬롯 ' + conflict.slot + ' · 충돌 당시 base ' + conflict.base + ' → head ' + conflict.head + (state.desktopEditor ? ' · ' + desktopConflictHint : '. 어느 쪽을 골라도 다른 버전은 보존본으로 남습니다.'))),
    h('div', { class: 'vers' }, column('제출된 버전 · 출처 미확인', mineBody, 'mine'), column('저장된 버전 · head ' + rec.revision, serverBody, 'theirs')),
    null);
}
function knowledgeSection(t) {
  const notes = recordsOf('note');
  const attached = notes.filter(note => field(note, 'taskId') === t.id && linkedTaskFor(note) === t);
  return h('section', { class: 'sec', 'aria-label': '컨텍스트 지식' },
    h('span', { class: 'lbl' }, '컨텍스트 지식 · ' + attached.length),
    attached.length ? h('div', { class: 'attach' }, attached.map((n) => h('button', { type: 'button', class: 'chip', 'data-fid': rowFid('kn', n), 'aria-label': titleOf(n) + ' · ' + ownerLabel(n), onclick: () => openNote(n.id, n.source) }, icon('book'), titleOf(n))))
      : h('p', { class: 'hint' }, '붙인 노트가 없습니다.'),
    notes.length ? h('details', { class: 'picker', open: state.pickerOpen, ontoggle: (e) => { state.pickerOpen = e.currentTarget.open; } },
      h('summary', { 'data-fid': 'picker' }, '지식 선택'),
      notes.map((n) => h('label', null,
        h('input', { type: 'checkbox', checked: attached.includes(n), disabled: true, 'data-fid': rowFid('att', n), 'aria-label': titleOf(n) + ' · ' + ownerLabel(n) }),
        h('span', null, titleOf(n)), h('small', null, isLegacy(n) ? '레거시 · 변경 불가' : field(n, 'project') || n.id))))
      : null);
}

/* ───────── 세션·승인 ───────── */
function sessionsBlocked() {
  return h('div', { class: 'empty' }, h('span', { class: 'bdg amber' }, icon('alert'), '세션 이용 불가'),
    h('p', null, '세션 기능을 사용할 수 없습니다 (capabilities.sessions = false).'),
    h('p', { class: 'hint' }, '세션 목록과 작업자 배치를 확인할 수 없습니다.'),
    h('button', { type: 'button', class: 'btn', 'data-fid': 'sess:refresh', disabled: !state.online, onclick: () => refreshState() }, icon('sync'), '다시 확인'));
}
function approvalBlock(sess) {
  const disabled = true;
  return h('div', { class: 'approval', role: 'group', 'aria-label': sess.id + ' 승인' },
    h('h3', null, icon('shield'), '마지막 보고 · 승인 대기 · ' + (sess.role || sess.id)),
    h('p', { class: 'hint' }, '읽기 전용'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn primary', disabled, 'data-fid': 'ap:approve' }, icon('check'), '승인'),
      h('button', { type: 'button', class: 'btn', disabled, 'data-fid': 'ap:stop' }, icon('stop'), '중지'),
      state.online ? null : h('span', { class: 'hint' }, '오프라인에서는 결정을 보낼 수 없습니다.')));
}
function sessionSection(t) {
  const sessions = sessionsForTask(t);
  if (!state.capabilities.sessions) {
    return h('section', { class: 'sec', 'aria-label': '연결된 세션' }, h('span', { class: 'lbl' }, '연결된 세션'),
      h('p', { class: 'hint' }, '세션 목록을 확인할 수 없습니다.'));
  }
  if (!sessions.length) {
    return h('section', { class: 'sec', 'aria-label': '연결된 세션' }, h('span', { class: 'lbl' }, '연결된 세션'), h('p', { class: 'hint' }, '마지막 보고에 연결된 세션이 없습니다.'));
  }
  return h('section', { class: 'sec', 'aria-label': '연결된 세션' },
    h('div', { class: 'sec-h' }, h('span', { class: 'lbl' }, '연결된 세션 · ' + sessions.length),
      h('button', { type: 'button', class: 'linkbtn', 'data-fid': 'opensess', onclick: () => openSession(sessions[0].id) }, '세션 열기')),
    sessions.map((sess) => h('div', { class: 'box tight row' }, h('span', { class: 'mono' }, sess.id), h('span', null, sess.role), sessBadge(sess),
      h('span', { class: 'hint' }, hostLabel(sess.host) + (sess.cli ? ' · ' + sess.cli : '') + ' · 마지막 보고'))),
    sessions.filter((x) => x.state === 'approval').map(approvalBlock));
}
function sessionRow(sess) {
  const t = uniqueTask(sess.taskId);
  const meta = sessionMeta(sess);
  return h('li', null, h('button', { type: 'button', class: 'row-item', 'aria-current': sess.id === state.sessionId ? 'true' : null, 'data-fid': 'sess:' + sess.id, onclick: () => selectRow({ sessionId: sess.id }) },
    icon(meta.icon),
    h('span', { class: 'ri-body' },
      h('span', { class: 'ri-top' }, h('span', { class: 'mono id' }, sess.id), h('span', { class: 'ri-title' }, (sess.role || '역할 미지정') + (t ? ' · ' + titleOf(t) : sess.taskId ? ' · ' + sess.taskId : ''))),
      h('span', { class: 'ri-meta' }, sessBadge(sess), hostLabel(sess.host), sess.cli ? [' · ', sess.cli] : null))));
}
function sessionsView() {
  if (!state.capabilities.sessions) {
    return h('div', { class: 'md' },
      h('section', { class: 'pane-list', 'aria-label': '세션' }, sessionsBlocked()),
      h('section', { class: 'pane-detail', 'aria-label': '세션 상세' }, backButton(), h('div', { class: 'empty' }, '표시할 세션이 없습니다.')));
  }
  const rows = filteredSessions();
  const filterChip = (id, label) => chip(label, state.sessFilter === id, () => { state.sessFilter = id; render(); }, 'sf:' + id,
    id === 'all' ? state.sessions.length : state.sessions.filter((x) => x.state === id).length);
  return h('div', { class: 'md' },
    h('section', { class: 'pane-list', 'aria-label': '세션' },
      h('div', { class: 'pane-head' },
        h('div', { class: 'chips' }, filterChip('all', '전체'), filterChip('approval', '승인 대기'), filterChip('running', '실행 중'), filterChip('hold', '멈춤')),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn quiet', 'data-fid': 'sess:refresh', disabled: !state.online, onclick: () => refreshState() }, icon('sync'), '새로고침'),
          state.online ? null : h('span', { class: 'hint' }, '오프라인 — 마지막으로 본 상태입니다.')),
        h('button', { type: 'button', class: 'btn', ...unavailable }, '새 세션')),
      h('div', { class: 'scroll', 'data-scroll': 'sessions' }, h('ul', { 'aria-label': '세션 목록', onkeydown: listKeys },
        rows.length ? rows.map(sessionRow) : h('li', { class: 'empty' }, state.sessions.length ? '이 상태의 세션이 없습니다.' : '보고된 세션이 없습니다.')))),
    sessionDetailPane());
}
function sessionDetailPane() {
  const sess = state.sessions.find((x) => x.id === state.sessionId);
  if (!sess) return h('section', { class: 'pane-detail', 'aria-label': '세션 상세' }, backButton(), h('div', { class: 'empty' }, '세션을 고르세요.'));
  const t = uniqueTask(sess.taskId);
  const disabled = true;
  const action = (label, iconName, act, cls) => h('button', { type: 'button', class: 'btn' + (cls ? ' ' + cls : ''), disabled, 'data-fid': 'ctl:' + act }, icon(iconName), label);
  const controls = [];
  if (sess.state === 'running') controls.push(action('일시정지', 'pause', 'pause'));
  if (sess.state === 'paused' || sess.state === 'idle' || sess.state === 'hold') controls.push(action('재개', 'play', 'resume', 'ink'));
  if (sess.state !== 'done') controls.push(action('중지', 'stop', 'stop'));
  const hostSelect = h('select', { disabled: true, id: 'sess-host', 'data-fid': 'sess-host', value: sess.host || '' },
    h('option', { value: '' }, state.hostId ? '기본값 따름 (' + hostLabel(state.hostId) + ')' : '호스트 미지정'),
    state.hosts.map((host) => h('option', { value: host.id }, host.name)));
  return h('section', { class: 'pane-detail', 'aria-label': '세션 상세', 'data-scroll': 'd:sess:' + sess.id },
    h('div', { class: 'detail' },
      h('div', { class: 'd-head' },
        backButton(), h('span', { class: 'mono id' }, sess.id), sessBadge(sess), h('span', { class: 'bdg line' }, '마지막 보고')),
      h('h2', { class: 'd-title', tabindex: '-1', 'data-fid': 'detail-head' }, (sess.role || '역할 미지정') + (t ? ' · ' + titleOf(t) : '')),
      h('dl', { class: 'kv box tight' },
        h('dt', null, '작업'), h('dd', null, t ? h('button', { type: 'button', class: 'linkbtn', 'data-fid': 'opentask', onclick: () => uniqueTask(t.id) === t && openTask(t.id, t.source) }, t.id + ' ' + titleOf(t)) : ambiguousTask(sess.taskId) ? sess.taskId + ' · 중복된 작업 ID' : sess.taskId || '연결된 작업 없음'),
        h('dt', null, 'CLI'), h('dd', null, sess.cli || '미지정'),
        h('dt', null, '상태'), h('dd', null, sessionMeta(sess).label),
        h('dt', null, h('label', { for: 'sess-host' }, '위임 대상 호스트')), h('dd', null, hostSelect)),
      h('div', { class: 'row' },
        h('button', {
          type: 'button', class: 'btn', disabled: disabled || ambiguousTask(sess.taskId), 'data-fid': 'ctl:delegate',

        }, icon('send'), '이 호스트로 위임'),
        controls,
        disabled ? h('span', { class: 'hint' }, state.capabilities.sessions ? '읽기 전용' : '세션을 제어할 수 없습니다.') : null),
      sess.state === 'approval' ? approvalBlock(sess) : null,
      h('section', { class: 'sec', 'aria-label': '세션 기록' }, h('span', { class: 'lbl' }, '기록'),
        sess.log.length ? h('div', { class: 'term', tabindex: '0', role: 'log', 'aria-label': sess.id + ' 세션 기록' }, sess.log.map((line) => h('div', null, line)))
          : h('p', { class: 'hint' }, '받은 기록이 없습니다.'))));
}

/* ───────── 지식 ───────── */
function noteRow(n) {
  return h('li', null, h('button', { type: 'button', class: 'row-item', 'aria-current': n.id === state.noteId && n.source === state.noteSource && !state.creating ? 'true' : null, 'data-fid': rowFid('note', n), 'data-owner': draftKey('note', n), onclick: () => selectRow({ noteId: n.id, noteSource: n.source }) },
    icon('vault'),
    h('span', { class: 'ri-body' },
      h('span', { class: 'ri-top' }, h('span', { class: 'mono id' }, n.id), h('span', { class: 'ri-title' }, titleOf(n))),
      h('span', { class: 'ri-meta' }, field(n, 'project') || '프로젝트 없음', tagList(field(n, 'tags')).map((t) => h('span', { class: 'bdg' }, '#' + t)), legacyBadge(n), syncBadge('note', n)))));
}
function knowledgeView() {
  const list = h('ul', { 'aria-label': '노트 목록', onkeydown: listKeys });
  const fill = () => {
    const rows = filteredNotes();
    list.replaceChildren(...(rows.length ? rows.map(noteRow)
      : [h('li', { class: 'empty' }, recordsOf('note').length ? '찾는 노트가 없습니다.' : state.loaded ? '아직 노트가 없습니다.' : '불러오는 중…')]));
  };
  fill();
  return h('div', { class: 'md' },
    h('section', { class: 'pane-list', 'aria-label': '지식' },
      h('div', { class: 'pane-head' },
        h('div', { class: 'row' }, searchBox('노트 검색', state.noteQuery, (e) => { state.noteQuery = e.target.value; fill(); }),
          createButton('note')),
        state.projectId === 'all' ? null : h('span', { class: 'hint' }, '프로젝트 필터: ' + state.projectId)),
      h('div', { class: 'scroll', 'data-scroll': 'notes' }, list)),
    noteDetailPane());
}
function noteDetailPane() {
  const creating = state.creating && state.creating.kind === 'note' ? state.creating : null;
  const n = creating || selectedRecord('note');
  if (!n) return h('section', { class: 'pane-detail', 'aria-label': '노트 상세' }, backButton(), loadingOrEmpty('왼쪽에서 노트를 고르세요.'));
  const linkedTaskId = field(n, 'taskId');
  const linkedTask = linkedTaskFor(n);
  const current = selectedRecord('task');
  return h('section', { class: 'pane-detail', 'aria-label': '노트 상세', 'data-scroll': draftKey('note', n), 'data-owner': draftKey('note', n) },
    h('div', { class: 'detail' },
      h('div', { class: 'd-head' },
        backButton(), h('span', { class: 'mono id' }, n.id),
        field(n, 'project') ? h('span', { class: 'bdg line' }, field(n, 'project')) : null,
        legacyBadge(n), syncChip('note', n), h('span', { class: 'bdg line' }, 'rev ' + n.revision)),
      h('h2', { class: 'd-title', tabindex: '-1', 'data-fid': 'detail-head', 'aria-label': titleOf(n) + ' · ' + ownerLabel(n) }, titleOf(n)),
      conflictBlock('note', n),
      editForm('note', n),
      storedTextSection('note', n),
      h('section', { class: 'sec', 'aria-label': '작업 연결' },
        h('div', { class: 'sec-h' }, h('span', { class: 'lbl' }, '연결된 작업'),
          current ? h('button', {
            type: 'button', class: 'chip', 'aria-pressed': String(linkedTask === current), 'data-fid': 'attach-current',
            ...unavailable,
          }, icon('link'), current.id + (linkedTask === current ? '에서 떼기' : '에 붙이기')) : null),
        linkedTaskId
          ? h('div', { class: 'attach' }, linkedTask
            ? h('button', { type: 'button', class: 'chip', 'data-fid': 'lt:' + linkedTask.id, onclick: () => uniqueTask(linkedTask.id) === linkedTask && openTask(linkedTask.id, linkedTask.source) }, linkedTask.id + ' ' + titleOf(linkedTask))
            : h('span', { class: 'chip' }, linkedTaskId + (ambiguousTask(linkedTaskId) ? ' · 중복된 작업 ID' : ' · 목록에 없는 작업')))
          : h('p', { class: 'hint' }, '아직 어떤 작업에도 붙지 않았습니다.')),
      null));
}
function conflictRow(conflict) {
  const rec = recordOf(conflict.kind, conflict.id, conflict.source);
  return h('li', null, icon('branch'),
    h('div', { class: 'ri-body' }, h('span', { class: 't' }, conflict.id + ' ' + (rec ? titleOf(rec) : '')),
      h('span', { class: 'm' }, h('span', { class: 'bdg red' }, '충돌 · 슬롯 ' + conflict.slot), ownerLabel(conflict),
        ' · base ' + conflict.base + ' → head ' + conflict.head, conflict.source === 'legacy' ? h('span', { class: 'bdg amber' }, '레거시') : null)),
    h('div', { class: 'row acts' }, h('button', { type: 'button', class: 'btn', 'data-fid': 'cq:' + conflict.slot, 'aria-label': (state.desktopEditor ? '충돌 보기 · ' : '충돌 정리 · ') + ownerLabel(conflict) + ' · 슬롯 ' + conflict.slot, 'data-owner': JSON.stringify([draftKey(conflict.kind, conflict), conflict.slot, conflict.changeId]), disabled: !rec, onclick: () => openRecord(conflict.kind, conflict.id, conflict.source, conflict) }, state.desktopEditor ? '충돌 보기' : '충돌 정리')));
}
function syncView() {
  const pending = state.queue.length;
  const conflicts = state.conflicts.length;
  const here = conflicts ? ['bdg red', '충돌 ' + conflicts + (state.desktopEditor ? '건 · 읽기 전용' : '건 정리 필요')]
    : pending ? ['bdg amber', (state.desktopEditor ? '브라우저 대기열 ' : '보낼 변경 ') + pending + '건']
    : state.online ? ['bdg blue', state.desktopEditor ? '읽기 전용' : '동기화됨'] : ['bdg line', '오프라인 · 보낼 변경 없음'];
  const deviceCard = (iconName, name, role, badge, when) => h('li', { class: 'dev' }, h('span', { class: 'nm' }, icon(iconName), name), h('small', null, role),
    h('span', null, h('span', { class: badge[0] }, badge[1])), h('small', null, when));
  const scopeNames = projectNames();
  const ops = state.queue.filter((op) => {
    if (state.queueScope === 'all') return true;
    if (op.storeId !== state.storeId) return false;
    const rec = recordOf(op.kind, op.id, op.source);
    return rec ? field(rec, 'project') === state.queueScope : false;
  });
  const scopeChip = (id, label) => chip(label, state.queueScope === id, () => { state.queueScope = id; render(); }, 'qs:' + id);
  return h('div', { class: 'page', 'data-scroll': 'sync' }, h('div', { class: 'page-in' },
    h('section', { class: 'conn', 'aria-label': '연결' },
      icon('clock'),
      h('div', { class: 'grow' },
        h('div', { class: 'big' }, '읽기 전용 · ' + snapshotLabel()),
        h('p', null, '읽기 전용 · 메모리만 사용합니다.'),
        state.loadError ? h('p', null, '마지막 오류: ' + state.loadError) : null),
      h('button', { type: 'button', class: 'btn', 'data-fid': 'conn', disabled: state.refreshing, onclick: () => { void refreshState(); } }, icon('sync'), state.desktopEditor ? '새로고침' : '지금 동기화')),
    h('section', { class: 'sec', 'aria-label': '저장소' }, h('span', { class: 'lbl' }, '저장소'),
      h('dl', { class: 'kv box tight' },
        h('dt', null, 'storeId'), h('dd', { class: 'mono' }, state.storeId || '미확인'),
        h('dt', null, '스키마'), h('dd', null, 'v' + state.schemaVersion),
        h('dt', null, '충돌 슬롯'), h('dd', null, conflicts + ' / ' + state.slots),
        h('dt', null, '저장 방식'), h('dd', null, MODE_LABEL[persist.mode] + (persist.error ? ' · ' + persist.error : '')))),
    h('section', { class: 'sec', 'aria-label': '기기' }, h('span', { class: 'lbl' }, '기기 · ' + (state.devices.length + 1)),
      h('ul', { class: 'devs' },
        deviceCard('laptop', '이 화면', 'Obsidian 읽기 전용 보기', here, snapshotLabel()),
        state.devices.map((d) => deviceCard('globe', d.name || d.id, d.role || '기기', d.state ? ['bdg line', d.state] : ['bdg line', '상태 알 수 없음'], d.seen)))),
    conflicts ? h('section', { class: 'panel', 'aria-label': '충돌' },
      h('div', { class: 'panel-h' }, h('strong', null, '충돌 · ' + conflicts), h('span', { class: 'hint' }, '두 버전 모두 보존합니다')),
      h('ul', { class: 'qlist' }, state.conflicts.map(conflictRow))) : null,
    h('section', { class: 'panel', 'aria-label': '오프라인 대기열' },
      h('div', { class: 'panel-h' }, h('strong', null, '대기열 · ' + ops.length),
        h('div', { class: 'chips' }, scopeChip('all', '전체'), scopeNames.map((name) => scopeChip(name, name)))),
      h('div', { class: 'empty' }, '읽기 전용 · 대기열 사용 불가')),
    h('section', { class: 'panel' }, '기기 감사 기록 사용 불가')));
}

/* ───────── 터미널 호스트 ───────── */
function schematic(list) {
  const W = 640;
  const H = 230;
  const svg = s('svg', { class: 'schem', viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': '마지막 보고 세션 ' + list.length + '개 도식 · 실제 배치 미확인' });
  const pane = (x, y, w, height, title, sub, accent) => {
    svg.appendChild(s('rect', { x, y, width: w, height, rx: 6, fill: '#171c27', stroke: accent ? '#5f7bff' : '#333b4d', 'stroke-width': accent ? 1.5 : 1 }));
    svg.appendChild(s('text', { x: x + 10, y: y + 21, class: accent ? 'b' : 'n' }, title));
    svg.appendChild(s('text', { x: x + 10, y: y + 38, class: 's' }, sub));
  };
  pane(10, 10, 170, H - 20, '세션 도식', '실제 배치 미확인', false);
  if (!list.length) {
    svg.appendChild(s('text', { x: 200, y: H / 2, class: 's' }, '이 호스트에 표시할 세션이 없습니다'));
    return svg;
  }
  const cols = list.length > 2 ? 2 : 1;
  const rows = Math.ceil(list.length / cols);
  const gap = 8;
  const left = 190;
  const w = (W - 10 - left - gap * (cols - 1)) / cols;
  const height = (H - 20 - gap * (rows - 1)) / rows;
  list.forEach((sess, index) => {
    pane(left + (index % cols) * (w + gap), 10 + Math.floor(index / cols) * (height + gap), w, height,
      sess.id + (sess.role ? ' · ' + sess.role : ''), sessionMeta(sess).label + (sess.taskId ? ' · ' + sess.taskId : ''), sess.state === 'approval' || sess.state === 'running');
  });
  return svg;
}
function hostsView() {
  const terminal = h('section', { class: 'sec', 'aria-label': '서버 터미널' },
    h('span', { class: 'lbl' }, '서버 터미널'),
    h('div', { role: 'status' }, state.online && terminalText || '확인 불가'),
    h('small', { class: 'hint' }, '서버 기준 · 브라우저·세션 연결과 별개 · 작업자 배치 미확인'));
  const active = state.sessions.filter((x) => x.state !== 'done');
  const sessionList = h('section', { class: 'panel', 'aria-label': '마지막 보고 세션' }, h('div', { class: 'panel-h' }, h('strong', null, '마지막 보고 세션 · ' + active.length)),
      active.length ? h('ul', { class: 'log' }, active.map((x) => h('li', null,
        h('span', { class: 'row' }, h('button', { type: 'button', class: 'linkbtn', 'data-fid': 'hs:' + x.id, onclick: () => openSession(x.id) }, x.id), x.role, sessBadge(x)),
        h('small', null, hostLabel(x.host)))))
        : h('div', { class: 'empty' }, '보고된 미완료 세션이 없습니다.'));
  if (!state.hosts.length) {
    return h('div', { class: 'page', 'data-scroll': 'host' }, h('div', { class: 'page-in' },
      terminal,
      h('section', { class: 'panel', 'aria-label': '호스트' }, h('div', { class: 'panel-h' }, h('strong', null, '터미널 호스트')),
        h('div', { class: 'empty' }, h('span', { class: 'bdg amber' }, icon('alert'), '호스트 정보 없음'),
          h('p', null, '호스트 목록을 확인할 수 없습니다.'),
          h('p', { class: 'hint' }, '세션의 실제 배치를 확인할 수 없습니다.'),
          h('button', { type: 'button', class: 'btn', 'data-fid': 'host:refresh', disabled: !state.online, onclick: () => refreshState() }, icon('sync'), '다시 확인'))),
      active.length ? sessionList : null));
  }
  const onHost = (id) => active.filter((x) => x.host && x.host === id);
  const choose = (host) => { state.hostId = host.id; render(); };
  return h('div', { class: 'page', 'data-scroll': 'host' }, h('div', { class: 'page-in' },
    terminal,
    h('fieldset', { class: 'sec' }, h('legend', { class: 'lbl' }, '호스트 선택 · 이 화면에만 적용'),
      h('div', { class: 'hosts' }, state.hosts.map((host) => {
        const on = host.id === state.hostId;
        return h('label', { class: 'hostc' + (on ? ' on' : '') },
          h('span', { class: 'nm' }, h('input', { type: 'radio', name: 'host', value: host.id, checked: on, 'data-fid': 'host:' + host.id, onchange: () => choose(host) }), host.name),
          h('small', null, (on ? '선택됨 · ' : '') + '세션 ' + onHost(host.id).length + '개'),
          h('small', null, host.state ? '보고 상태 ' + host.state : '상태 알 수 없음'),
          host.capabilities.length ? h('small', null, '보고된 지원 기능 ' + host.capabilities.join(', ')) : null);
      }))),
    h('section', { class: 'sec', 'aria-label': '세션 도식' }, h('span', { class: 'lbl' }, hostLabel(state.hostId) + ' · 마지막 보고 세션 도식'),
      schematic(onHost(state.hostId)),
      h('div', { class: 'rules' }, h('span', null, icon('alert'), '작업자 유형 미확인'), h('span', null, icon('alert'), '작업공간 일치 여부 미확인'),
        h('span', null, icon('alert'), '전경 표시 여부 미확인'),
        h('span', null, icon('alert'), state.capabilities.sessions ? '생성·제어 권한은 요청 시 별도 확인' : '세션 제어 불가'))),
    sessionList));
}

/* ───────── 키보드 ───────── */
function keydown(event) { clearNotice();
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  const el = event.target;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
  if (event.key === 'Escape') {
    if (state.pane === 'detail' && isNarrow()) { state.pane = 'list'; render(currentRowFid()); }
    return;
  }
  if (event.key === '/') {
    const box = findFid('search');
    if (box) { event.preventDefault(); box.focus(); }
    return;
  }
  const index = event.key.length === 1 ? '12345'.indexOf(event.key) : -1;
  if (index >= 0) { goView(VIEWS[index].id); render('nav:' + VIEWS[index].id); }
}
if (!validSnapshot(raw) || !uniqueIdentities(raw)) throw Error('Invalid snapshot');
const resumed = resume && resume.storeId === raw.storeId ? resume : null;
if (resumed) {
  for (const key of RESUME_FILTERS) if (typeof resumed[key] === 'string') state[key] = resumed[key];
  if (!VIEWS.some(v => v.id === state.view)) state.view = 'bench';
}
applyState(normState(raw), false);
const notice = resumed ? restoreSelection(resumed) : '';
state.desktopEditor = true; // Use the web read-only conflict presentation.
shell.appendChild(s('svg', {"width":"0","height":"0","aria-hidden":"true","focusable":"false"},
s('symbol', {"id":prefix + "i-mark","viewBox":"0 0 32 32"},
s('rect', {"width":"32","height":"32","rx":"8","fill":"#f6f4ef"}),
s('g', {"fill":"#0d1017"},
s('circle', {"cx":"6.6","cy":"16","r":"1.35"}),
s('circle', {"cx":"25.4","cy":"16","r":"1.35"}),
s('circle', {"cx":"13","cy":"8.5","r":"1.9"}),
s('circle', {"cx":"13","cy":"13.5","r":"1.9"}),
s('circle', {"cx":"13","cy":"18.5","r":"1.9"}),
s('circle', {"cx":"13","cy":"23.5","r":"1.9"}),
s('circle', {"cx":"19","cy":"13.5","r":"1.9"}),
s('circle', {"cx":"19","cy":"18.5","r":"1.9"}),
s('circle', {"cx":"19","cy":"23.5","r":"1.9"})),
s('circle', {"cx":"19","cy":"8.5","r":"1.9","fill":"#1f44ff"})),
s('symbol', {"id":prefix + "i-bench","viewBox":"0 0 20 20"},
s('rect', {"x":"3","y":"3.5","width":"14","height":"13","rx":"2"}),
s('path', {"d":"M3 8h14M8 8v8.5"})),
s('symbol', {"id":prefix + "i-session","viewBox":"0 0 20 20"},
s('rect', {"x":"2.5","y":"4","width":"15","height":"12","rx":"2"}),
s('path', {"d":"M6 8.5l2.5 2-2.5 2M10.5 12.5H14"})),
s('symbol', {"id":prefix + "i-book","viewBox":"0 0 20 20"},
s('path', {"d":"M4 4.5A1.5 1.5 0 015.5 3H16v12H5.5A1.5 1.5 0 004 16.5zM4 16.5A1.5 1.5 0 005.5 18H16M7.5 7h5M7.5 10h3.5"})),
s('symbol', {"id":prefix + "i-sync","viewBox":"0 0 20 20"},
s('path', {"d":"M16 8a6.2 6.2 0 00-11.3-2M4 3.5v2.7h2.7M4 12a6.2 6.2 0 0011.3 2M16 16.5v-2.7h-2.7"})),
s('symbol', {"id":prefix + "i-host","viewBox":"0 0 20 20"},
s('rect', {"x":"2.5","y":"3.5","width":"15","height":"13","rx":"2"}),
s('path', {"d":"M10 3.5v13M10 10h7.5"})),
s('symbol', {"id":prefix + "i-search","viewBox":"0 0 20 20"},
s('circle', {"cx":"9","cy":"9","r":"5"}),
s('path', {"d":"M13 13l3.5 3.5"})),
s('symbol', {"id":prefix + "i-check","viewBox":"0 0 20 20"},
s('path', {"d":"M4.5 10.5l3.5 3.5 7.5-8"})),
s('symbol', {"id":prefix + "i-back","viewBox":"0 0 20 20"},
s('path', {"d":"M11.5 4.5L6 10l5.5 5.5"})),
s('symbol', {"id":prefix + "i-online","viewBox":"0 0 20 20"},
s('path', {"d":"M3 8.5a10 10 0 0114 0M5.8 11.6a6 6 0 018.4 0"}),
s('circle', {"cx":"10","cy":"14.8","r":"1.1"})),
s('symbol', {"id":prefix + "i-offline","viewBox":"0 0 20 20"},
s('path', {"d":"M3 8.5a10 10 0 0114 0M5.8 11.6a6 6 0 018.4 0M3.5 3.5l13 13"}),
s('circle', {"cx":"10","cy":"14.8","r":"1.1"})),
s('symbol', {"id":prefix + "i-pause","viewBox":"0 0 20 20"},
s('path', {"d":"M7 5v10M13 5v10"})),
s('symbol', {"id":prefix + "i-play","viewBox":"0 0 20 20"},
s('path', {"d":"M7 4.5v11l8.5-5.5z"})),
s('symbol', {"id":prefix + "i-hold","viewBox":"0 0 20 20"},
s('path', {"d":"M7 2.8h6L17.2 7v6L13 17.2H7L2.8 13V7z"}),
s('path', {"d":"M7 10h6"})),
s('symbol', {"id":prefix + "i-clock","viewBox":"0 0 20 20"},
s('circle', {"cx":"10","cy":"10","r":"7"}),
s('path', {"d":"M10 6v4.3l2.8 1.7"})),
s('symbol', {"id":prefix + "i-alert","viewBox":"0 0 20 20"},
s('path', {"d":"M10 3.2l7.3 12.6H2.7z"}),
s('path', {"d":"M10 8v3.6M10 13.9v.2"})),
s('symbol', {"id":prefix + "i-shield","viewBox":"0 0 20 20"},
s('path', {"d":"M10 2.8l6 2.2v4.6c0 3.6-2.5 6.3-6 7.6-3.5-1.3-6-4-6-7.6V5z"}),
s('path', {"d":"M7.4 10l1.9 1.9 3.4-3.7"})),
s('symbol', {"id":prefix + "i-branch","viewBox":"0 0 20 20"},
s('circle', {"cx":"5.5","cy":"4.5","r":"1.8"}),
s('circle', {"cx":"5.5","cy":"15.5","r":"1.8"}),
s('circle', {"cx":"14.5","cy":"7","r":"1.8"}),
s('path', {"d":"M5.5 6.3v7.4M14.5 8.8c0 3-9 1.6-9 4.9"})),
s('symbol', {"id":prefix + "i-laptop","viewBox":"0 0 20 20"},
s('rect', {"x":"4","y":"4.5","width":"12","height":"8","rx":"1.2"}),
s('path', {"d":"M2 15.5h16"})),
s('symbol', {"id":prefix + "i-phone","viewBox":"0 0 20 20"},
s('rect', {"x":"6","y":"2.5","width":"8","height":"15","rx":"1.8"}),
s('path', {"d":"M9 14.8h2"})),
s('symbol', {"id":prefix + "i-globe","viewBox":"0 0 20 20"},
s('circle', {"cx":"10","cy":"10","r":"7"}),
s('path', {"d":"M3 10h14M10 3c2.4 2.2 2.4 11.8 0 14M10 3c-2.4 2.2-2.4 11.8 0 14"})),
s('symbol', {"id":prefix + "i-vault","viewBox":"0 0 20 20"},
s('path', {"d":"M5 2.8h7l3.5 3.5v10.9H5z"}),
s('path', {"d":"M12 2.8v3.5h3.5M7.5 10h5M7.5 13h3.5"})),
s('symbol', {"id":prefix + "i-link","viewBox":"0 0 20 20"},
s('path', {"d":"M8.5 11.5a3 3 0 004.2 0l2.6-2.6a3 3 0 00-4.2-4.2l-.9.9M11.5 8.5a3 3 0 00-4.2 0l-2.6 2.6a3 3 0 004.2 4.2l.9-.9"})),
s('symbol', {"id":prefix + "i-undo","viewBox":"0 0 20 20"},
s('path', {"d":"M7 4L3.5 7.5 7 11M3.5 7.5H12a4.5 4.5 0 010 9H8"})),
s('symbol', {"id":prefix + "i-plus","viewBox":"0 0 20 20"},
s('path', {"d":"M10 4.5v11M4.5 10h11"})),
s('symbol', {"id":prefix + "i-stop","viewBox":"0 0 20 20"},
s('rect', {"x":"5","y":"5","width":"10","height":"10","rx":"1.5"})),
s('symbol', {"id":prefix + "i-send","viewBox":"0 0 20 20"},
s('path', {"d":"M3 10l14-6-5 14-2.6-5.4z"}))));
shell.appendChild(root);
render();
root.addEventListener('keydown', keydown);
// Keep the old refresh control attached until its replacement can take focus.
const active = document.activeElement;
const fid = active && body.contains(active) ? active.dataset?.fid : null;
body.appendChild(shell);
if (fid && document.activeElement === active) {
  const target = findFid(fid) || findFid('view-head');
  if (target && !target.disabled) target.focus({ preventScroll: true });
}
for (const child of Array.from(body.children)) if (child !== shell) child.remove();
if (notice) announce(notice);
return (keepShell = false) => {
  disposed = true;
  root.removeEventListener('keydown', keydown);
  if (!keepShell) shell.remove();
};
}
// snapshot end
  /** The embedded workbench. Owns the frame, the guard and the status line. */
  class AigentryWorkbenchView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.generation = 0;
      this.openToken = null;
      this.frame = null;
      this.statusEl = null;
      this.bodyEl = null;
      this.allowedOrigin = null;
      this.navigationBlocked = false;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return VIEW_TITLE; }
    getIcon() { return VIEW_ICON; }

    async onOpen() {
      if (this.plugin.unloaded) return;
      this.invalidate();
      const token = this.openToken = {};
      this.plugin.views?.add(this);
      const root = this.containerEl.children[1] ?? this.containerEl;
      root.empty();
      root.addClass('aigentry-view');

      const header = root.createDiv({ cls: 'aigentry-header' });
      header.createSpan({ cls: 'aigentry-title', text: VIEW_TITLE });
      this.statusEl = header.createSpan({ cls: 'aigentry-status', text: 'Checking the local server…' });
      const reload = header.createEl('button', { cls: 'aigentry-button', text: 'Reconnect' });
      reload.addEventListener('click', () => {
        if (this.openToken === token) void this.mount();
      });

      this.bodyEl = root.createDiv({ cls: 'aigentry-body' });

      // One guarded listener: a message is only ever acted on when it comes
      // from the allowed loopback origin and matches the open-note shape.
      this.registerDomEvent(window, 'message', event => {
        if (this.openToken === token) this.onFrameMessage(event);
      });
      // The frame can be navigated by its own content without firing `load`
      // (hash and history changes), so the origin is re-checked on a timer too.
      this.registerInterval(window.setInterval(() => {
        if (this.openToken === token) this.guardOrigin();
      }, GUARD_INTERVAL_MS));

// snapshot begin
      this.activateFrame = async () => {
        if (this.openToken !== token || this.plugin.unloaded || this.frame || this.allowedOrigin) return;
// snapshot end
      await this.mount();
// snapshot begin
      };
      this.setStatus('Not loaded. Use the workbench command or Reconnect.', 'pending');
// snapshot end
    }

    async onClose() {
      this.openToken = null;
// snapshot begin
      const activation = this.plugin.frameActivation;
      if (activation?.view === this || activation?.leaf?.view === this) {
        activation.cancelled = true;
        this.plugin.frameActivation = null;
      }
// snapshot end
      this.plugin.views?.delete(this);
      this.invalidate();
    }

    invalidate() {
// snapshot begin
      this.cancelDocumentRead?.();
      this.cancelDocumentRead = null;
      this.inertFrame = null;
// snapshot end
      // Revoke ownership before removing DOM nodes or awaiting persistence.
      this.generation++;
      this.allowedOrigin = null;
      const frame = this.frame;
      this.frame = null;
      frame?.remove();
      this.bodyEl?.empty();
    }

    settingsChanged() {
      this.invalidate();
      this.setStatus('Settings changed. Reconnect to apply them.', 'pending');
    }

    isCurrent(generation, origin) {
      return !!this.openToken && !this.plugin.unloaded && generation === this.generation &&
        origin === this.allowedOrigin && origin === parseLoopbackUrl(this.plugin.settings.serverUrl).origin;
    }

    setStatus(text, state) {
      if (!this.statusEl) return;
      this.statusEl.setText(text);
      this.statusEl.dataset.state = state;
    }

    /** Probe the server, then mount the frame or explain why it is not mounted. */
    async mount() {
      if (!this.openToken || this.plugin.unloaded || !this.bodyEl) return;
      this.invalidate();
      const generation = this.generation;
      this.navigationBlocked = false;

      const parsed = parseLoopbackUrl(this.plugin.settings.serverUrl);
      if (!parsed.ok) {
        this.allowedOrigin = null;
        this.setStatus('Server URL refused', 'error');
        this.showMessage('This view only opens a fixed loopback address.', [parsed.reason,
          'Set the URL in Settings → Community plugins → Aigentry workbench.']);
        return;
      }
      this.allowedOrigin = parsed.origin;

      this.setStatus('Connecting to ' + parsed.origin + ' …', 'pending');
      const probe = await this.probe(parsed.origin);
      if (!this.isCurrent(generation, parsed.origin)) return;
      if (!probe.ok) {
        this.setStatus('Could not verify local server', 'error');
        const lines = [probe.reason];
        if (probe.refusedIPv4) {
          lines.push(
            'First check whether a service is already running on this port. Only if none is running, start aigentry manually.',
            'Replace the example path with the absolute path to your existing private data directory.',
            'Choose one command for your installation.',
            'Unified CLI (with the workbench command)',
            'aigentry workbench start --data "/path/to/private-data" --port ' + parsed.port,
            'Standalone workbench CLI',
            'aigentry start --data "/path/to/private-data" --port ' + parsed.port);
        } else if (probe.unreachable) {
          const host = new URL(parsed.origin).hostname;
          if (host === '[::1]') lines.push('The bundled server listens only on IPv4 loopback.');
          if (host === 'localhost') lines.push('Check whether localhost resolves to IPv4. The bundled server listens only on IPv4 loopback.');
        }
        this.showMessage('Could not verify aigentry at ' + parsed.origin, lines);
        return;
      }

// snapshot begin
      const documentResult = await readLocalDocument(parsed, cancel => { this.cancelDocumentRead = cancel; });
      if (!this.isCurrent(generation, parsed.origin)) return;
      this.cancelDocumentRead = null;
      if (!documentResult.ok) {
        this.setStatus('Local document unavailable', 'error');
        this.showMessage('The local document could not be displayed safely.',
          ['Redirects, framing restrictions and unverifiable transports are refused.']);
        return;
      }
      if (documentResult.text !== null) {
        // Only escaped text enters this opaque, scriptless frame. No remote DOM executes.
        const escaped = documentResult.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const frame = this.bodyEl.createEl('iframe', { cls: 'aigentry-frame' });
        frame.setAttr('sandbox', '');
        frame.setAttr('referrerpolicy', 'no-referrer');
        frame.setAttr('allow', "camera 'none'; microphone 'none'; geolocation 'none'; usb 'none'");
        frame.setAttr('title', VIEW_TITLE + ' · static text');
        frame.setAttr('srcdoc', '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;"><pre>' + escaped + '</pre>');
        this.frame = this.inertFrame = frame;
        this.setStatus(describeState(probe.state) + ' · static text only', 'ok');
        return;
      }

// snapshot end
      this.setStatus(describeState(probe.state), 'ok');
      const frame = this.bodyEl.createEl('iframe', { cls: 'aigentry-frame' });
      frame.setAttr('sandbox', FRAME_SANDBOX);
      frame.setAttr('referrerpolicy', 'no-referrer');
      // Deny every powerful feature outright rather than relying on defaults.
      frame.setAttr('allow', "camera 'none'; microphone 'none'; geolocation 'none'; usb 'none'");
      frame.setAttr('title', VIEW_TITLE);
      frame.addEventListener('load', () => {
        if (this.frame === frame && this.isCurrent(generation, parsed.origin)) this.guardOrigin();
      });
      frame.setAttr('src', parsed.url);
      this.frame = frame;
    }

    /** Read-only contract probe. GET only: the view never writes through this path. */
    async probe(origin) {
      let response;
      try {
        response = await requestUrl({ url: origin + PROBE_PATH, method: 'GET', throw: false });
      } catch (error) {
        const { hostname, port } = new URL(origin);
        const refusal = error?.code ?? error?.message;
        const refused = refusal === 'ECONNREFUSED' || refusal === 'net::ERR_CONNECTION_REFUSED' ||
          refusal === 'ERR_CONNECTION_REFUSED' || refusal === 'connect ECONNREFUSED 127.0.0.1:' + port;
        const ipv4 = hostname === '127.0.0.1' || (hostname === 'localhost' && error?.address === '127.0.0.1');
        const refusedIPv4 = refused && ipv4 && (error.address == null || error.address === '127.0.0.1') &&
          (error.port == null || String(error.port) === port) && error.status == null && error.response == null;
        return { ok: false, unreachable: true, refusedIPv4,
          reason: refusedIPv4 ? 'The connection was refused.' : 'The request failed. Check the configured address and port.' };
      }

      try {
        if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599) {
          return { ok: false, reason: 'The server returned an invalid HTTP response.' };
        }
        if (response.status < 200 || response.status > 299) {
          return { ok: false, reason: 'GET ' + PROBE_PATH + ' answered HTTP ' + response.status };
        }
        const state = typeof response.json === 'object' && response.json !== null
          ? response.json
          : JSON.parse(response.text);
        if (!isStateShape(state)) return { ok: false, reason: 'That port answered, but not with the aigentry state contract' };
        return { ok: true, state };
      } catch {
        return { ok: false, reason: 'The server did not return readable JSON.' };
      }
    }

    showMessage(headline, lines) {
      const box = this.bodyEl.createDiv({ cls: 'aigentry-empty' });
      box.createEl('h3', { text: headline });
      for (const line of lines) {
        if (line) box.createEl('p', { text: line });
      }
      const retry = box.createEl('button', { cls: 'aigentry-button', text: 'Try again' });
      const generation = this.generation;
      retry.addEventListener('click', () => {
        if (generation === this.generation) void this.mount();
      });
    }

    /**
     * Refuse foreign navigation instead of following it. The frame is
     * same-origin by sandbox, so its location is readable; a cross-origin
     * document makes the read throw, which is itself the signal to unmount.
     */
    guardOrigin() {
// snapshot begin
      // A plugin-authored text-only document has no navigation or message capability.
      if (this.frame && this.frame === this.inertFrame) return;
// snapshot end
      if (!this.frame || !this.allowedOrigin || this.navigationBlocked) return;
      let origin = null;
      try {
        const location = this.frame.contentWindow && this.frame.contentWindow.location;
        origin = location ? location.origin : null;
      } catch {
        origin = 'blocked';
      }
      // about:blank is the frame before its first document; not yet a navigation.
      if (origin === null || origin === 'null' || origin === this.allowedOrigin) return;
      const blockedFrom = this.allowedOrigin;
      this.navigationBlocked = true;
      this.invalidate();
      this.setStatus('Foreign navigation blocked', 'error');
      this.showMessage('The embedded page tried to leave ' + blockedFrom + '.',
        ['The frame was closed instead of following it. Nothing was loaded from that address.',
          'Reconnect to load the local workbench again.']);
      new Notice('Aigentry: foreign navigation blocked');
    }

    /** Vault handoff: open an existing note. Never reads or writes its contents. */
    onFrameMessage(event) {
// snapshot begin
      if (this.frame && this.frame === this.inertFrame) return;
// snapshot end
      if (!this.allowedOrigin || event.origin !== this.allowedOrigin) return;
      if (!this.frame || !event.source || event.source !== this.frame.contentWindow) return;
      if (!this.isCurrent(this.generation, event.origin)) return;
      const request = readOpenNoteMessage(event.data);
      if (!request) return;
      if (!this.plugin.settings.openNotesInVault) {
        new Notice('Aigentry: opening notes in the vault is turned off');
        return;
      }
      // openLinkText resolves inside this vault only and opens the file in a
      // leaf; the plugin reads no bytes and sends nothing back.
      void this.app.workspace.openLinkText(request.path, '', false);
    }
  }

// snapshot begin
  /** Separate explicit read-only snapshot. No frame, storage, message bridge or global listener. */
  class AigentrySnapshotView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.activationLeaf = leaf;
      this.generation = 0;
      this.openToken = null;
      this.statusEl = null;
      this.bodyEl = null;
      this.allowedOrigin = null;
      this.disposeNative = null;
      this.liveEl = null;
      this.cancelNotice = null;
      const activation = plugin.snapshotActivations?.get(leaf);
      if (activation) {
        if (activation.view && activation.view !== this) activation.cancelled = true;
        else Object.assign(activation, { view: this, token: this.openToken, generation: this.generation });
      }
    }

    getViewType() { return SNAPSHOT_VIEW_TYPE; }
    getDisplayText() { return SNAPSHOT_TITLE; }
    getIcon() { return VIEW_ICON; }

    /** Restored or opened leaves stay idle: only the command or a click loads. */
    async onOpen() {
      if (this.plugin.unloaded) return;
      this.invalidate();
      const token = this.openToken = {};
      const activation = this.plugin.snapshotActivations?.get(this.activationLeaf);
      if (activation) {
        // A deferred leaf may open once for this command, never reopen or swap.
        if (activation.token || (activation.view && activation.view !== this)) activation.cancelled = true;
        else Object.assign(activation, { view: this, token, generation: this.generation });
      }
      this.plugin.views?.add(this);
      const root = this.containerEl.children[1] ?? this.containerEl;
      root.empty();
      root.addClass('aigentry-view');
      const header = root.createDiv({ cls: 'aigentry-header' });
      header.createSpan({ cls: 'aigentry-title', text: SNAPSHOT_TITLE });
      this.statusEl = header.createSpan({ cls: 'aigentry-status' });
      const reload = header.createEl('button', { cls: 'aigentry-button', text: '다시 불러오기' });
      reload.addEventListener('click', () => {
        if (this.openToken === token) void this.load();
      });
      this.liveEl = root.createDiv({ cls: 'aigentry-snapshot-live' });
      this.liveEl.setAttribute('role', 'status');
      this.liveEl.setAttribute('aria-live', 'polite');
      this.liveEl.setAttribute('aria-atomic', 'true');
      this.liveEl.lang = 'ko';
      this.bodyEl = root.createDiv({ cls: 'aigentry-body' });
      this.setStatus('읽기 전용 · 아직 불러오지 않음', 'pending');
    }

    async onClose() {
      const activation = this.plugin.snapshotActivations?.get(this.activationLeaf);
      if (activation && (!activation.view || activation.view === this)) activation.cancelled = true;
      this.openToken = null;
      this.plugin.views?.delete(this);
      this.invalidate();
    }

    invalidate(keepContent = false) {
      this.clearNotice();
      this.generation++;
      this.allowedOrigin = null;
      const dispose = this.disposeNative;
      this.disposeNative = null;
      dispose?.(keepContent);
      if (!keepContent) this.bodyEl?.empty();
    }

    clearNotice() {
      this.cancelNotice?.();
      this.cancelNotice = null;
      if (this.liveEl) this.liveEl.textContent = '';
    }

    announce(text, generation, origin) {
      this.clearNotice();
      const live = this.liveEl;
      const win = live?.ownerDocument.defaultView;
      if (!win) return;
      let frame = null;
      let timer = null;
      const cancel = () => {
        if (frame !== null) win.cancelAnimationFrame(frame);
        if (timer !== null) win.clearTimeout(timer);
      };
      this.cancelNotice = cancel;
      // Two frames register the empty region and settle the replacement focus.
      frame = win.requestAnimationFrame(() => {
        frame = win.requestAnimationFrame(() => {
          frame = null;
          timer = win.setTimeout(() => {
            timer = null;
            if (this.cancelNotice !== cancel || !live.isConnected ||
                !this.isCurrent(generation, origin)) return;
            this.cancelNotice = null;
            live.textContent = text;
          }, 50);
        });
      });
    }

    settingsChanged() {
      this.invalidate();
      this.setStatus('설정이 바뀌었습니다. 다시 불러오세요.', 'pending');
    }

    isCurrent(generation, origin) {
      return !!this.openToken && !this.plugin.unloaded && generation === this.generation &&
        origin === this.allowedOrigin && origin === parseLoopbackUrl(this.plugin.settings.serverUrl).origin;
    }

    setStatus(text, state) {
      if (!this.statusEl) return;
      this.statusEl.setText(text);
      this.statusEl.dataset.state = state;
    }

    /** One validated GET of the existing contract, rendered read-only. */
    async load(resume = null) {
      if (!this.openToken || this.plugin.unloaded || !this.bodyEl) return;
      this.invalidate(!!resume);
      const generation = this.generation;
      const parsed = parseLoopbackUrl(this.plugin.settings.serverUrl);
      if (!parsed.ok) {
        this.setStatus('서버 주소 거부됨', 'error');
        this.showMessage('이 보기는 고정된 루프백 주소만 엽니다.', [parsed.reason]);
        return;
      }
      this.allowedOrigin = parsed.origin;
      this.setStatus('스냅샷 불러오는 중…', 'pending');
      const probe = await AigentryWorkbenchView.prototype.probe.call(this, parsed.origin);
      if (!this.isCurrent(generation, parsed.origin)) return;
      if (!probe.ok) {
        this.setStatus('스냅샷을 불러오지 못함', 'error');
        this.showMessage('스냅샷을 불러오지 못했습니다', [probe.reason]);
        return;
      }
      try {
        const dispose = mountNative(this.bodyEl, probe.state, resume, selection => {
          if (this.isCurrent(generation, parsed.origin)) void this.load(selection);
        }, this.liveEl, text => this.announce(text, generation, parsed.origin), () => this.clearNotice());
        if (!this.isCurrent(generation, parsed.origin)) return dispose();
        this.disposeNative = dispose;
        this.setStatus(snapshotSummary(probe.state), 'ok');
      } catch {
        if (!this.isCurrent(generation, parsed.origin)) return;
        this.invalidate();
        this.setStatus('스냅샷을 표시할 수 없음', 'error');
        this.showMessage('스냅샷이 검증을 통과하지 못했습니다', ['중복되거나 잘못된 식별자가 있으면 표시하지 않습니다.']);
      }
    }

    showMessage(headline, lines) {
      this.clearNotice();
      this.bodyEl.empty();
      const box = this.bodyEl.createDiv({ cls: 'aigentry-empty' });
      box.createEl('h3', { text: headline });
      for (const line of lines) {
        if (line) box.createEl('p', { text: line });
      }
      const retry = box.createEl('button', { cls: 'aigentry-button', text: '다시 시도' });
      const generation = this.generation;
      retry.addEventListener('click', () => {
        if (generation === this.generation) void this.load();
      });
    }
  }

// snapshot end
  /** Settings: one validated loopback URL and one vault-handoff switch. */
  class AigentryWorkbenchSettingTab extends PluginSettingTab {
    constructor(app, plugin) {
      super(app, plugin);
      this.plugin = plugin;
    }

    display() {
      const { containerEl } = this;
      containerEl.empty();

      new Setting(containerEl)
        .setName('Local server URL')
        .setDesc('Loopback only: ' + LOOPBACK_HOSTS.join(', ') + ' with a port between ' +
          MIN_PORT + ' and ' + MAX_PORT + '. The view refuses any other address.')
        .addText(text => {
          text.setPlaceholder(DEFAULT_SETTINGS.serverUrl)
            .setValue(this.plugin.settings.serverUrl)
            .onChange(async value => {
              const parsed = parseLoopbackUrl(value.trim());
              text.inputEl.toggleClass('aigentry-invalid', !parsed.ok);
              text.inputEl.setAttr('aria-invalid', String(!parsed.ok));
              if (!parsed.ok) {
                // Nothing is saved until it is valid, so a half-typed URL can
                // never become the mounted address.
                text.inputEl.setAttr('title', parsed.reason);
                return;
              }
              text.inputEl.setAttr('title', '');
              this.plugin.updateSetting('serverUrl', parsed.origin);
              await this.plugin.saveSettings();
            });
        });

      new Setting(containerEl)
        .setName('Open notes in this vault')
        .setDesc('When the workbench asks, open the matching note in a vault tab. ' +
          'Note contents are never read or sent by this plugin.')
        .addToggle(toggle => {
          toggle.setValue(this.plugin.settings.openNotesInVault)
            .onChange(async value => {
              this.plugin.updateSetting('openNotesInVault', value);
              await this.plugin.saveSettings();
            });
        });
    }
  }

  AigentryWorkbenchPlugin = class AigentryWorkbenchPlugin extends Plugin {
    async onload() {
      this.views = new Set();
      this.unloaded = false;
      const loaded = sanitizeSettings(await this.loadData());
      if (this.unloaded) return;
      this.settings = loaded.settings;
      for (const note of loaded.notes) new Notice('Aigentry: ' + note);

// snapshot begin
      this.registerView(SNAPSHOT_VIEW_TYPE, leaf => new AigentrySnapshotView(leaf, this));
      this.addCommand({
        id: 'open-aigentry-snapshot',
        name: '작업대 스냅샷 열기 (읽기 전용)',
        callback: () => { void this.activateSnapshotView(); },
      });
// snapshot end
      this.registerView(VIEW_TYPE, leaf => new AigentryWorkbenchView(leaf, this));
      this.addRibbonIcon(VIEW_ICON, VIEW_TITLE, () => { void this.activateView(); });
      this.addCommand({
        id: 'open-aigentry-workbench',
        name: 'Open ' + VIEW_TITLE,
        callback: () => { void this.activateView(); },
      });
      this.addSettingTab(new AigentryWorkbenchSettingTab(this.app, this));
    }

    onunload() {
      this.unloaded = true;
      for (const view of this.views) void view.onClose();
    }

    updateSetting(key, value) {
      if (this.settings[key] === value) return;
// snapshot begin
      this.activationGeneration = (this.activationGeneration || 0) + 1;
      if (this.frameActivation) {
        this.frameActivation.cancelled = true;
        this.frameActivation = null;
      }
// snapshot end
      this.settings[key] = value;
      for (const view of this.views) view.settingsChanged();
    }

    async saveSettings() {
      await this.saveData(this.settings);
    }

    /** Reveal the single workbench leaf, creating it in the main area if needed. */
    async activateView() {
// snapshot begin
      if (this.frameActivation) return this.frameActivation.operation;
      const activation = { leaf: null, cancelled: false, operation: null };
      const settingsGeneration = this.activationGeneration;
      const current = () => !this.unloaded && !activation.cancelled &&
        settingsGeneration === this.activationGeneration;
      const operation = (async () => {
// snapshot end
      if (this.unloaded) return;
// snapshot begin
      await new Promise(resolve => this.app.workspace.onLayoutReady(resolve));
      if (!current()) return;
// snapshot end
      const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);
      const leaf = existing.length > 0 ? existing[0] : this.app.workspace.getLeaf('tab');
// snapshot begin
      activation.leaf = leaf;
// snapshot end
      if (existing.length === 0) await leaf.setViewState({ type: VIEW_TYPE, active: true });
// snapshot begin
      if (!current() || !this.app.workspace.getLeavesOfType(VIEW_TYPE).includes(leaf)) return;
      const opened = leaf.view instanceof AigentryWorkbenchView && leaf.view.openToken ? leaf.view : null;
      activation.view = opened;
      const token = opened?.openToken;
      const generation = opened?.generation;
      if (opened && (opened.frame || opened.allowedOrigin)) {
// snapshot end
      if (!this.unloaded) this.app.workspace.revealLeaf(leaf);
// snapshot begin
      } else {
        await this.app.workspace.revealLeaf(leaf);
        if (!current() || !this.app.workspace.getLeavesOfType(VIEW_TYPE).includes(leaf)) return;
        const view = leaf.view;
        if (!(view instanceof AigentryWorkbenchView) || !view.openToken) return;
        if (opened && (view !== opened || view.openToken !== token || view.generation !== generation)) return;
        void view.activateFrame();
      }
      })();
      activation.operation = operation;
      this.frameActivation = activation;
      const clear = () => { if (this.frameActivation === activation) this.frameActivation = null; };
      operation.then(clear, clear);
      return operation;
// snapshot end
    }
// snapshot begin

    /** Reveal or create the snapshot leaf, then load it once on this explicit request. */
    async activateSnapshotView() {
      if (this.unloaded) return;
      const settingsGeneration = this.activationGeneration;
      const existing = this.app.workspace.getLeavesOfType(SNAPSHOT_VIEW_TYPE);
      const leaf = existing.length > 0 ? existing[0] : this.app.workspace.getLeaf('tab');
      const pending = this.snapshotActivations ??= new WeakMap();
      const view = leaf.view instanceof AigentrySnapshotView ? leaf.view : null;
      const activation = { view, token: view?.openToken, generation: view?.generation, cancelled: false };
      pending.set(leaf, activation);
      const current = () => !this.unloaded && !activation.cancelled &&
        settingsGeneration === this.activationGeneration && pending.get(leaf) === activation &&
        this.app.workspace.getLeavesOfType(SNAPSHOT_VIEW_TYPE).includes(leaf) &&
        (!activation.view || (leaf.view === activation.view &&
          activation.view.openToken === activation.token && activation.view.generation === activation.generation));
      try {
        if (existing.length === 0) await leaf.setViewState({ type: SNAPSHOT_VIEW_TYPE, active: true });
        if (!current()) return;
        await this.app.workspace.revealLeaf(leaf);
        if (current() && activation.token) void activation.view.load();
      } finally {
        if (pending.get(leaf) === activation) pending.delete(leaf);
      }
    }
// snapshot end
  };

  AigentryWorkbenchPlugin.AigentryWorkbenchView = AigentryWorkbenchView;
// snapshot begin
  AigentryWorkbenchPlugin.AigentrySnapshotView = AigentrySnapshotView;
// snapshot end
  AigentryWorkbenchPlugin.AigentryWorkbenchSettingTab = AigentryWorkbenchSettingTab;
}

/* ------------------------------------------------------------------ *
 * Exports. Obsidian accepts either `module.exports` or `module.exports.default`
 * as the plugin class; the helpers ride along as properties so the offline
 * tests can reach them without an Obsidian runtime.
 * ------------------------------------------------------------------ */

const api = {
  VIEW_TYPE,
  DEFAULT_PORT,
  DEFAULT_SETTINGS,
  LOOPBACK_HOSTS,
  FRAME_SANDBOX,
  OPEN_NOTE_MESSAGE,
  parseLoopbackUrl,
  sanitizeSettings,
  isStateShape,
  describeState,
  isOpenableVaultPath,
  readOpenNoteMessage,
};

if (AigentryWorkbenchPlugin) {
  Object.assign(AigentryWorkbenchPlugin, api);
  AigentryWorkbenchPlugin.default = AigentryWorkbenchPlugin;
  module.exports = AigentryWorkbenchPlugin;
} else {
  module.exports = api;
}
