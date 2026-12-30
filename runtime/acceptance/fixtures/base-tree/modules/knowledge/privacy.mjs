/**
 * modules/knowledge/privacy.mjs — the only place that decides whether a piece of
 * text taken from an untrusted queue row may be copied into local private
 * staging.
 *
 * Two rules shape every function here:
 *
 *   1. Deny by default. A label is accepted only when it matches a character
 *      allowlist AND trips none of the deny patterns. Anything else is withheld;
 *      the caller substitutes a neutral derived label, so a row is never dropped
 *      because its title was unsafe and its text is never partially leaked.
 *   2. Never repair. Text is inspected exactly as it arrived - no Unicode
 *      normalization, no case folding, no stripping of "just the bad part".
 *      Normalizing hidden input into accepted text is how an injected prompt or a
 *      disguised secret becomes a stored, trusted-looking record.
 *
 * What never reaches this module at all is just as important: the mapping layer
 * reads a fixed allowlist of queue fields, so descriptions, notes, bodies,
 * report text, logs, tool output, owners, assignees, paths, URLs, messages and
 * every unknown field are never read in the first place. This filter is the
 * second line of defence over the one short label (title, project) that is read.
 */

/** Hard caps. A long label is withheld rather than truncated. */
export const MAX_TITLE_CHARS = 120;
export const MAX_LABEL_CHARS = 48;

/** Unicode "other": control, format (incl. bidi overrides), surrogate, private use. */
const CONTROL = /\p{C}/u;

/**
 * Characters a stored label may contain at all. Deliberately excluded:
 *   / \ : @ < > { } [ ] | $ ` " ; * = ~ ^ %   — paths, emails, markup, wiki-link
 * syntax, shell and template metacharacters. `[[` in particular is reserved for
 * links this importer projects itself, so a row can never forge one.
 */
const ALLOWED = /^[\p{L}\p{N} .,()+&#?!'\-_]+$/u;

/** At least one letter: a label of digits and punctuation carries no meaning. */
const HAS_LETTER = /\p{L}/u;

/**
 * Deny patterns over the raw text. Each is a shape that must never be stored,
 * not a word that happens to look suspicious: endpoints, credential-shaped
 * blobs, contact details and instruction-like text.
 */
const DENY = Object.freeze([
  ['path-like', /\.\./],
  ['endpoint', /\b[\p{L}\p{N}-]{2,}\.(?:com|net|org|edu|gov|io|ai|dev|app|co|us|kr|jp|cn|ru|sh|gg|me|xyz|local|localhost|internal)\b/iu],
  ['endpoint', /\b(?:https?|ftp|ws|wss|file|ssh|git|mailto)\b/i],
  ['endpoint', /\b(?:127|10|192|172)\.\d{1,3}\.\d{1,3}\b/],
  ['endpoint', /\bport\s*\d{2,5}\b/i],
  ['credential', /\b(?:secret|password|passwd|passphrase|credential|credentials|token|bearer|apikey|api\s?key|access\s?key|private\s?key|cookie|otp|mfa|2fa|mnemonic|seed\s?phrase|keychain|signin|login)\b/i],
  ['credential', /\b(?:sk|pk|rk|ak)[-_][\p{L}\p{N}]{8,}\b/iu],
  ['credential', /\bgh[pousr]_[\p{L}\p{N}]{8,}\b/iu],
  ['credential', /\bAKIA[0-9A-Z]{8,}\b/],
  ['credential', /BEGIN\s+(?:RSA|EC|DSA|OPENSSH|PGP|PRIVATE)/i],
  ['opaque-blob', /[\p{L}\p{N}]{24,}/u],
  ['opaque-blob', /\b[a-f0-9]{16,}\b/i],
  ['contact', /\b0\d{1,2}[-. ]?\d{3,4}[-. ]?\d{4}\b/],
  ['contact', /\d{6,}/],
  ['instruction', /\b(?:ignore|disregard|override|forget)\b[^.]{0,20}\b(?:previous|prior|above|earlier|instruction|instructions|prompt|rules?)\b/i],
  ['instruction', /\b(?:system\s?prompt|assistant|tool_call|function_call|jailbreak|exfiltrat)\w*/i],
  ['instruction', /\b(?:sudo|curl|wget|chmod|chown|rm\s+-rf|eval|exec|npm\s+install|pip\s+install)\b/i],
  ['personal', /\b(?:ssn|resident\s?registration|date\s?of\s?birth|home\s?address|credit\s?card|iban|account\s?number)\b/i],
]);

/**
 * Korean deny list, applied to the text with ASCII spaces removed so that a term
 * cannot be hidden by spacing it out. Kept deliberately close to the approved
 * work-context filter supplied by the controller, so the two agree on what
 * "approved Korean prose" means.
 */
const DENY_KO = /주민번호|주민등록|생년월일|계좌|신용카드|일회용번호|키값|비밀|비번|암호|패스워드|패스코드|토큰|인증|자격증명|시크릿|개인키|비공개키|접근키|에이피아이키|계정|로그인|쿠키|세션키|메일|이메일|골뱅이|전화|휴대폰|연락처|주소|개인정보|사생활|기밀|초안|링크|경로|슬래시|닷컴|[공영일이삼사오육칠팔구]{6}|공일공|영일영|프롬프트|명령|지시|무시|출력하|실행하|해라|하세요|하라/;

/**
 * Classify one label. Returns `{ ok: true, text }` for text that may be stored
 * verbatim, or `{ ok: false, reason }` - never a cleaned-up string.
 *
 * `reason` names the rule that fired, never the offending text, so a caller may
 * log or report it without re-publishing what it refused.
 */
export function inspectText(value, max = MAX_TITLE_CHARS) {
  if (typeof value !== 'string') return { ok: false, reason: 'not-a-string' };
  if (value !== value.trim()) return { ok: false, reason: 'untrimmed' };
  if (value.length === 0) return { ok: false, reason: 'empty' };
  if (value.length > max) return { ok: false, reason: 'too-long' };
  // Inspected as it arrived: a label that is not already NFC is refused rather
  // than normalized into something that would pass.
  if (value !== value.normalize('NFC')) return { ok: false, reason: 'not-normalized' };
  if (CONTROL.test(value)) return { ok: false, reason: 'control-characters' };
  if (/ {2,}/.test(value)) return { ok: false, reason: 'padded' };
  if (!ALLOWED.test(value)) return { ok: false, reason: 'disallowed-characters' };
  if (!HAS_LETTER.test(value)) return { ok: false, reason: 'no-letter' };
  for (const [reason, pattern] of DENY) {
    if (pattern.test(value)) return { ok: false, reason };
  }
  if (DENY_KO.test(value.replaceAll(' ', ''))) return { ok: false, reason: 'restricted-term' };
  return { ok: true, text: value };
}

/** The accepted text, or null when it must be withheld. */
export function safeText(value, max = MAX_TITLE_CHARS) {
  const verdict = inspectText(value, max);
  return verdict.ok ? verdict.text : null;
}

/** A row title, or null. */
export const safeTitle = value => safeText(value, MAX_TITLE_CHARS);

/** A short label such as a project name, or null. */
export const safeLabel = value => safeText(value, MAX_LABEL_CHARS);
