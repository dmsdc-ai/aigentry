'use strict';
/**
 * Synthetic test data. Nothing here describes a real project, session, host or
 * person: every record is invented for the run and lives only in the run's own
 * ephemeral data root.
 *
 * Ids deliberately cover both shapes the contract accepts - lowercase hyphen
 * slugs and original numeric/dotted queue strings - because a harness that only
 * exercises slugs would never notice a dotted id being renumbered.
 */

const PROJECT = 'qa-harness';

/** A field the contract does not define; it must survive a write/read round trip. */
const UNKNOWN_FIELD = 'qaUnknownField';
const UNKNOWN_VALUE = { marker: 'preserve-me', nested: [1, 2, 3] };

/**
 * XSS probes. Each payload tries to reach the same two observable effects:
 * set window.__qaXss, or materialise an element with id qa-xss-marker.
 * A correctly escaping UI renders all of them as inert text.
 */
const XSS_MARKER_ID = 'qa-xss-marker';
const XSS_FLAG = '__qaXss';
const XSS_PAYLOADS = [
  '<img src=x onerror="window.__qaXss=\'img\'">',
  '<scr' + 'ipt>window.__qaXss="script"</scr' + 'ipt>',
  '"><svg onload="window.__qaXss=\'svg\'"></svg>',
  '</textarea><b id="qa-xss-marker">marker</b>',
  'javascript:window.__qaXss="href"',
  '{{constructor.constructor("window.__qaXss=1")()}}',
];
const XSS_TEXT = XSS_PAYLOADS.join(' ');

const task = (id, overrides) => ({
  source: 'current',
  kind: 'task',
  id,
  body: {
    title: `QA 합성 작업 ${id}`,
    project: PROJECT,
    status: 'todo',
    priority: 'mid',
    note: '합성 데이터입니다. 실제 작업이 아닙니다.',
    ...(overrides || {}),
  },
});

const note = (id, overrides) => ({
  source: 'current',
  kind: 'note',
  id,
  body: {
    title: `QA 합성 노트 ${id}`,
    project: PROJECT,
    body: '합성 노트 본문. 실제 보관소와 연결되지 않습니다.',
    tags: 'qa, synthetic',
    ...(overrides || {}),
  },
});

/** The records every run seeds before any UI is opened. */
function seeds() {
  return [
    task('qa-bench-task', { title: 'QA 합성 작업 · 작업대 첫 화면', status: 'doing', priority: 'high' }),
    task('9001.4', { title: 'QA 합성 작업 · 점 있는 원본 번호', note: '점 있는 번호가 그대로 보존되는지 본다.' }),
    task('qa-status-task', { title: 'QA 합성 작업 · 상태 변경 대상', status: 'todo', priority: 'low' }),
    task('qa-conflict-task', { title: 'QA 합성 작업 · 충돌 대상', status: 'doing' }),
    task('qa-offline-task', { title: 'QA 합성 작업 · 오프라인 복구 대상', status: 'todo' }),
    task('qa-xss-task', { title: `QA XSS ${XSS_PAYLOADS[0]}`, note: XSS_TEXT }),
    note('qa-note-alpha', { title: 'QA 합성 노트 · 지식 흐름', tags: 'qa, 지식', [UNKNOWN_FIELD]: UNKNOWN_VALUE }),
    note('qa-note-linked', { title: 'QA 합성 노트 · 작업 연결', taskId: 'qa-bench-task' }),
    note('qa-xss-note', { title: 'QA XSS 노트', body: XSS_TEXT, tags: `qa, ${XSS_PAYLOADS[3]}` }),
  ];
}

/** Keys of records that must never be invented by the UI out of thin air. */
const KNOWN_IDS = seeds().map(seed => seed.id);

/** An id that is never seeded: if the UI ever shows it, that is ghost data. */
const GHOST_ID = 'qa-ghost-never-seeded';

const KEY = {
  bench: { source: 'current', kind: 'task', id: 'qa-bench-task' },
  dotted: { source: 'current', kind: 'task', id: '9001.4' },
  status: { source: 'current', kind: 'task', id: 'qa-status-task' },
  conflict: { source: 'current', kind: 'task', id: 'qa-conflict-task' },
  offline: { source: 'current', kind: 'task', id: 'qa-offline-task' },
  xssTask: { source: 'current', kind: 'task', id: 'qa-xss-task' },
  noteAlpha: { source: 'current', kind: 'note', id: 'qa-note-alpha' },
  xssNote: { source: 'current', kind: 'note', id: 'qa-xss-note' },
};

module.exports = {
  PROJECT,
  UNKNOWN_FIELD,
  UNKNOWN_VALUE,
  XSS_PAYLOADS,
  XSS_TEXT,
  XSS_MARKER_ID,
  XSS_FLAG,
  GHOST_ID,
  KNOWN_IDS,
  KEY,
  seeds,
  task,
  note,
};
