/**
 * Removes credential-shaped text from strings bound for logs and user-visible messages. It has no
 * imports, so every layer that writes output can use it.
 */

/** Credential key suffixes; prefixes are bounded so matching stays linear on adversarial input. */
const SECRET_KEY_SUFFIX = String.raw`(?:password|passphrase|pwd|token|secret|(?:set[-_])?cookie|account[_-]?key|access[_-]?key|api[_-]?key|private[_-]?key|subscription[_-]?key)`;
/** Credential key names, with any `word_` prefix (`client_secret`, `SharedAccessKey`). */
const SECRET_KEY = String.raw`\w*${SECRET_KEY_SUFFIX}`;
/** Quoted JSON/object keys also allow hyphenated HTTP header prefixes (`x-api-key`). */
const QUOTED_SECRET_KEY = String.raw`[\w-]{0,128}${SECRET_KEY_SUFFIX}`;
/** A value an earlier pass already replaced; later passes leave it alone. */
const NOT_REDACTED_YET = String.raw`(?!\[(?:token )?removed\])`;
/** A bare `key: value` value of only closing brackets or `.!?` (`Unexpected token: }`) is prose. */
const NOT_CLOSING_PUNCTUATION = String.raw`(?![)\]}>.!?]+(?![^\s;,]))`;
/**
 * Longest braced value scanned for its closing brace. A brace has no second opener to stop the
 * scan, so an unbounded search would repeat to the end of the text for every unclosed `key={`.
 */
const MAX_BRACED_VALUE_LENGTH = 1024;
/**
 * A connection-string value: quoted (doubled quote escapes), braced, or bare up to `;` or
 * whitespace. An opening quote or brace without its closer takes the rest of the line up to `;`.
 */
const SECRET_VALUE = String.raw`(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|\{(?:[^}]|\}\}){0,${MAX_BRACED_VALUE_LENGTH}}\}|["'{][^;\r\n]*|[^;\s]+)`;
/**
 * Credential literals that identify themselves, with no key name before them: a vendor prefix and
 * a long run. Precision over recall: each anchors on its prefix, every quantifier is bounded and
 * none nested, so matching stays linear on adversarial input.
 */
const PREFIXED_CREDENTIALS: readonly RegExp[] = [
  /\b(?:sk|key)-[A-Za-z0-9_-]{12,4096}/gi,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  /\bgh[porsu]_[A-Za-z0-9]{20,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,255}\b/g,
];

/** Looser provider keys (`api-`, `sk_`). Too loose for the trace refusal: redactSecrets only. */
const PREFIXED_KEY_LOOSE = /('(?:\w+\.)+(?:sk|key|api)[-_][A-Za-z0-9]{8,}')|\b(?:sk|key|api)[-_][A-Za-z0-9]{8,}\b/gi;

/** Compiled once: {@link redactSecrets} runs on every bridge log line. */
const KEY_EQUALS_VALUE = new RegExp(String.raw`\b(${SECRET_KEY})\s*=\s*${NOT_REDACTED_YET}${SECRET_VALUE}`, 'gi');
const QUOTED_KEY_VALUE = new RegExp(String.raw`(["'])(${QUOTED_SECRET_KEY})\1(\s*:\s*)(["'])(?:(?!\4)[^\\]|\\.)*\4`, 'gi');
const KEY_COLON_VALUE = new RegExp(String.raw`\b(${SECRET_KEY})\s*:\s*${NOT_REDACTED_YET}(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|${NOT_CLOSING_PUNCTUATION}[^;,\s]+)`, 'gi');
const COOKIE_HEADER = /\b((?:Set-)?Cookie)\s*:\s*(?!\[removed\])[^\r\n]+/gi;

/**
 * Redacts URL userinfo up to the last `@` before authority ends so `@` inside
 * passwords cannot leak.
 */
function redactUrlUserinfo(text: string): string {
  return text.replace(/:\/\/[^/?#\s]+/g, (segment) => {
    const at = segment.lastIndexOf('@');
    return at > 3 ? `://[removed]${segment.slice(at)}` : segment;
  });
}

/**
 * Credentials that identify themselves (JWTs, bearer tokens, vendor-prefixed keys) without a key
 * name. The trace refusal uses this alone, since a `key=value` match would drop lineage evidence.
 */
export function redactCredentialLiterals(text: string): string {
  return PREFIXED_CREDENTIALS.reduce(
    (redacted, pattern) => redacted.replace(pattern, '[token removed]'),
    text
      .replace(/(?<![\w-])(?=[\w-]*eyJ[\w-]{8})[\w-]+\.[\w-]{8,}\.[\w-]*/g, '[token removed]')
      .replace(/\bBearer\s+[\w.~+/=-]{8,}/gi, 'Bearer [token removed]'),
  );
}

/**
 * Removes credential-shaped text from a driver message: connection-string values (quoted, braced or
 * unterminated), JSON-like credential fields, `key=value` or `key: value` secrets, a SAS `sig`
 * value, URL userinfo, `Authorization: Basic`, and the {@link redactCredentialLiterals} shapes.
 *
 * A bare `key: value` value cannot be told from prose, so a word after `token:` is removed even
 * when ordinary (`token: expired`); only a value made solely of closing brackets or `.!?` is kept
 * (`Unexpected token: }`). An unterminated quoted or braced value likewise takes the rest of its
 * line up to the next `;`, error text included.
 */
export function redactSecrets(text: string): string {
  return redactFilePathSecrets(text).replace(PREFIXED_KEY_LOOSE, (_match, sqlName: string | undefined) => sqlName ?? '[token removed]');
}

/** Path components can be ordinary identifiers like api_customers. Strong literals and explicitly
 * labelled secrets still need redaction before an external path is stored in the model. */
export function redactFilePathSecrets(text: string): string {
  return redactCredentialLiterals(redactUrlUserinfo(text))
    .replace(/(\bAuthorization["']?\s*:\s*["']?Basic\s+)[\w+/=-]{8,}/gi, '$1[token removed]')
    .replace(COOKIE_HEADER, '$1: [removed]')
    .replace(KEY_EQUALS_VALUE, '$1=[removed]')
    .replace(/(\bsig=)[^&#;\s]+/gi, '$1[removed]')
    .replace(QUOTED_KEY_VALUE, '$1$2$1$3$4[removed]$4')
    .replace(KEY_COLON_VALUE, '$1: [removed]');
}
