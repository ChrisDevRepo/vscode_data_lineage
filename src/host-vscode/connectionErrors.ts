/**
 * Presents connection and query failures. Action selection uses the original driver error,
 * including when the caller requests a safe query summary.
 */

import * as vscode from 'vscode';
import type { Logger } from '../utils/log';
import type { StoredConnectionInfo } from '../engine/shared/bridgeContract';
import type { ConnectionFailure } from '../bridge/host';
import { describeConnection, type BuiltInConnection } from '../engine/db/connectionSettings';
import { DbConnectionError, sqlErrorNumber, type ConnectionErrorTarget, type DbSession } from '../engine/db/dbSession';
import { classifyConnectionError, errorCode, isDriverError } from '../engine/db/connectionErrorKind';
import { readBuiltInConnections, upsertBuiltInConnection } from './connectionStore';
import { pickAccount, signInForSql } from './entraSignIn';
import { redactSecrets } from '../utils/redact';
import { errorMessage } from '../utils/errorMessage';
import { quoteIdentifier } from '../utils/sql';

/** Identifier of an action a connection error can offer. */
export type ConnectionErrorActionId =
  | 'updatePassword' | 'editConnection' | 'signInAnotherAccount' | 'chooseDatabase' | 'retry'
  | 'trustServerCertificate' | 'signIn' | 'copyGrantStatement' | 'showLog';

/** A button offered next to a connection error. */
export interface ConnectionErrorAction {
  id: ConnectionErrorActionId;
  label: string;
  /** Performs the action once, on the user's click. */
  run(): Promise<void>;
}

/** What the caller can do on the user's behalf when an action asks for it. */
export interface ConnectionErrorHooks {
  /** Repeats the failed operation once; `patch` overrides stored connection fields for it. */
  retry?: (patch?: Partial<StoredConnectionInfo>) => Promise<void> | void;
  chooseDatabase?: () => Promise<string | undefined>;
  showLog?: () => void;
  /** The permission clause the failed operation needs; `VIEW DEFINITION` when absent. */
  grant?: string;
  /** A query label replaces server text for numbered errors while preserving action selection. */
  queryOperation?: string;
}

/** Button labels, one per action id. */
export const CONNECTION_ERROR_LABELS: Readonly<Record<ConnectionErrorActionId, string>> = {
  updatePassword: 'Update Password',
  editConnection: 'Edit Connection',
  signInAnotherAccount: 'Sign in with another account',
  chooseDatabase: 'Choose Database',
  retry: 'Retry',
  trustServerCertificate: 'Trust Server Certificate',
  signIn: 'Sign In',
  copyGrantStatement: 'Copy GRANT Statement',
  showLog: 'Show Log',
};

function grantStatement(grant: string, user: string | undefined): string {
  const principal = user ? quoteIdentifier(user) : '[user_or_group]';
  return `GRANT ${grant} TO ${principal};`;
}

/**
 * Describes a connection or query failure with a safe query summary when requested,
 * otherwise with the credential-redacted driver text. Actions depend
 * on the error class: those updating a connection are offered for a `builtIn` connection, and Retry
 * is offered only when the caller supplies a retry hook. Each action runs on the user's click and
 * any retry is a single attempt, never a loop.
 *
 * @param hooks - Caller-supplied capabilities the actions use.
 */
export function describeConnectionError(
  err: unknown,
  target: ConnectionErrorTarget,
  hooks: ConnectionErrorHooks = {},
): { message: string; actions: ConnectionErrorAction[] } {
  const kind = classifyConnectionError(err);
  const number = sqlErrorNumber(err);
  const hint = kind === 'permission' ? ' Permission denied.' : '';
  const detail = hooks.queryOperation && number !== undefined
    ? `${hooks.queryOperation} failed (SQL error ${number}).${hint}`
    : redactSecrets(errorMessage(err));
  const message = `${target.name}: ${detail}`;
  const builtIn = target.provider === 'builtIn';
  const connectionId = target.connectionId;

  const make = (id: ConnectionErrorActionId, run: () => Promise<void>): ConnectionErrorAction => ({
    id, label: CONNECTION_ERROR_LABELS[id], run,
  });
  const retry = async (patch?: Partial<StoredConnectionInfo>) => { await hooks.retry?.(patch); };

  const actions = {
    updatePassword: () => make('updatePassword', async () => {
      const stored = await vscode.commands.executeCommand<boolean | undefined>('dataLineageViz.updateDatabasePassword', connectionId);
      if (stored) await retry();
    }),
    editConnection: () => make('editConnection', async () => {
      const saved = await vscode.commands.executeCommand<string | undefined>('dataLineageViz.editDatabaseConnection', connectionId);
      if (saved) await retry();
    }),
    signInAnotherAccount: () => make('signInAnotherAccount', async () => {
      const account = await pickAccount();
      const saved = readBuiltInConnections().find((c) => c.id === connectionId);
      if (saved) await upsertBuiltInConnection({ ...saved, accountId: account.id, tenantId: undefined });
      await retry();
    }),
    signIn: () => make('signIn', async () => {
      await signInForSql(target.tenantId, { createIfNone: true });
      await retry();
    }),
    chooseDatabase: () => make('chooseDatabase', async () => {
      const database = await hooks.chooseDatabase?.();
      if (!database) return;
      const saved = readBuiltInConnections().find((c) => c.id === connectionId);
      if (saved) await upsertBuiltInConnection({ ...saved, database });
      await retry({ database });
    }),
    trustServerCertificate: () => make('trustServerCertificate', async () => {
      const saved = readBuiltInConnections().find((c) => c.id === connectionId);
      if (!saved) return;
      await upsertBuiltInConnection({ ...saved, trustServerCertificate: true });
      await retry({ trustServerCertificate: true });
    }),
    retry: () => make('retry', () => retry()),
    copyGrantStatement: () => make('copyGrantStatement', async () => {
      await vscode.env.clipboard.writeText(grantStatement(hooks.grant ?? 'VIEW DEFINITION', target.user));
      vscode.window.setStatusBarMessage('GRANT statement copied to the clipboard.', 5000);
    }),
    showLog: () => make('showLog', async () => {
      if (hooks.showLog) hooks.showLog();
      else await vscode.commands.executeCommand('workbench.action.output.toggleOutput');
    }),
  };

  const entra = target.authenticationType === 'entraId' || /token-identified principal/i.test(errorMessage(err));
  const wanted: ConnectionErrorAction[] = [];
  const add = (...items: Array<ConnectionErrorAction | undefined>) => wanted.push(...items.filter((a): a is ConnectionErrorAction => !!a));
  const managed = (factory: () => ConnectionErrorAction) => (builtIn ? factory() : undefined);
  const retrying = () => (hooks.retry ? actions.retry() : undefined);

  switch (kind) {
    case 'tokenRejected':
      add(managed(actions.signInAnotherAccount), managed(actions.editConnection));
      break;
    case 'loginFailed':
      if (entra) add(managed(actions.signInAnotherAccount), managed(actions.editConnection));
      else add(managed(actions.updatePassword), target.database && hooks.chooseDatabase ? managed(actions.chooseDatabase) : undefined, managed(actions.editConnection));
      break;
    case 'cannotOpenDatabase':
      add(hooks.chooseDatabase ? managed(actions.chooseDatabase) : undefined, managed(actions.editConnection));
      break;
    case 'unavailable':
      add(retrying());
      break;
    case 'network':
      add(managed(actions.editConnection), retrying());
      break;
    case 'certificate':
      add(managed(actions.trustServerCertificate), managed(actions.editConnection));
      break;
    case 'signInCancelled':
      add(managed(actions.signIn), managed(actions.signInAnotherAccount));
      break;
    case 'permission':
      add(actions.copyGrantStatement());
      break;
    default:
      add(actions.showLog(), managed(actions.editConnection));
  }
  return { message, actions: wanted };
}

/**
 * Logs a connection error once, shows it with its actions, and runs the action the user picks.
 * A labelled query with a SQL error number suppresses driver text in both the log and the toast.
 * The returned `message` is for callers that also show the text inline,
 * with a promise that settles once the toast is answered or dismissed.
 */
export function reportConnectionError(
  err: unknown,
  target: ConnectionErrorTarget,
  logger: Pick<Logger, 'error' | 'debug'>,
  hooks: ConnectionErrorHooks = {},
  present: (message: string, ...labels: string[]) => Thenable<string | undefined> = vscode.window.showErrorMessage,
): { message: string; actions: ConnectionErrorAction[]; answered: Promise<void> } {
  const { message, actions } = describeConnectionError(err, target, hooks);
  const number = sqlErrorNumber(err);
  if (hooks.queryOperation && number !== undefined) {
    logger.error(`${hooks.queryOperation} failed`, { code: 'SQL', number });
  } else {
    logger.error('Database connection failed', { code: errorCode(err) ?? '-', number });
    logger.debug(`Connection error on ${target.name} — code=${errorCode(err) ?? '-'} number=${number ?? '-'} raw="${redactSecrets(errorMessage(err))}"`);
  }
  const answered = (async () => {
    const choice = await present(message, ...actions.map((a) => a.label));
    const chosen = actions.find((a) => a.label === choice);
    if (!chosen) return;
    try {
      await chosen.run();
    } catch (actionErr) {
      logger.error('Connection action failed', chosen.id);
      logger.debug(`Connection action error: ${redactSecrets(errorMessage(actionErr))}`);
    }
  })();
  return { message, actions, answered };
}

/** The error target of a saved built-in connection opened on `database`. */
export function builtInTarget(connection: BuiltInConnection, database: string | undefined): ConnectionErrorTarget {
  return {
    provider: 'builtIn',
    name: connection.name,
    server: connection.server,
    port: connection.port,
    database,
    user: connection.user,
    authenticationType: connection.authenticationType,
    connectionId: connection.id,
    tenantId: connection.tenantId,
  };
}

/**
 * The error and target to report for a failed connect, or for a driver error on the open `session`;
 * `undefined` for any other error.
 */
export function connectionFailure(err: unknown, session?: DbSession): ConnectionFailure | undefined {
  if (err instanceof DbConnectionError) return { error: err.original, target: err.target };
  return session && isDriverError(err) ? { error: err, target: targetFromStored(session.connectionInfo, session.provider) } : undefined;
}

/**
 * Builds the error target for a stored connection record and the provider that is connecting.
 * @internal
 */
export function targetFromStored(info: StoredConnectionInfo, provider: ConnectionErrorTarget['provider']): ConnectionErrorTarget {
  const saved = provider === 'builtIn' && info.connectionId
    ? readBuiltInConnections().find((c) => c.id === info.connectionId)
    : undefined;
  return {
    provider,
    name: saved?.name ?? describeConnection({ server: info.server, port: info.port, database: info.database || undefined }),
    server: info.server,
    port: info.port,
    database: info.database || undefined,
    user: info.user,
    authenticationType: info.authenticationType,
    connectionId: info.connectionId,
    tenantId: info.tenantId,
  };
}
