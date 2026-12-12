import {
  LOG_TRUNC_JSON,
  Logger,
  safeStringifyForLog,
  sanitizeForLog,
  trunc,
} from './log';
import type { Notifier } from '../ports';
import { redactSecrets } from './redact';

type NotifyContext = Record<string, unknown>;

const MAX_NOTIFICATION_CONTEXT = LOG_TRUNC_JSON * 4;

/**
 * One-line, bounded rendering of a context value. Text is redacted before it is cut, so truncation
 * cannot split a credential past the redaction patterns: list items and error messages here, a
 * string value by {@link formatContext} before the call. `formatContext` redacts each rendered part
 * again, which covers serialized objects.
 */
function renderContextValue(value: unknown): string {
  try {
    if (Array.isArray(value)) {
      return trunc(value.map((item) => (
        item && typeof item === 'object'
          ? safeStringifyForLog(item)
          : sanitizeForLog(redactSecrets(String(item)))
      )).join(', '), LOG_TRUNC_JSON);
    }
    if (value instanceof Error) return trunc(sanitizeForLog(redactSecrets(value.message)), LOG_TRUNC_JSON);
    if (value && typeof value === 'object') return safeStringifyForLog(value);
    return trunc(sanitizeForLog(String(value)), LOG_TRUNC_JSON);
  } catch {
    return '[Unserializable]';
  }
}

/**
 * Renders the context as one `key=value; …` line, with credential-shaped text removed from every
 * part.
 */
function formatContext(context?: NotifyContext): string {
  if (!context) return '';
  try {
    const parts = Object.entries(context)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => {
        const rendered = renderContextValue(typeof value === 'string' ? redactSecrets(value) : value);
        return redactSecrets(`${sanitizeForLog(key)}=${rendered}`);
      });
    return parts.length > 0
      ? ` — ${trunc(parts.join('; '), MAX_NOTIFICATION_CONTEXT)}`
      : '';
  } catch {
    return ' — context=[Unserializable]';
  }
}

/**
 * Logs the toast text and call-site context at debug and returns the redacted toast text. Both can
 * carry a path, a name or a driver message, so neither reaches an info, warn or error line: the
 * caller logs the operation alone at the toast's level. The toast is redacted because a caller may
 * build it from a driver message.
 */
function noticeDetailAndToast(logger: Logger, operation: string, userMessage: string, context?: NotifyContext): string {
  logger.debug(`${operation} — notification="${userMessage}"${formatContext(context)}`);
  return redactSecrets(userMessage);
}

/** One notifier per viewer session. No message outlives its host adapter. */
const shownToasts = new WeakMap<Notifier, Set<string>>();

/** Reset one viewer's notices when a setting changes or the viewer signs out. */
export function clearOnceToasts(notifier: Notifier): void {
  shownToasts.delete(notifier);
}

/** True for the first occurrence of this operation and visible message on this notifier. */
export function isFirstToast(notifier: Notifier, operation: string, userMessage: string): boolean {
  let shown = shownToasts.get(notifier);
  if (!shown) {
    shown = new Set();
    shownToasts.set(notifier, shown);
  }
  const key = `${operation}\n${userMessage}`;
  if (shown.has(key)) return false;
  shown.add(key);
  return true;
}

/**
 * The notify helpers over one {@link Notifier}: each logs the detail, then shows the concise toast
 * through `notifier`. A `...Once` helper shows it once per session for the same key and text; the
 * key defaults to the operation.
 */
export function createNotices(notifier: Notifier) {
  function report(
    level: keyof Notifier,
    logger: Logger,
    operation: string,
    userMessage: string,
    context?: NotifyContext,
    error?: unknown,
    onceKey?: string,
  ): void {
    if (level === 'error') logger.error(operation, error);
    else if (level === 'info') logger.info(operation);
    else logger.warn(operation);
    const toast = noticeDetailAndToast(logger, operation, userMessage, context);
    if (onceKey === undefined || isFirstToast(notifier, onceKey, toast)) notifier[level](toast);
  }

  return {
    notifyError: (logger: Logger, operation: string, userMessage: string, error?: unknown, context?: NotifyContext): void =>
      report('error', logger, operation, userMessage, context, error),
    notifyInfo: (logger: Logger, operation: string, userMessage: string, context?: NotifyContext): void =>
      report('info', logger, operation, userMessage, context),
    notifyWarning: (logger: Logger, operation: string, userMessage: string, context?: NotifyContext): void =>
      report('warning', logger, operation, userMessage, context),
    notifyErrorOnce: (
      logger: Logger, operation: string, userMessage: string, error?: unknown, context?: NotifyContext, onceKey = operation,
    ): void => report('error', logger, operation, userMessage, context, error, onceKey),
    notifyWarningOnce: (logger: Logger, operation: string, userMessage: string, context?: NotifyContext): void =>
      report('warning', logger, operation, userMessage, context, undefined, operation),
  };
}
