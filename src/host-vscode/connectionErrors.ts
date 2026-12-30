/**
 * Presents connection and query failures. Action selection uses the original driver error,
 * including when the caller requests a safe query summary.
 */

import * as vscode from 'vscode';
import type { Logger } from '../utils/log';
import type { StoredConnectionInfo } from '../engine/shared/bridgeContract';
import { describeConnection, type BuiltInConnection } from '../engine/db/connectionSettings';
import { connectionErrorMessage, DbConnectionError, sqlErrorNumber, type ConnectionErrorTarget, type DbSession } from '../engine/db/dbSession';
import {
  classifyConnectionError, connectionErrorSender, errorCode, isDriverError, type ConnectionErrorSender,
} from '../engine/db/connectionErrorKind';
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
  /** Names the failed query on the error line of a numbered error. */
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

/** How a message names its sender. A sign-in error names Microsoft in its own text. */
const SENDER_LABELS: Readonly<Record<Exclude<ConnectionErrorSender, 'signIn'>, string>> = {
  server: 'Database server',
  network: 'Network',
  app: 'Data Lineage Viz',
};

function grantStatement(grant: string, user: string | undefined): string {
  const principal = user ? quoteIdentifier(user) : '[user_or_group]';
  return `GRANT ${grant} TO ${principal};`;
}

/**
 * Describes a connection or query failure: its sender and connection, then the original text,
 * with credentials removed. Retry is offered only when the caller supplies a retry hook.
 * Each action runs on the user's click; a retry is a single attempt, never a loop.
 *
 * @param hooks - Caller-supplied capabilities the actions use.
 */
export function describeConnectionError(
  err: unknown,
  target: ConnectionErrorTarget,
  hooks: ConnectionErrorHooks = {},
): { message: string; actions: ConnectionErrorAction[] } {
  const kind = classifyConnectionError(err);
  const sender = connectionErrorSender(err);
  const from = sender === 'signIn' ? target.name : `${SENDER_LABELS[sender]} (${target.name})`;
  const message = `${from}: ${redactSecrets(connectionErrorMessage(err))}`;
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
      const databaseOf = () => readBuiltInConnections().find((c) => c.id === connectionId)?.database;
      const before = databaseOf();
      const saved = await vscode.commands.executeCommand<string | undefined>('dataLineageViz.editDatabaseConnection', connectionId);
      if (!saved) return;
      const database = databaseOf();
      // A project keeps the database it was saved with, so an edited one goes along.
      await retry(database && database !== before ? { database } : undefined);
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
  const retrying = () => (hooks.retry ? actions.retry() : undefined);

  switch (kind) {
    case 'tokenRejected':
      add(actions.signInAnotherAccount(), actions.editConnection());
      break;
    case 'loginFailed':
      if (entra) add(actions.signInAnotherAccount(), actions.editConnection());
      else add(actions.updatePassword(), target.database && hooks.chooseDatabase ? actions.chooseDatabase() : undefined, actions.editConnection());
      break;
    case 'cannotOpenDatabase':
      add(hooks.chooseDatabase ? actions.chooseDatabase() : undefined, actions.editConnection());
      break;
    case 'unavailable':
      add(retrying());
      break;
    case 'network':
      add(actions.editConnection(), retrying());
      break;
    case 'certificate':
      add(actions.trustServerCertificate(), actions.editConnection());
      break;
    case 'signInCancelled':
      add(actions.signIn(), actions.signInAnotherAccount());
      break;
    case 'permission':
      add(actions.copyGrantStatement());
      break;
    default:
      add(actions.showLog(), actions.editConnection());
  }
  return { message, actions: wanted };
}

/** A connection failure's error-line fields: driver code, SQL number and the original text. */
export function connectionErrorFields(err: unknown): { code: string; number: number | undefined; message: string } {
  return { code: errorCode(err) ?? '-', number: sqlErrorNumber(err), message: redactSecrets(connectionErrorMessage(err)) };
}

/**
 * Logs a connection error once, with its original text, secrets removed, shows it with its actions,
 * and runs the picked action. `answered` settles once the toast is answered or dismissed; `message`
 * is for callers that also show the text inline.
 */
export function reportConnectionError(
  err: unknown,
  target: ConnectionErrorTarget,
  logger: Pick<Logger, 'error' | 'debug'>,
  hooks: ConnectionErrorHooks = {},
  present: (message: string, ...labels: string[]) => Thenable<string | undefined> = vscode.window.showErrorMessage,
): { message: string; actions: ConnectionErrorAction[]; answered: Promise<void> } {
  const { message, actions } = describeConnectionError(err, target, hooks);
  const fields = connectionErrorFields(err);
  if (hooks.queryOperation && fields.number !== undefined) {
    logger.error(`${hooks.queryOperation} failed`, { ...fields, code: 'SQL' });
  } else {
    logger.error('Database connection failed', fields);
    logger.debug(`Connection error on ${target.name} — code=${fields.code} number=${fields.number ?? '-'}`);
  }
  const answered = (async () => {
    const choice = await present(message, ...actions.map((a) => a.label));
    const chosen = actions.find((a) => a.label === choice);
    logger.debug(`Connection error answered: ${chosen?.id ?? 'dismissed'}`);
    if (!chosen) return;
    try {
      await chosen.run();
    } catch (actionErr) {
      logger.error(`Connection action failed (${chosen.id})`, actionErr);
    }
  })();
  return { message, actions, answered };
}

/** The error target of a saved built-in connection opened on `database`. */
export function builtInTarget(connection: BuiltInConnection, database: string | undefined): ConnectionErrorTarget {
  return {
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

/** A failed connect, or a driver error on an open session, with what the report needs. */
interface ConnectionFailure {
  readonly error: unknown;
  readonly target: ConnectionErrorTarget;
}

/**
 * The error and target to report for a failed connect, or for a driver error on the open `session`;
 * `undefined` for any other error.
 */
export function connectionFailure(err: unknown, session?: DbSession): ConnectionFailure | undefined {
  if (err instanceof DbConnectionError) return { error: err.original, target: err.target };
  return session && isDriverError(err) ? { error: err, target: targetFromStored(session.connectionInfo) } : undefined;
}

/**
 * Builds the error target for a stored connection record.
 * @internal
 */
export function targetFromStored(info: StoredConnectionInfo): ConnectionErrorTarget {
  const saved = info.connectionId
    ? readBuiltInConnections().find((c) => c.id === info.connectionId)
    : undefined;
  return {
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
