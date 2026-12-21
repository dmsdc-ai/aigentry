// Run with node tools/release/build-obsidian-native.mjs [absolute web index path].
// Rewrites only the sibling apps/obsidian-plugin/main.js. Idempotent: generated
// blocks are stripped and the remaining plugin must match the reviewed pin.
//
// The original source, command, settings and vault toggle are kept byte-for-byte
// outside marked additions. A bounded inert-document display supplements the
// original dynamic frame route. Generation also adds a SEPARATE
// explicit read-only snapshot view (command open-aigentry-snapshot) rendered
// natively from the pinned web workbench. Neither mode switches to the other.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';

const main = new URL('../../apps/obsidian-plugin/main.js', import.meta.url);
const html = readFileSync(process.argv[2] || new URL('../../apps/web/index.html', import.meta.url), 'utf8');
const prior = readFileSync(main, 'utf8');
// Strip this generator's blocks and, for a native1235 tree, its markers too.
const original = prior.replace(/^\/\/ snapshot begin\n[\s\S]*?^\/\/ snapshot end\n/gm, '')
  .replace(/^\/\/ native begin\n[\s\S]*?^\/\/ native end\n/gm, '')
  .replace(/^\/\/ original: /gm, '');
function pin(text, expected) {
  if (createHash('sha256').update(text).digest('hex') !== expected)
    throw Error('Unreviewed input or damaged generation markers');
}
pin(original, '7788c78acda99d706276070912ce678fbabb5915ddc12337a1fac759aa533251');
pin(html, 'ca4ed4dce32c1dfb74b0529f2548edf9981fda961c1a5ff0b7d6ea890eaff14c');
const web = html.split('\n');
function lines(start, end = start) {
  return web.slice(start - 1, end).join('\n');
}

// Compile the pinned static sprite to nested SVG DOM calls.
function sprite() {
  let code = '';
  for (const [, close, tag, attrs, single] of lines(279,315).matchAll(/<(\/?)(\w+)([^>]*?)(\/?)>/g)) {
    if (close) { code += ')'; continue; }
    if (code) code += ',\n';
    const props = Object.fromEntries(Array.from(attrs.matchAll(/([\w-]+)="([^"]*)"/g), m => [m[1],m[2]]));
    delete props.style;
    code += "s('" + tag + "', " + JSON.stringify(props).replace('"id":', '"id":prefix + ');
    if (single) code += ')';
  }
  return code;
}

// Every patch must match exactly once, so an input drift fails instead of
// silently shipping an unpatched claim or selection rule.
function once(text, from, to) {
  const count = text.split(from).length - 1;
  if (count !== 1) throw Error('Patch anchor matched ' + count + ' times: ' + from.slice(0, 60));
  return text.replace(from, () => to);
}

const prelude = `let nativeSequence = 0;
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
}`;

let renderer = [
prelude,
lines(328,349), lines(353,360), lines(374,381), lines(393), lines(526,586), '  online: true,', lines(588,600),
lines(605,618),
`    else if (['id','for','list','name','aria-describedby'].includes(key)) el.setAttribute(key, prefix + value);
    else if (key.startsWith('on')) {
      if (!props.disabled) el.addEventListener(key.slice(2), event => {
        if (!disposed && root.contains(el)) { clearNotice(); value(event); }
      });
    }`,
lines(620,693).replaceAll("href: '#i-", "href: '#' + prefix + 'i-"),
lines(695,719), lines(725,761), lines(917), lines(1603,1661), lines(1750,1756),
lines(1819), lines(1821), "    ...unavailable }, icon('plus'), '새 ' + KIND_LABEL[kind]);", lines(1826,1827),
// Common render, navigation, filtering and detail views.
lines(1925,1945).replace('const scrolls = {};', 'const scrolls = Object.create(null);'), `  root.replaceChildren(h('button', { type: 'button', class: 'skip', onclick: () => findFid('view-head')?.focus() }, '본문으로 건너뛰기'), buildApp());`, lines(1948,1999), '      onclick: refreshState,', lines(2004,2011),
lines(2012).split(", h('kbd', null, 'Ctrl')")[0] + ", ' · 읽기 전용'));",
lines(2013,2061), lines(2063,2068), lines(2070,2139),
lines(2208,2211).replace('고르거나 새 작업을 만드세요', '고르세요'), lines(2213,2221), lines(2223,2225), '      sessionSection(t)));', lines(2228),
lines(2236,2241),
`  const draft = snapshot(kind, rec);
  const locked = true;
  const error = null;`,
lines(2267,2286).replace(/on(change|input): \(e\) => set\(spec.f, e.target.value\)/g, 'disabled: true'),
`  return h('div', { class: 'form' },`, lines(2308),
`    h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn', ...unavailable, 'data-fid': 'save' }, '저장'),
      h('span', { class: 'hint' }, '읽기 전용')));
}`,
lines(2316,2323), lines(2337,2349), '    null);', lines(2354),
lines(2367,2443).replace('!canLink(n, t)', 'true').replace(', onchange: () => toggleNoteLink(n, t)', '')
  .replace('newSessionPicker()', "h('button', { type: 'button', class: 'btn', ...unavailable }, '새 세션')"),
lines(2463,2527).replace('고르거나 새 노트를 만드세요', '고르세요').replace("id: 'sess-host'", "disabled: true, id: 'sess-host'"),
lines(2529,2539), lines(2541,2553).replace('disabled: !canLink(n, current), onclick: () => toggleNoteLink(n, current),','...unavailable,'),
'      null));', lines(2555),
// No replay, terminal requests or persistence in this mount.
lines(2581,2609), "        h('p', null, '읽기 전용 · 메모리만 사용합니다.'),",
lines(2611,2628), "      h('div', { class: 'empty' }, '읽기 전용 · 대기열 사용 불가')),",
"    h('section', { class: 'panel' }, '기기 감사 기록 사용 불가')));",
lines(2636,2664), lines(2722,2764),
'function keydown(event) { clearNotice();', lines(2766,2769).replace('el instanceof HTMLElement', 'el'),
lines(2771,2780), '}',
`if (!validSnapshot(raw) || !uniqueIdentities(raw)) throw Error('Invalid snapshot');
const resumed = resume && resume.storeId === raw.storeId ? resume : null;
if (resumed) {
  for (const key of RESUME_FILTERS) if (typeof resumed[key] === 'string') state[key] = resumed[key];
  if (!VIEWS.some(v => v.id === state.view)) state.view = 'bench';
}
applyState(normState(raw), false);
const notice = resumed ? restoreSelection(resumed) : '';
state.desktopEditor = true; // Use the web read-only conflict presentation.
shell.appendChild(` + sprite() + `);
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
}`
].join('\n')
.replaceAll('refreshSessions()', 'refreshState()').replaceAll('manualSync()', 'refreshState()')
.replaceAll('state.actionBusy || !state.online || !state.capabilities.sessions', 'true')
.replace(/, onclick: \(\) => sessionAction\(.*?\) \}, icon/g, ' }, icon')
.replace(/^ +onclick: \(\) => sessionAction.*$/gm, '')
.replace('승인은 대기열에 넣지 않습니다. 연결된 상태에서만 보냅니다.', '읽기 전용')
.replace('오프라인에서는 세션을 제어할 수 없습니다.', '읽기 전용')
.replace('새로고침 및 로컬 저장', '새로고침').replace('기본 호스트 선택 · 생성·위임 요청에 적용', '호스트 선택 · 이 화면에만 적용')
.replace('이 브라우저', 'Obsidian').replace('이 항목의 브라우저 대기 없음','읽기 전용').replace('브라우저 대기열 비어 있음','읽기 전용')
.replace('SSTATE[sess.state] ||', '(Object.hasOwn(SSTATE, sess.state) && SSTATE[sess.state]) ||')
.replace(/(STATUS|PRIORITY)\[value\] \|\|/g, '(Object.hasOwn($1, value) && $1[value]) ||');

// Honest read-only labels: one GET is a snapshot, not a live, local or owned connection.
for (const [from, to] of [
  ["'읽기 전용 · 데스크톱 소유자가 충돌을 정리해야 합니다'", "'읽기 전용 · 이 화면에서는 충돌을 정리할 수 없습니다'"],
  ["(state.lastSync ? '로컬 새로고침 ' + ago(state.lastSync) : '로컬 새로고침 전')", 'snapshotLabel()'],
  ["state.refreshing ? '불러오는 중' : state.online ? '온라인' : '오프라인',", "state.refreshing ? '불러오는 중' : '읽기 전용 스냅샷',"],
  ["column('내 버전 · 이 기기', mineBody, 'mine'), column('서버 버전 · 현재 head ' + rec.revision",
    "column('제출된 버전 · 출처 미확인', mineBody, 'mine'), column('저장된 버전 · head ' + rec.revision"],
  ["icon(state.online ? 'online' : 'offline'),", "icon('clock'),"],
  ["h('div', { class: 'big' }, state.online ? '온라인' + (state.lastSync ? (state.desktopEditor ? ' · 로컬 새로고침 ' : ' · 마지막 동기화 ') + ago(state.lastSync) : '') : '오프라인 · 편집은 이 기기의 대기열에'),",
    "h('div', { class: 'big' }, '읽기 전용 · ' + snapshotLabel()),"],
  ["h('dt', null, '로컬 캐시')", "h('dt', null, '저장 방식')"],
  ["deviceCard('laptop', '이 기기', 'Obsidian', here, state.online ? (state.lastSync ? ago(state.lastSync) : state.desktopEditor ? '새로고침 전' : '동기화 전') : '연결 끊김'),",
    "deviceCard('laptop', '이 화면', 'Obsidian 읽기 전용 보기', here, snapshotLabel()),"],
  // Every detail pane offers a way back to the list, including empty ones.
  ["loadingOrEmpty('왼쪽에서 작업을 고르세요.'))", "backButton(), loadingOrEmpty('왼쪽에서 작업을 고르세요.'))"],
  ["loadingOrEmpty('왼쪽에서 노트를 고르세요.'))", "backButton(), loadingOrEmpty('왼쪽에서 노트를 고르세요.'))"],
  ["h('div', { class: 'empty' }, '세션을 고르세요.'))", "backButton(), h('div', { class: 'empty' }, '세션을 고르세요.'))"],
  ["h('section', { class: 'pane-detail', 'aria-label': '세션 상세' }, h('div', { class: 'empty' }, '표시할 세션이 없습니다.'))",
    "h('section', { class: 'pane-detail', 'aria-label': '세션 상세' }, backButton(), h('div', { class: 'empty' }, '표시할 세션이 없습니다.'))"],
]) renderer = once(renderer, from, to);

const snapshotView = `  /** Separate explicit read-only snapshot. No frame, storage, message bridge or global listener. */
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
`;

const constants = `/** Explicit opt-in read-only snapshot view. Never opened or loaded automatically. */
const SNAPSHOT_VIEW_TYPE = 'aigentry-workbench-snapshot';
const SNAPSHOT_TITLE = 'Aigentry 작업대 스냅샷 (읽기 전용)';
function snapshotSummary(state) {
  const conflicts = state.conflicts.length;
  return '읽기 전용 스냅샷 · 기록 ' + state.records.length + ' · 슬롯 ' + state.slots +
    (conflicts ? ' · 충돌 ' + conflicts : ' · 충돌 없음');
}`;

// No remote HTML is parsed into the plugin DOM. This deliberately small grammar
// admits text documents only; unsupported documents retain the guarded frame route.
const staticDocument = String.raw`function inertDocumentText(source) {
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
}`;

const displayStatic = `      const documentResult = await readLocalDocument(parsed, cancel => { this.cancelDocumentRead = cancel; });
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
`;

// Registered before the default view: registration order has no effect in
// Obsidian, and the default view type, factory and command stay unchanged.
const register = `      this.registerView(SNAPSHOT_VIEW_TYPE, leaf => new AigentrySnapshotView(leaf, this));
      this.addCommand({
        id: 'open-aigentry-snapshot',
        name: '작업대 스냅샷 열기 (읽기 전용)',
        callback: () => { void this.activateSnapshotView(); },
      });`;

const activate = `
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
    }`;

// Insert marked blocks before exact anchor lines. Nothing original is removed.
const plugin = original.split('\n');
function insertBefore(anchor, code) {
  const at = plugin.flatMap((line, i) => line === anchor ? [i] : []);
  if (at.length !== 1) throw Error('Anchor not unique: ' + anchor);
  plugin[at[0]] = '// snapshot begin\n' + code + '\n// snapshot end\n' + plugin[at[0]];
}
function surround(anchor, before, after) {
  const at = plugin.flatMap((line, i) => line === anchor ? [i] : []);
  if (at.length !== 1) throw Error('Anchor not unique: ' + anchor);
  const block = code => code ? '// snapshot begin\n' + code + '\n// snapshot end\n' : '';
  plugin[at[0]] = block(before) + anchor + '\n' + block(after).trimEnd();
}
// Keep the original mount statement live, but owned by an explicit per-leaf
// callback. Opening/restoring the view only installs it; it does not invoke it.
surround('      await this.mount();',
  `      this.activateFrame = async () => {
        if (this.openToken !== token || this.plugin.unloaded || this.frame || this.allowedOrigin) return;`,
  `      };
      this.setStatus('Not loaded. Use the workbench command or Reconnect.', 'pending');`);
// The transaction coalesces only explicit legacy commands while a leaf becomes
// ready. It never grants another leaf permission to fetch from onOpen.
surround('    async activateView() {', '',
  `      if (this.frameActivation) return this.frameActivation.operation;
      const activation = { leaf: null, cancelled: false, operation: null };
      const settingsGeneration = this.activationGeneration;
      const current = () => !this.unloaded && !activation.cancelled &&
        settingsGeneration === this.activationGeneration;
      const operation = (async () => {`);
insertBefore('      const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE);',
  `      await new Promise(resolve => this.app.workspace.onLayoutReady(resolve));
      if (!current()) return;`);
surround("      const leaf = existing.length > 0 ? existing[0] : this.app.workspace.getLeaf('tab');", '',
  '      activation.leaf = leaf;');
surround('      if (!this.unloaded) this.app.workspace.revealLeaf(leaf);',
  `      if (!current() || !this.app.workspace.getLeavesOfType(VIEW_TYPE).includes(leaf)) return;
      const opened = leaf.view instanceof AigentryWorkbenchView && leaf.view.openToken ? leaf.view : null;
      activation.view = opened;
      const token = opened?.openToken;
      const generation = opened?.generation;
      if (opened && (opened.frame || opened.allowedOrigin)) {`,
  `      } else {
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
      return operation;`);
insertBefore('      this.plugin.views?.delete(this);',
  `      const activation = this.plugin.frameActivation;
      if (activation?.view === this || activation?.leaf?.view === this) {
        activation.cancelled = true;
        this.plugin.frameActivation = null;
      }`);
insertBefore('      this.settings[key] = value;',
  `      this.activationGeneration = (this.activationGeneration || 0) + 1;
      if (this.frameActivation) {
        this.frameActivation.cancelled = true;
        this.frameActivation = null;
      }`);
insertBefore('let obsidian = null;', constants);
insertBefore('let AigentryWorkbenchPlugin = null;', staticDocument);
insertBefore('      // Revoke ownership before removing DOM nodes or awaiting persistence.',
  '      this.cancelDocumentRead?.();\n      this.cancelDocumentRead = null;\n      this.inertFrame = null;');
insertBefore("      this.setStatus(describeState(probe.state), 'ok');", displayStatic);
insertBefore('      if (!this.frame || !this.allowedOrigin || this.navigationBlocked) return;',
  '      // A plugin-authored text-only document has no navigation or message capability.\n' +
  '      if (this.frame && this.frame === this.inertFrame) return;');
insertBefore('      if (!this.allowedOrigin || event.origin !== this.allowedOrigin) return;',
  '      if (this.frame && this.frame === this.inertFrame) return;');
insertBefore('  /** The embedded workbench. Owns the frame, the guard and the status line. */', renderer);
insertBefore('  /** Settings: one validated loopback URL and one vault-handoff switch. */', snapshotView);
insertBefore('      this.registerView(VIEW_TYPE, leaf => new AigentryWorkbenchView(leaf, this));', register);
insertBefore('  };', activate);
insertBefore('  AigentryWorkbenchPlugin.AigentryWorkbenchSettingTab = AigentryWorkbenchSettingTab;',
  '  AigentryWorkbenchPlugin.AigentrySnapshotView = AigentrySnapshotView;');
const output = plugin.join('\n');
new Script(output);
writeFileSync(main, output);
