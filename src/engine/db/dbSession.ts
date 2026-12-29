/**
 * Database session contract of the built-in connection.
 */

import type { Logger } from '../../utils/log';
import { errorMessage } from '../../utils/errorMessage';
import type { SimpleExecuteResult, IServerInfo } from '../../types/database';
import type { StoredConnectionInfo } from '../shared/bridgeContract';

/** Per-request limits a caller may impose on {@link DbSession.executeSimpleQuery}. */
export interface DbQueryOptions {
  /** Budget in milliseconds; a provider that owns the wire cancels the request when it is spent. */
  timeoutMs?: number;
  /** Error message used when the budget is spent. */
  timeoutMessage?: string;
  /** Cancels the request on the wire, or before it starts, and rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * One open database connection; consumers read cells by column name, so it must return
 * `displayValue` strings.
 */
export interface DbSession {
  /** Persistable, credential-free description of the connection. */
  readonly connectionInfo: StoredConnectionInfo;
  /**
   * The host's words on raising the query limit, appended to a timeout message, e.g. which setting
   * to change; absent when the host has none.
   */
  readonly timeoutAdvice?: string;
  /** Runs one SQL batch and resolves with its first result set. */
  executeSimpleQuery(sql: string, options?: DbQueryOptions): Promise<SimpleExecuteResult>;
  getServerInfo(options?: DbQueryOptions): Promise<IServerInfo>;
  /** Releases what this extension opened; safe to call more than once. */
  dispose(): Promise<void>;
}

/** Query capability for DMV execution and schema preview. */
export type DbQuerySession = Pick<DbSession, 'executeSimpleQuery' | 'timeoutAdvice'>;

/** Query and catalog identity capability for live model import. */
export type DbImportSession = DbQuerySession & {
  readonly connectionInfo: Pick<StoredConnectionInfo, 'server' | 'database'>;
};

/** Query and server metadata capability for statistics. */
export type DbProfilingSession = DbQuerySession & Pick<DbSession, 'getServerInfo'>;

/**
 * Flattens an error and any nested `AggregateError` causes (e.g. `tedious` multi-error failures),
 * preserving the wrapper itself first and skipping cyclic references.
 */
export function flattenErrors(err: unknown): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<unknown>();
  const visit = (item: unknown): void => {
    if (seen.has(item)) return;
    seen.add(item);
    out.push(item);
    if (item instanceof AggregateError) {
      for (const inner of item.errors) visit(inner);
    }
  };
  visit(err);
  return out;
}

/** Reads a SQL driver error number without parsing server text. */
export function sqlErrorNumber(err: unknown): number | undefined {
  for (const cause of flattenErrors(err)) {
    const holder = cause as { number?: unknown; info?: { number?: unknown } } | undefined;
    const value = holder?.number ?? holder?.info?.number;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  }
  return undefined;
}

/** The original text of an error; one that bundles several and has no text gives all of theirs. */
export function connectionErrorMessage(err: unknown): string {
  const own = err instanceof Error ? err.message : String(err);
  if (own || !(err instanceof AggregateError)) return own;
  return flattenErrors(err)
    .filter((cause) => cause !== err)
    .map((cause) => (cause instanceof Error ? cause.message : String(cause)))
    .filter(Boolean)
    .join('; ');
}

/** Identifies the connection an error belongs to; carries no credential. */
export interface ConnectionErrorTarget {
  /** Display name shown in front of the driver message. */
  name: string;
  server: string;
  /** TCP port, when not the default. */
  port?: number;
  database?: string;
  user?: string;
  /** `sqlLogin` or `entraId` for built-in connections. */
  authenticationType?: string;
  connectionId?: string;
  tenantId?: string;
}

/**
 * A failed connect that keeps the driver error untouched: `message` is the driver's text;
 * presentation (sender, name, actions) comes from `describeConnectionError`, never a rewrite.
 */
export class DbConnectionError extends Error {
  constructor(readonly target: ConnectionErrorTarget, readonly original: unknown) {
    super(connectionErrorMessage(original));
    this.name = 'DbConnectionError';
  }
}

/** The Microsoft sign-in that a built-in Entra connection needs did not complete. */
export class MicrosoftSignInError extends Error {
  constructor(reason: string) {
    super(`Microsoft sign-in did not complete: ${reason}`);
    this.name = 'MicrosoftSignInError';
  }
}

/** Reports a disconnect failure without discarding the operation's original outcome. */
export async function disposeSession(session: DbSession | undefined, logger: Logger): Promise<void> {
  try {
    await session?.dispose();
  } catch (error) {
    logger.warn('Disconnect failed');
    logger.debug(`Disconnect failed — ${errorMessage(error)}`);
  }
}
