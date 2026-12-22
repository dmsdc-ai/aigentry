/**
 * Task 1370 — localized, honest refusal reasons for host/session capability.
 *
 * Every refusal in modules/terminals/* and apps/server/sessions.mjs names exactly
 * one reason code from this table. A code states what was actually missing or did
 * not match; none of them says "not supported" for something that was simply never
 * checked, and none of them invites the caller to retry with wider privilege.
 *
 * Localization: ko is the project language (AGENTS.md is written in Korean) and en
 * is carried alongside so a non-Korean reader sees the same fact rather than an
 * opaque code. The wire field is a single `error` string per the shared contract;
 * `code` is additive and stable for tests and logs.
 *
 *   import { reason } from './reasons.mjs';
 *   reason('no-adapter');            // { code, error, ko, en }
 *   reason('attempt-mismatch', { expected, actual });
 *
 * Node >=18, ESM, core modules only, no I/O.
 */

/** Fixed table. A code that is not here is a programming error, not a runtime state. */
const REASONS = Object.freeze({
  'no-adapter': {
    ko: '검증된 세션 어댑터가 바인딩되지 않아 세션 동작을 수행할 수 없습니다.',
    en: 'No verified session adapter is bound, so session actions cannot be performed.',
  },
  'adapter-shape': {
    ko: '바인딩된 세션 어댑터가 필수 계약(hostId, capabilities, proof, listSessions, perform)을 만족하지 않습니다.',
    en: 'The bound session adapter does not satisfy the required contract (hostId, capabilities, proof, listSessions, perform).',
  },
  'host-unverified': {
    ko: '현재 호스트를 증거로 확인하지 못했습니다. 확인되지 않은 호스트에서는 세션 동작이 기본 차단됩니다.',
    en: 'The current host could not be confirmed from evidence; session actions are disabled by default on an unconfirmed host.',
  },
  'host-mismatch': {
    ko: '어댑터가 선언한 호스트가 현재 증거로 확인된 호스트와 다릅니다.',
    en: 'The adapter declares a host other than the one confirmed from the current evidence.',
  },
  'authority-missing': {
    ko: '권한 근거(authority)가 런타임에 주입되지 않았거나 어댑터의 권한 근거와 일치하지 않습니다.',
    en: 'No authority grant was injected into the runtime, or it does not match the adapter grant.',
  },
  'attempt-mismatch': {
    ko: '어댑터의 attempt 값이 현재 워커 attempt와 일치하지 않습니다.',
    en: 'The adapter attempt does not match the current worker attempt.',
  },
  'task-mismatch': {
    ko: '어댑터의 task 값이 현재 태스크와 일치하지 않습니다.',
    en: 'The adapter task does not match the current task.',
  },
  'sid-mismatch': {
    ko: '어댑터의 sid 값이 현재 세션 식별자와 일치하지 않습니다.',
    en: 'The adapter sid does not match the current session id.',
  },
  'workspace-mismatch': {
    ko: '어댑터의 워크스페이스가 현재 워크스페이스와 일치하지 않습니다.',
    en: 'The adapter workspace does not match the current workspace.',
  },
  'not-foreground': {
    ko: '보이는 전경 터미널이 확인되지 않았습니다(TTY 또는 사용자 참석 증거 없음).',
    en: 'No visible foreground terminal was confirmed (no TTY or no attended-session evidence).',
  },
  'scope-denied': {
    ko: '요청한 동작이 어댑터에 허용된 scope에 없습니다.',
    en: 'The requested action is not in the scope granted to the adapter.',
  },
  'invalid-body': {
    ko: '요청 본문이 평범한 JSON 객체가 아닙니다.',
    en: 'The request body is not a plain JSON object.',
  },
  'unknown-field': {
    ko: '요청 본문에 알 수 없는 필드가 있습니다.',
    en: 'The request body carries an unknown field.',
  },
  'unknown-action': {
    ko: "action은 'create', 'pause', 'resume', 'approve', 'delegate', 'stop' 중 하나여야 합니다.",
    en: "action must be one of 'create', 'pause', 'resume', 'approve', 'delegate', 'stop'.",
  },
  'missing-field': {
    ko: '이 동작에 필요한 필드가 요청 본문에 없습니다.',
    en: 'A field required by this action is missing from the request body.',
  },
  'invalid-field': {
    ko: '요청 본문의 필드 값이 허용된 형식이 아닙니다.',
    en: 'A field in the request body is not in an accepted form.',
  },
  'adapter-failed': {
    ko: '바인딩된 어댑터가 동작을 거부했거나 실패했습니다.',
    en: 'The bound adapter refused the action or failed.',
  },
  'adapter-response': {
    ko: '어댑터가 반환한 세션 레코드가 계약 형식을 만족하지 않습니다.',
    en: 'The session record returned by the adapter does not satisfy the contract shape.',
  },
});

export const REASON_CODES = Object.freeze(Object.keys(REASONS));

/** Locales this module can render. Anything else falls back to 'ko' plus English. */
const LOCALES = Object.freeze(['ko', 'en']);

/**
 * One refusal, ready for both a JSON body and a log line.
 *
 * `detail` is appended verbatim to both languages, so a caller may say *which*
 * field or value failed without inventing a new sentence. It must stay free of
 * secrets: callers pass identifiers and field names, never credentials or bodies.
 */
export function reason(code, { detail, locale = 'ko' } = {}) {
  const entry = REASONS[code];
  if (!entry) throw new Error(`Unknown refusal reason code: ${code}`);
  const suffix = typeof detail === 'string' && detail.length > 0 ? ` (${detail})` : '';
  const ko = entry.ko + suffix;
  const en = entry.en + suffix;
  const picked = LOCALES.includes(locale) ? locale : 'ko';
  // English readers get the English sentence; everyone else gets Korean with the
  // English sentence in parentheses, so no reader is left with an untranslated code.
  const error = picked === 'en' ? en : `${ko} (${en})`;
  return Object.freeze({ code, error, ko, en, locale: picked });
}

/** The non-2xx JSON body of the shared contract: `{ error }`, plus a stable code. */
export function errorBody(code, options) {
  const { error, ...rest } = reason(code, options);
  return Object.freeze({ error, code: rest.code });
}
