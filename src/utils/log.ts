/**
 * Structured logging for the extension host: the helpers enforce a consistent `[Category] message`
 * format so entries stay traceable across the extension, bridge and engine.
 */
import type { LogCategory } from '../engine/shared/bridgeContract';
import { redactSecrets } from './redact';

/** The channel calls the extension makes; `vscode.LogOutputChannel` satisfies it. */
export interface LogChannel {
  info(message: string): void;
  debug(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  show(preserveFocus?: boolean): void;
}

/** Name of the extension's output channel, as users see it in the Output view. */
export const OUTPUT_CHANNEL_NAME = 'Data Lineage Viz';

/**
 * Where user-visible error text sends the reader for details; follows a dash or open parenthesis.
 */
export const OUTPUT_POINTER = `see the "${OUTPUT_CHANNEL_NAME}" Output channel for details`;

/**
 * The one redaction point for output-channel text: every {@link Logger} line, at every level and
 * for every caller, passes through here, so no call site has to remove a credential itself.
 */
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

  /** Creates a Logger; `cat` is the category prefix (e.g. `'Config'`, `'Bridge'`) of every line. */
  static create(ch: LogChannel, cat: LogCategory): Logger {
    return new Logger(ch, cat);
  }

  /**
   * The same logger with ` turn=<turnId> requestId=<requestId>` ending every line: the log's join
   * key to the NDJSON trace records, which carry the same `requestId`. Both ids are generated,
   * never user content.
   */
  forTurn(turnId: string, requestId: string): Logger {
    return new Logger(this.ch, this.cat, ` turn=${turnId} requestId=${requestId}`, this.scope);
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
   * Logs the failed operation at error level (operation, error class, code) and the message and
   * stack on a companion debug line.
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
 * Truncation cap for tool-rejection diagnostics (reason and remediation hint), deliberately above
 * the content/JSON caps. Both are already bounded at construction, and for a turn that *ends* on a
 * rejection this log line is the only complete record of which rule fired: the correction envelope
 * is replayed into the next provider request, and a terminal rejection has none. Truncating below
 * the value's own bound makes such a turn undiagnosable, so this is a safety stop on pathological
 * input, not a formatting budget.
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
        return trunc(sanitizeForLog(candidate), Math.max(32, Math.floor(max / 2)));
      }
      if (candidate && typeof candidate === 'object') {
        if (seen.has(candidate)) return '[Circular]';
        seen.add(candidate);
      }
      return candidate;
    });
    if (serialized !== undefined) return trunc(sanitizeForLog(serialized), max);
  } catch {
    // Serialization threw: fall back to String(value) below.
  }

  try {
    return trunc(sanitizeForLog(String(value)), max);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * Truncates a string or array for log previews, appending the overflow count; `max` is the length
 * (string) or item count (array).
 */
export function trunc(val: string | any[], max: number): string {
  if (Array.isArray(val)) {
    if (val.length <= max) return val.join(', ');
    return `${val.slice(0, max).join(', ')} \u2026 [+${val.length - max} more]`;
  }
  return val.length <= max ? val : `${val.slice(0, max)}\u2026 [+${val.length - max} chars]`;
}

/**
 * Normalizes a string to one line for the Output Channel: whitespace, newlines and control
 * characters collapse to single spaces. A backslash sequence like the `\new` in `C:\new\temp` is
 * text and stays as written.
 */
export function sanitizeForLog(s: string): string {
  return s
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** An error class name or code kept on the error line only when a short identifier, never prose. */
function identifierOrUndefined(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && /^[A-Za-z0-9_$.-]{1,64}$/.test(text) ? text : undefined;
}

/**
 * Logs a critical failure or unhandled exception. The **error** line names the operation, the error
 * class and the code only (`FAILED: op — Class code=X`), so an internal error never shows its
 * text or location there; the message, the stack and the `diagnostic` issue paths go to one debug
 * line. A plain `{ code, number? }` object is a caller-composed detail: only `code=X number=N`
 * is logged. Any string is prose and goes to debug.
 */
function logError(ch: LogChannel, cat: LogCategory, op: string, err: unknown, tag = ''): void {
  const operation = normalizeLogMessage(op);
  const code = identifierOrUndefined((err as { code?: unknown } | null | undefined)?.code);
  const detail = code !== undefined && typeof err === 'object' && !(err instanceof Error);
  const number = (err as { number?: unknown } | null | undefined)?.number;
  const tail = [err instanceof Error ? identifierOrUndefined(err.name) ?? 'Error' : err === undefined || detail ? '' : 'NonError', code ? `code=${code}` : '', typeof number === 'number' ? `number=${number}` : '']
    .filter(Boolean).join(' ');
  ch.error(`[${cat}] FAILED: ${operation}${tail ? ` — ${tail}` : ''}${tag}`);
  if (detail || err === undefined) return;

  const diagnostic = (err as { diagnostic?: unknown } | null)?.diagnostic;
  const parts = [
    err instanceof Error ? err.message : String(err),
    typeof diagnostic === 'string' && diagnostic ? `diagnostic=${diagnostic}` : '',
    err instanceof Error && err.stack ? `Stack: ${err.stack}` : '',
  ].filter(Boolean);
  ch.debug(`[${cat}] FAILED detail: ${operation} — ${normalizeLogMessage(parts.join(' | '))}${tag}`);
}
