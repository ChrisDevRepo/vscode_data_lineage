/**
 * Structured logging in a consistent `[Category] message` format across the host and core.
 */
import type { LogCategory } from '../engine/shared/bridgeContract';
import { redactSecrets } from './redact';

/** Write-only sink for structured log messages. */
export interface LogChannel {
  info(message: string): void;
  debug(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The single redaction point: every Logger line passes here, so call sites never redact. */
function normalizeLogMessage(msg: string): string {
  return sanitizeForLog(redactSecrets(msg));
}

/**
 * Logger scoped to a channel and category, so services and classes need not repeat the parameters.
 * A logger made by {@link Logger.forTurn} ends every line with the turn's ids; one made by
 * {@link Logger.scoped} starts every info, debug and warn message with its `[Name] `.
 */
export class Logger {
  constructor(
    private readonly ch: LogChannel,
    private readonly cat: LogCategory,
    private readonly tag = '',
    private readonly scope = '',
  ) {}

  /** `cat` is the `[Category]` prefix of every line. */
  static create(ch: LogChannel, cat: LogCategory): Logger {
    return new Logger(ch, cat);
  }

  /**
   * The same logger with ` turn=<turnId> requestId=<requestId>` ending every line: the log's join
   * key to the NDJSON trace records, which carry the same `requestId`. Both ids are generated,
   * never user content.
   */
  forTurn(turnId: string, requestId: string): Logger {
    return new Logger(this.ch, this.cat, ` turn=${sanitizeForLog(turnId)} requestId=${sanitizeForLog(requestId)}`, this.scope);
  }

  private line(msg: string): string {
    return `[${this.cat}] ${normalizeLogMessage(this.scope + msg)}${this.tag}`;
  }

  /** The same logger with `[name] ` before each info, debug and warn message (not the error op). */
  scoped(name: string): Logger {
    return new Logger(this.ch, this.cat, this.tag, `${this.scope}[${name}] `);
  }

  /**
   * Logs a user-meaningful milestone: a major state transition, successful operation or startup
   * event. Keep frequency low (≤ ~20 per session) to keep the signal high.
   *
   * @param msg - Format: `Operation — key result (timing)`
   */
  info(msg: string): void { this.ch.info(this.line(msg)); }
  /**
   * Logs a developer-centric event or state transition, visible only at the 'Debug' log level:
   * internal logic flow, tool calls, payload inspection.
   *
   * @param msg - Format: `Detail — context, parameters, timing`
   */
  debug(msg: string): void { this.ch.debug(this.line(msg)); }
  /**
   * Logs a degraded state or non-critical failure: the feature continues with limits, or after a
   * successful fallback.
   *
   * @param msg - Format: `What happened — what system did → recovery hint`
   */
  warn(msg: string): void { this.ch.warn(this.line(msg)); }
  /**
   * Logs the failed operation at error level (operation, error class, code, message) and the stack
   * on a companion debug line.
   *
   * @param op - Operation label of the error line.
   */
  error(op: string, err: unknown): void { logError(this.ch, this.cat, op, err, this.tag); }
}

/** Truncation cap for content text (prompts, questions, reasoning, SQL previews). */
export const LOG_TRUNC_CONTENT = 200;

/** Truncation cap for JSON payloads (tool I/O, webview messages). */
export const LOG_TRUNC_JSON = 300;

/** Items shown when a log line previews a list. */
export const LOG_TRUNC_LIST = 10;

/**
 * Rejection diagnostics cap, above the content/JSON caps on purpose: a turn that ends on a
 * rejection has no replayed correction envelope, so this line is its only record of the rule.
 * A safety stop for pathological input, not a formatting budget.
 */
export const LOG_TRUNC_REJECTION = 1_000;

/**
 * Serializes any value into a bounded single-line diagnostic preview. Circular references and
 * bigint are shown explicitly; an object whose property access or serialization throws degrades to
 * a stable marker, so formatting never suppresses the operation it accompanies.
 */
export function safeStringifyForLog(value: unknown, max = LOG_TRUNC_JSON): string {
  try {
    const seen = new WeakSet();
    const serialized = JSON.stringify(value, (_key, candidate: unknown) => {
      if (typeof candidate === 'bigint') return `${candidate.toString()}n`;
      if (typeof candidate === 'string') {
        return trunc(normalizeLogMessage(candidate), Math.max(32, Math.floor(max / 2)));
      }
      if (candidate && typeof candidate === 'object') {
        if (seen.has(candidate)) return '[Circular]';
        seen.add(candidate);
      }
      return candidate;
    });
    if (serialized !== undefined) return trunc(normalizeLogMessage(serialized), max);
  } catch {
    // Serialization threw: fall back to String(value) below.
  }

  try {
    return trunc(normalizeLogMessage(String(value)), max);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * Truncates a string or array for log previews, appending the overflow count; `max` is the length
 * (string) or item count (array).
 */
export function trunc(val: string | unknown[], max: number): string {
  if (Array.isArray(val)) {
    if (val.length <= max) return val.join(', ');
    return `${val.slice(0, max).join(', ')} \u2026 [+${val.length - max} more]`;
  }
  return val.length <= max ? val : `${val.slice(0, max)}\u2026 [+${val.length - max} chars]`;
}

/**
 * One line for the Output Channel: whitespace, control and bidirectional characters become spaces.
 * Backslashes are left alone, so `C:\new\temp` stays as written.
 */
export function sanitizeForLog(s: string): string {
  return s
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** An error class name or code kept on the error line only when a short identifier, never prose. */
function identifierOrUndefined(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && /^[A-Za-z0-9_$.-]{1,64}$/.test(text) ? text : undefined;
}

/**
 * The **error** line carries operation, error class, code and the whole message with secrets
 * removed (`FAILED: op — Class code=X: message`). Stack and `diagnostic` go to a debug line. A
 * plain `{ code, number?, message? }` object states `code=X number=N` and its message.
 */
function logError(ch: LogChannel, cat: LogCategory, op: string, err: unknown, tag = ''): void {
  const operation = normalizeLogMessage(op);
  const code = identifierOrUndefined((err as { code?: unknown } | null | undefined)?.code);
  const detail = code !== undefined && typeof err === 'object' && !(err instanceof Error);
  const number = (err as { number?: unknown } | null | undefined)?.number;
  const tail = [err instanceof Error ? identifierOrUndefined(err.name) ?? 'Error' : err === undefined || detail ? '' : 'NonError', code ? `code=${code}` : '', typeof number === 'number' ? `number=${number}` : '']
    .filter(Boolean).join(' ');
  const message = (err as { message?: unknown } | null | undefined)?.message ?? (detail ? undefined : err);
  const text = message === undefined ? '' : normalizeLogMessage(String(message));
  ch.error(`[${cat}] FAILED: ${operation}${tail ? ` — ${tail}` : ''}${text ? `: ${text}` : ''}${tag}`);
  if (detail || err === undefined) return;

  const diagnostic = (err as { diagnostic?: unknown } | null)?.diagnostic;
  const parts = [
    err instanceof Error ? err.message : String(err),
    typeof diagnostic === 'string' && diagnostic ? `diagnostic=${diagnostic}` : '',
    err instanceof Error && err.stack ? `Stack: ${err.stack}` : '',
  ].filter(Boolean);
  ch.debug(`[${cat}] FAILED detail: ${operation} — ${normalizeLogMessage(parts.join(' | '))}${tag}`);
}
