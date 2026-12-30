/**
 * Pure string helpers for the AI core and provider adapters. Provider errors are redacted
 * through `utils/redact.ts` before logging or emitting.
 */

import { isRecord } from '../../utils/isRecord';
import { redactSecrets } from '../../utils/redact';
import { safeIdentifier } from './logIdentifier';

/** Caps provider error text so a response body is never dumped into a sink. */
const PROVIDER_ERROR_MAX = 300;
const PROVIDER_ERROR_CAUSE_DEPTH = 3;

/** Sanitized allowlisted fields retained from one provider exception or nested cause. */
export interface ProviderErrorCauseDiagnostic {
  /** Sanitized exception name, reduced to diagnostic-safe characters. */
  readonly name: string;
  /** Redacted, length-capped error message. */
  readonly message: string;
  /** Connection-level or provider code when one survives sanitization (e.g. `ECONNRESET`). */
  readonly code?: string;
  /** Nested sanitized cause, at most three levels deep. */
  readonly cause?: ProviderErrorCauseDiagnostic;
}

/** Sanitized provider exception evidence bound to the model-call phase that failed. */
export interface ProviderErrorDiagnostic extends ProviderErrorCauseDiagnostic {
  /** Model-call phase in which the exception surfaced. */
  readonly phase: string;
}

/**
 * Escapes a dynamic prompt slot so it cannot open or close a prompt delimiter. Every external
 * value reaching a system prompt passes through here. Every delimiter starts with `<`, so `>` is
 * served as written.
 */
export function escapePromptText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');
}

/** Escapes untrusted catalog text for inline Markdown so it renders literally. */
export function escapeMarkdownText(value: string): string {
  return escapePromptText(value).replace(/>/g, '&gt;').replace(/[\\`*_#[\]$]/g, '\\$&');
}

/**
 * Encodes block and inline syntax so a whole provider error renders as literal text in its own
 * Markdown document.
 */
export function providerErrorMarkdown(message: string): string {
  return message.replace(
    /^[ \t]+|^\d{1,9}\.|\bwww\.|[\r\n\t&<>\\`*_#[\]$~:|+=@()-]/gim,
    part => part.replace(/[^a-z0-9]/gi, ch => `&#${ch.charCodeAt(0)};`),
  );
}

/**
 * Wraps a value as an inline code span. The fence is one backtick longer than the longest run
 * inside, so an inner backtick cannot close it. `escapePipe` keeps it inside one table cell.
 */
export function codeSpan(value: string, { escapePipe = false }: { escapePipe?: boolean } = {}): string {
  const longestRun = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = longestRun > 0 ? ' ' : '';
  // A table splits at a pipe after an even number of backslashes: end each run odd.
  const cell = () => value.replace(/\\*\|/g, run => '\\'.repeat(run.length % 2 ? 1 : 2) + run);
  return `${fence}${pad}${escapePipe ? cell() : value}${pad}${fence}`;
}

/** Truncates `text` to `max` characters (default 60, inclusive) with a trailing `…`. */
function trunc(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Shortens a status preview at a clause or word boundary; `max` includes the trailing `...`. An
 * unbroken token that cannot fit is dropped, not split. Stored findings are untouched.
 */
export function truncAtWordBoundary(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 3) return '.'.repeat(Math.max(0, max));
  let cut = text.slice(0, max - 3);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const clause = cut.match(/^.*[.!?;,:](?=\s|$)/s)?.[0];
  const word = cut.match(/^.*\s/s)?.[0];
  const folded = (clause ?? word ?? '').replace(/[.!?;,:\s]+$/, '')
    .replace(/(?:^|\s)(?:and|but|or)$/i, '').trimEnd();
  return `${folded}...`;
}

/**
 * Serializes JSON with `<` unicode-escaped so content cannot open or close an XML-style delimiter
 * in a model message; both start with `<`, so `>` is served as written. Every `<` is escaped:
 * `a<b` and a tag look alike. Every delimited JSON block uses this; a second site is drift.
 */
export function escapeDelimitedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** Replaces exact matches of an active secret (raw and URL-encoded) before pattern redaction. */
export function maskSecretLiteral(text: string, secret?: string): string {
  const trimmed = secret?.trim();
  if (!trimmed) return text;
  const encoded = encodeURIComponent(trimmed);
  const masked = text.replaceAll(trimmed, '[token removed]');
  return encoded !== trimmed ? masked.replaceAll(encoded, '[token removed]') : masked;
}

/**
 * Redacts likely secrets from a provider error before a log, webview or telemetry sink. A
 * `401`/`403` body can echo the key, so {@link maskSecretLiteral} and {@link redactSecrets} run
 * first and over-redaction is acceptable.
 */
export function sanitizeProviderError(message: string, secret?: string): string {
  const redacted = redactSecrets(maskSecretLiteral(message, secret))
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '‹redacted›')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '‹redacted-url›')
    .replace(/\b(endpoint|uri|url|base[_-]?url)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=‹redacted›')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return trunc(redacted, PROVIDER_ERROR_MAX);
}

/** Retains only bounded, sanitized provider-error fields, at most three nested causes deep. */
export function sanitizeProviderErrorDiagnostic(
  error: unknown,
  phase: string,
  secret?: string,
): ProviderErrorDiagnostic {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): ProviderErrorCauseDiagnostic => {
    seen.add(value);
    const record = isRecord(value) ? value : undefined;
    const rawName = value instanceof Error ? value.name : typeof record?.name === 'string' ? record.name : 'Error';
    const rawMessage = value instanceof Error ? value.message : typeof record?.message === 'string' ? record.message : String(value);
    const stringCode = typeof record?.code === 'string' && record.code.trim() !== '' ? record.code : undefined;
    const rawCode = stringCode
      ?? messageTransportCode(rawMessage)
      ?? (typeof record?.code === 'number' ? record.code : undefined);
    const diagnostic: { name: string; message: string; code?: string; cause?: ProviderErrorCauseDiagnostic } = {
      name: safeDiagnosticToken(rawName, 'Error'),
      message: sanitizeProviderError(rawMessage, secret),
    };
    if (typeof rawCode === 'string' || typeof rawCode === 'number') {
      diagnostic.code = safeDiagnosticToken(maskSecretLiteral(String(rawCode), secret), 'unknown');
    }
    if (record && record.cause !== undefined && depth < PROVIDER_ERROR_CAUSE_DEPTH && !seen.has(record.cause)) {
      diagnostic.cause = visit(record.cause, depth + 1);
    }
    return diagnostic;
  };
  return { phase: safeDiagnosticToken(phase, 'unknown'), ...visit(error, 0) };
}

/** Formats a sanitized provider diagnostic for a single-line debug callback. */
export function formatProviderErrorDiagnostic(diagnostic: ProviderErrorDiagnostic): string {
  return `phase=${diagnostic.phase} detail=${JSON.stringify(diagnostic)}`;
}

/** Node/undici connection codes: a transport interruption, not a provider verdict. */
const TRANSPORT_ERROR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Electron reports `net::ERR_*` with no `code` property, so the token is read from the message.
 * Listed explicitly, not by prefix, so a provider refusal is never retried.
 */
const CHROMIUM_TRANSPORT_ERRORS = new Set([
  'net::ERR_CONNECTION_TIMED_OUT', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED',
  'net::ERR_CONNECTION_ABORTED', 'net::ERR_CONNECTION_FAILED', 'net::ERR_CONNECTION_REFUSED',
  'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_INTERNET_DISCONNECTED', 'net::ERR_NETWORK_CHANGED',
  'net::ERR_TIMED_OUT', 'net::ERR_EMPTY_RESPONSE', 'net::ERR_HTTP2_PROTOCOL_ERROR',
  'net::ERR_QUIC_PROTOCOL_ERROR', 'net::ERR_SOCKET_NOT_CONNECTED', 'net::ERR_ADDRESS_UNREACHABLE',
]);

const TRANSPORT_CODE_RE = new RegExp(`\\b(?:${[...TRANSPORT_ERROR_CODES].join('|')})\\b`);

const SERIALIZED_TRANSPORT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/HTTP\/2:\s*"headers timeout after \d+"|\bHeadersTimeoutError\b/, 'UND_ERR_HEADERS_TIMEOUT'],
  [/HTTP\/2:\s*"(?:body|stream) timeout after \d+"|\bBodyTimeoutError\b/, 'UND_ERR_BODY_TIMEOUT'],
  [/\bConnectTimeoutError\b/, 'UND_ERR_CONNECT_TIMEOUT'],
  [/\bError Code:\s*(?:fetch failed|terminated)\b/, 'UND_ERR_SOCKET'],
];

/**
 * Extracts an allowlisted transport code from a serialized error message when a host or IPC
 * boundary dropped the underlying `.code` property. Checked explicitly in specificity order so a
 * provider refusal is never misclassified.
 */
function messageTransportCode(message: string): string | undefined {
  for (const match of message.matchAll(/\bnet::ERR_[A-Z0-9_]+/g)) {
    if (CHROMIUM_TRANSPORT_ERRORS.has(match[0])) return match[0];
  }
  const explicitCode = TRANSPORT_CODE_RE.exec(message)?.[0];
  if (explicitCode) return explicitCode;
  for (const [pattern, code] of SERIALIZED_TRANSPORT_PATTERNS) {
    if (pattern.test(message)) return code;
  }
  return undefined;
}

/** True when any sanitized cause carries a known connection-level code (a network interruption). */
export function isTransportProviderError(diagnostic: ProviderErrorCauseDiagnostic): boolean {
  for (let cursor: ProviderErrorCauseDiagnostic | undefined = diagnostic; cursor; cursor = cursor.cause) {
    if (cursor.code && (TRANSPORT_ERROR_CODES.has(cursor.code) || CHROMIUM_TRANSPORT_ERRORS.has(cursor.code))) return true;
  }
  return false;
}

/** Ordered codes carried by a diagnostic and its causes. */
function providerErrorCodeChain(diagnostic: ProviderErrorCauseDiagnostic): string[] {
  const codes: string[] = [];
  for (let cursor: ProviderErrorCauseDiagnostic | undefined = diagnostic; cursor; cursor = cursor.cause) {
    if (cursor.code) codes.push(cursor.code);
  }
  return codes;
}

/** Source of the error that ended a chat turn; sets its chat label and log `source=`. */
type StopSource = 'provider' | 'network' | 'model_replies' | 'internal';

/** One turn-ending failure in content-free fields; rendered by {@link describeTurnStop}. */
export interface TurnStop {
  readonly source: StopSource;
  /** Content-free code: model-port, transport or rejection code, or the app's stop reason. */
  readonly code: string;
  /** Model-call or attempt phase in which the turn stopped, when known. */
  readonly phase?: string;
  /** Tool whose rejected call ended the turn, when a rejection did. */
  readonly tool?: string;
  /** Dotted field paths that rejection blamed. */
  readonly issuePaths?: readonly string[];
  /**
   * Data Lineage's own reason (stop reason, last rejection, catalog name); plain text, escaped when
   * rendered.
   */
  readonly detail?: string;
  /** Sanitized error chain; its message is quoted verbatim for an external source. */
  readonly diagnostic?: ProviderErrorDiagnostic;
}

/** Codes carried by an error's causes: the provider's or transport's own, not the port's. */
export function causeCodes(diagnostic: ProviderErrorDiagnostic): string[] {
  return diagnostic.cause ? providerErrorCodeChain(diagnostic.cause) : [];
}

/** Per source: the verb after `Request` and the source label. */
const STOP_LINE: Readonly<Record<StopSource, { readonly verb: 'failed' | 'stopped'; readonly label: string }>> = {
  provider: { verb: 'failed', label: 'model provider error' },
  network: { verb: 'failed', label: 'network error' },
  internal: { verb: 'failed', label: 'Data Lineage internal error' },
  model_replies: { verb: 'stopped', label: 'model replies rejected' },
};

/** Chat block of one committed hop. UI progress, not a model reply; `summary` is pre-escaped. */
export function hopProgressBlock(current: number, total: number, label: string, summary: string): string {
  return `\n\n**Hop ${current}/${total} — ${label}**\n\n_${summary}_\n\n`;
}

/** Only provider and network stops carry the provider's own message. */
function externalDiagnostic(stop: TurnStop): ProviderErrorDiagnostic | undefined {
  return stop.source === 'provider' || stop.source === 'network' ? stop.diagnostic : undefined;
}

/** The external message as the chat line quotes it: Markdown-escaped, in double quotes. */
function quotedExternalMessage(stop: TurnStop): string | undefined {
  const external = externalDiagnostic(stop);
  return external && `"${escapeMarkdownText(external.message)}"`;
}

/** Fields of a turn stop for its log line. The sanitized diagnostic stays out (debug only). */
export function turnStopLogFields(stop: TurnStop): string {
  const external = externalDiagnostic(stop);
  const causes = stop.diagnostic ? causeCodes(stop.diagnostic) : [];
  const name = stop.diagnostic?.name;
  const cls = stop.source === 'internal' && name !== undefined && name !== stop.code ? ` class=${name}` : '';
  const paths = (stop.issuePaths ?? []).slice(0, 16).map((path) => safeDiagnosticToken(path, 'path'));
  return `source=${stop.source}${cls} code=${stop.code}`
    + `${causes.length ? ` cause=${causes.join(',')}` : ''}${external ? ` message="${external.message}"` : ''}`
    + `${stop.phase ? ` phase=${safeDiagnosticToken(stop.phase, 'unknown')}` : ''}`
    + `${stop.tool ? ` tool=${safeDiagnosticToken(stop.tool, 'unknown')}` : ''}${paths.length ? ` field=${paths.join(',')}` : ''}`;
}

/**
 * Builds the one Markdown chat line of a turn-ending error. Presentation only: the error itself
 * is left untouched.
 *
 * @param modelName - Display name of the request's model, naming a provider error's sender.
 */
export function describeTurnStop(stop: TurnStop, modelName: string, diagnosticsLocation?: string): string {
  const { verb, label } = STOP_LINE[stop.source];
  const quoted = quotedExternalMessage(stop);
  const codes = quoted && stop.diagnostic ? causeCodes(stop.diagnostic) : [stop.code];
  // Codes are diagnostic-safe tokens; the model name, quote and detail (catalog names) are escaped.
  const sender = stop.source === 'provider' ? [escapeMarkdownText(modelName), ...codes] : stop.source === 'model_replies' ? [] : codes;
  const text = quoted ?? (stop.detail && escapeMarkdownText(stop.detail));
  const body = `**Request ${verb}:** ${label}${sender.length ? ` (${sender.join(', ')})` : ''}`
    + (text ? `${sender.length ? ': ' : ' '}${text}` : '');
  const sentence = /[.!?]"?$/.test(body) ? body : `${body}.`;
  return diagnosticsLocation ? `${sentence} Details: ${escapeMarkdownText(diagnosticsLocation)}.` : sentence;
}

/**
 * Builds the plain-text notification toast for a turn-ending error: the error category, sender or
 * code, and original message (for external sources) up front, followed by the diagnostics pointer
 * for full logs. Internal stops never leak raw exception text.
 */
export function describeTurnStopToast(stop: TurnStop, modelName: string, diagnosticsPointer?: string): string {
  const { label } = STOP_LINE[stop.source];
  const external = externalDiagnostic(stop);
  const cause = external && stop.diagnostic ? causeCodes(stop.diagnostic) : [];
  const codes = cause.length ? cause : [stop.code];
  const sender = stop.source === 'provider'
    ? [modelName, ...codes].filter(Boolean)
    : stop.source === 'model_replies'
      ? (stop.detail ? [] : codes)
      : codes;
  const text = (external?.message ?? stop.detail)?.replace(/\.$/, '');
  const prefix = stop.source === 'internal' ? label : `Data Lineage: ${label}`;
  const head = `${prefix}${sender.length ? ` (${sender.join(', ')})` : ''}`;
  const body = text ? `${head}: ${text}` : head;
  return diagnosticsPointer ? `${body} — ${diagnosticsPointer}.` : /[.!?]$/.test(body) ? body : `${body}.`;
}

function safeDiagnosticToken(value: string, fallback: string): string {
  return safeIdentifier(sanitizeProviderError(value), { replacement: '', maxLength: 100, fallback });
}

/**
 * Quotes ids for a rejection message. Quoting shows invisible characters; otherwise an offending
 * id looks valid, the model re-sends it and a repair round is wasted.
 */
export function quoteIds(ids: readonly string[]): string {
  return ids.map(id => JSON.stringify(id)).join(', ');
}

/** Regular `+s` pluralizer; the single home for the rule so counts read alike everywhere. */
export function pluralize(n: number, noun: string): string {
  return n === 1 ? noun : `${noun}s`;
}
