'use strict';
/**
 * Selector catalogue.
 *
 * Each entry is an ordered list of *strategies* for one purpose, not a single
 * brittle path. Accessible role and name come first because they are what a
 * user actually perceives; explicit test ids and the design's own data-fid
 * hooks follow; structural CSS is the last resort. A purpose that no strategy
 * reaches is reported as inconclusive together with everything that was tried,
 * so a renamed control is never silently read as a product failure.
 *
 * Names are matched case-insensitively against the approved Korean design
 * vocabulary and the obvious English equivalents.
 */

const role = (roleName, name, extra) => ({ kind: 'role', role: roleName, name, ...(extra || {}) });
const label = text => ({ kind: 'label', label: text });
const text = value => ({ kind: 'text', text: value });
const css = value => ({ kind: 'css', css: value });
const testId = value => ({ kind: 'testId', testId: value });

const escapeForRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const VIEW_NAMES = {
  bench: /작업대|워크벤치|workbench|bench|tasks?/i,
  sess: /세션|sessions?/i,
  know: /지식|노트|knowledge|notes?/i,
  sync: /동기화|sync/i,
  host: /호스트|hosts?/i,
};

const FIELD_NAMES = {
  title: /제목|title/i,
  status: /상태|status/i,
  priority: /우선순위|우선|priority/i,
  note: /메모|note/i,
  tags: /태그|tags/i,
  body: /본문|내용|body/i,
};

/** Status code -> the labels a UI may legitimately show for it. */
const STATUS_LABELS = {
  todo: /할 ?일|todo/i,
  doing: /진행 ?중|doing/i,
  review: /검토|review/i,
  done: /완료|done/i,
};

const target = (purpose, strategies, extra) => ({ purpose, strategies, ...(extra || {}) });

/** The only tags that can be an editable field; see `accept` in find.cjs. */
const FIELD_TAGS = ['input', 'select', 'textarea'];

const SELECTORS = {
  appRoot: () => target('application root', [
    css('#app'),
    css('[data-pane]'),
    css('main'),
    css('body > div'),
  ]),

  navBar: () => target('primary navigation', [
    role('navigation', /주요 화면|주요|navigation|main/i),
    css('nav.rail'),
    css('[role="tablist"]'),
    css('nav'),
  ]),

  navTo: viewId => target(`navigate to '${viewId}'`, [
    role('button', VIEW_NAMES[viewId]),
    role('link', VIEW_NAMES[viewId]),
    role('tab', VIEW_NAMES[viewId]),
    testId(`nav-${viewId}`),
    css(`[data-fid="nav:${viewId}"]`),
    css(`nav [data-view="${viewId}"]`),
    css(`nav a[href*="${viewId}"]`),
  ]),

  listPane: () => target('list pane', [
    css('.pane-list'),
    testId('list'),
    css('[data-pane-role="list"]'),
    role('list'),
  ]),

  detailPane: () => target('detail pane', [
    css('.pane-detail'),
    testId('detail'),
    css('[data-pane-role="detail"]'),
    css('[aria-label*="상세"]'),
    css('form'),
  ]),

  rowById: id => target(`list row for '${id}'`, [
    css(`[data-fid="task:${cssEscape(id)}"]`),
    css(`[data-fid="note:${cssEscape(id)}"]`),
    testId(`row-${id}`),
    css(`[data-id="${cssEscape(id)}"]`),
    role('button', new RegExp(escapeForRegExp(id))),
    css(`li:has-text("${id}") button`),
    text(id),
  ]),

  rowIds: () => target('all visible record ids', [
    css('.row-item .id'),
    css('[data-id]'),
    css('.row-item'),
  ]),

  // The accessible-name strategies stay first, so a field that loses its label
  // is still noticed, but only a real form control can satisfy this purpose: a
  // record id or title that happens to contain the field word ('qa-status-task',
  // '상태 변경 대상') puts that word into the aria-label of the detail header and
  // of the form itself, and getByLabel() matches those elements too.
  field: name => target(`'${name}' field`, [
    label(FIELD_NAMES[name]),
    css(`#f-${name}`),
    css(`[data-fid="f-${name}"]`),
    testId(`field-${name}`),
    css(`[name="${name}"]`),
    role(name === 'status' || name === 'priority' ? 'combobox' : 'textbox', FIELD_NAMES[name]),
  ], { accept: FIELD_TAGS }),

  /** A status editor that is not a <select>: named chips or radios. */
  statusControl: code => target(`status control for '${code}'`, [
    role('radio', STATUS_LABELS[code]),
    role('button', STATUS_LABELS[code]),
    css(`[data-status="${code}"]`),
  ]),

  save: () => target('save control', [
    role('button', /저장|save/i),
    css('[data-fid="save"]'),
    testId('save'),
    css('form button[type="submit"]'),
    css('button[type="submit"]'),
  ]),

  back: () => target('back to list control', [
    role('button', /목록|뒤로|back/i),
    css('[data-fid="back"]'),
    testId('back'),
    css('.back'),
  ]),

  search: () => target('search box', [
    role('searchbox'),
    css('input[type="search"]'),
    css('[data-fid="search"]'),
    testId('search'),
  ]),

  conflictBlock: () => target('conflict block', [
    css('.conflict'),
    css('[aria-label*="충돌"]'),
    testId('conflict'),
    role('region', /충돌|conflict/i),
    text(/충돌|conflict/i),
  ]),

  conflictKeepMine: () => target('keep my version control', [
    role('button', /내 버전|이 기기|keep ?mine|mine/i),
    css('[data-fid="cf:local"]'),
    testId('conflict-keep-mine'),
  ]),

  conflictKeepRemote: () => target('keep remote version control', [
    role('button', /원격|다른 기기|keep ?theirs|remote/i),
    css('[data-fid="cf:remote"]'),
    testId('conflict-keep-remote'),
  ]),

  connectionIndicator: () => target('connection indicator', [
    role('switch', /연결|connection|online/i),
    css('[data-fid="top:online"]'),
    testId('connection'),
    text(/오프라인|offline|온라인|online/i),
  ]),

  offlineEvidence: () => target('offline or queued evidence', [
    text(/오프라인|offline|대기열|queued|연결이 끊|재연결|reconnect/i),
    css('[data-fid="top:queue"]'),
    testId('queue-badge'),
    role('status'),
    role('alert'),
  ]),

  liveRegion: () => target('live region', [
    css('[role="status"]'),
    css('[aria-live]'),
    css('#live'),
  ]),
};

/** Minimal CSS attribute-value escaping for ids such as 9001.4. */
function cssEscape(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

module.exports = { SELECTORS, VIEW_NAMES, FIELD_NAMES, STATUS_LABELS, FIELD_TAGS, escapeForRegExp, target, role, label, text, css, testId };
