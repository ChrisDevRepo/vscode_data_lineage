/** The VS Code side of a database connection: DMV query loading and caching, session opening. */

import * as vscode from 'vscode';
import { resolveWorkspacePath } from './paths';
import { Logger, type LogChannel } from '../utils/log';
import { clearOnceToasts } from '../utils/notifications';
import { vscodeNotifier } from './notices';
import { vscodeConfigLoader } from './configFiles';
import type { DmvQuery } from '../engine/connectionManager';
import type { StoredConnectionInfo } from '../engine/shared/bridgeContract';
import { DbConnectionError, type DbSession } from '../engine/db/dbSession';
import { untilAborted } from '../engine/db/signInWait';
import { usesMssqlExtension } from './mssqlRetiring';
import { openBuiltInSession } from '../engine/db/builtInProvider';
import { findBuiltInMatch, type BuiltInConnection } from '../engine/db/connectionSettings';
import { cancellationToken } from './bridgeHost';
import { runAddConnectionFlow, type VsCodeDbEnv } from './connectionCommands';
import { builtInTarget, type ConnectionErrorHooks } from './connectionErrors';
import { connectionPickItem, readBuiltInConnections } from './connectionStore';

/** Loads the configured import queries through VS Code's filesystem. */
export function loadDmvQueries(outputChannel: LogChannel, extensionUri: vscode.Uri): Promise<DmvQuery[]> {
  return vscodeConfigLoader(extensionUri, Logger.create(outputChannel, 'Config')).loadDmvQueries();
}

const DMV_QUERIES_FILE_SETTING = 'dataLineageViz.dmvQueriesFile';

/** The file `dataLineageViz.dmvQueriesFile` resolves to, or `''` for the built-in queries. */
function configuredDmvQueriesFile(): string {
  const value = vscode.workspace.getConfiguration('dataLineageViz').get<string>('dmvQueriesFile', '');
  return value ? resolveWorkspacePath(value) ?? value : '';
}

/** DMV queries kept between reads until the configured YAML file changes. */
export interface DmvQueryCache extends vscode.Disposable {
  /** Kept queries, loaded on first use or after a setting change; a failed load is not kept. */
  get(): Promise<DmvQuery[]>;
  /** Loads the queries again and keeps the result, so an import applies an edit to the file. */
  reload(): Promise<DmvQuery[]>;
}

/**
 * Creates a DMV queries cache that reloads when `dataLineageViz.dmvQueriesFile` resolves to another
 * file. Loads log and may toast a warning, so repeated callers read the cache. A setting change
 * that keeps the resolved file keeps the cache. Listening starts with the first load; dispose stops
 * it.
 *
 * @param load - Reads and validates the queries, normally {@link loadDmvQueries}.
 */
export function createDmvQueryCache(load: () => Promise<DmvQuery[]>): DmvQueryCache {
  let cached: Promise<DmvQuery[]> | undefined;
  let loadedFile: string | undefined;
  let subscription: vscode.Disposable | undefined;
  const reload = (): Promise<DmvQuery[]> => {
    subscription ??= vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(DMV_QUERIES_FILE_SETTING) && configuredDmvQueriesFile() !== loadedFile) {
        cached = undefined;
        clearOnceToasts(vscodeNotifier);
      }
    });
    loadedFile = configuredDmvQueriesFile();
    const loading = load();
    cached = loading;
    loading.catch(() => { if (cached === loading) cached = undefined; });
    return loading;
  };
  return {
    // Granting trust can change the resolved file without changing the setting itself.
    get: () => cached && loadedFile === configuredDmvQueriesFile() ? cached : reload(),
    reload,
    dispose: () => {
      subscription?.dispose();
      subscription = undefined;
      cached = undefined;
    },
  };
}

/** What a load waits for while the add wizard is open. */
const ADD_CONNECTION_LABEL = 'Add the database connection.';

const MANAGE_ITEMS = [
  { label: '$(edit) Edit Connection…', command: 'dataLineageViz.editDatabaseConnection' },
  { label: '$(key) Update Password…', command: 'dataLineageViz.updateDatabasePassword' },
  { label: '$(trash) Remove Connection…', command: 'dataLineageViz.removeDatabaseConnection' },
] as const;

/**
 * Shows saved connections, an add item and the manage commands; returns the chosen or added
 * connection. A manage command runs and the list is shown again. The add flow starts from the
 * server, port, user and database of `stored`. An aborted `signal` closes the list or the add flow.
 */
async function pickBuiltInConnection(
  env: VsCodeDbEnv,
  connections: BuiltInConnection[],
  stored?: StoredConnectionInfo,
  signal?: AbortSignal,
  onConnecting?: (label: string) => void,
): Promise<BuiltInConnection | undefined> {
  let current = connections;
  for (;;) {
    onConnecting?.('Choose a connection from the list.');
    const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { connection?: BuiltInConnection; command?: string }>(
      [
        ...current.map(connectionPickItem),
        { label: '$(add) Add Connection…', description: 'Save a new SQL login or Microsoft Entra ID connection' },
        ...(current.length > 0
          ? [{ label: 'Manage', kind: vscode.QuickPickItemKind.Separator }, ...MANAGE_ITEMS.map((item) => ({ ...item }))]
          : []),
      ],
      {
        placeHolder: 'Select a database connection',
        ignoreFocusOut: true, matchOnDescription: true,
      },
      cancellationToken(signal),
    );
    if (!picked) return undefined;
    if (picked.connection) return picked.connection;
    if (!picked.command) {
      onConnecting?.(ADD_CONNECTION_LABEL);
      return runAddConnectionFlow(env, undefined, stored
        ? { server: stored.server, port: stored.port, user: stored.user, database: stored.database }
        : undefined, signal);
    }
    await untilAborted(vscode.commands.executeCommand(picked.command), signal);
    // A load cancelled meanwhile must not open its list over that of the next load.
    if (signal?.aborted) return undefined;
    current = readBuiltInConnections();
  }
}

/**
 * Asks for the database of a connection saved without one. Typed, because a login scoped to one
 * database (contained or Entra users on Azure SQL, Fabric, Synapse) cannot list the server's
 * databases.
 */
async function pickDatabase(connection: BuiltInConnection, signal?: AbortSignal): Promise<string | undefined> {
  const typed = await vscode.window.showInputBox({ prompt: `Database on ${connection.server}`, placeHolder: 'Database name', ignoreFocusOut: true }, cancellationToken(signal));
  return typed?.trim() || undefined;
}

/**
 * Opens a database session through the built-in connection. A stored connection reconnects silently
 * by `connectionId`, else by a matching saved connection, else through the picker. A record from
 * the retired mssql extension never reconnects silently: it shows a warning and opens Add Database
 * Connection prefilled, so the project stores the new connection only after the user creates it.
 *
 * @param stored - Connection saved with a project, when reconnecting.
 * @param signal - Closes the connection list, the add wizard and the database prompt, and aborts a
 *   sign-in or connect in progress.
 * @param onConnecting - Told what the wait is for: a choice, the sign-in or the server.
 * @returns The open session, or `undefined` when the user cancelled.
 * @throws {@link DbConnectionError} when the connection cannot be opened.
 */
export async function connectDatabase(
  env: VsCodeDbEnv,
  stored?: StoredConnectionInfo,
  signal?: AbortSignal,
  onConnecting?: (label: string) => void,
): Promise<DbSession | undefined> {
  const logger = Logger.create(env.outputChannel, 'DB');
  let connection: BuiltInConnection | undefined;
  if (stored && usesMssqlExtension(stored)) {
    logger.info('Project saved with the retired mssql extension connection — opening Add Database Connection');
    logger.debug(`Retired mssql connection server: ${stored.server}`);
    void vscode.window.showWarningMessage(
      'Microsoft deprecated the SQL Server (mssql) extension connection, which Data Lineage no longer supports. Add Database Connection opens with the saved server and database; the project keeps its schemas.',
    );
    onConnecting?.(ADD_CONNECTION_LABEL);
    connection = await runAddConnectionFlow(env, undefined, { server: stored.server, port: stored.port, user: stored.user, database: stored.database }, signal);
  } else {
    const connections = readBuiltInConnections(logger);
    if (stored) {
      connection = findBuiltInMatch(connections, stored);
      if (!connection) {
        logger.warn('Direct reconnect: no matching saved built-in connection — falling back to picker');
        logger.debug(`Unmatched reconnect server: ${stored.server}`);
      }
    }
    if (!connection) {
      logger.info('Waiting for a connection choice');
      connection = await pickBuiltInConnection(env, connections, stored, signal, onConnecting);
    }
  }
  if (!connection) {
    logger.info(signal?.aborted ? 'Connection list closed: the load was cancelled' : 'No connection chosen');
    return undefined;
  }
  const database = stored?.database || connection.database || await pickDatabase(connection, signal);
  if (!database) {
    logger.info('No database chosen');
    return undefined;
  }
  try {
    return await openBuiltInSession(connection, env, { database, signal, onConnecting });
  } catch (err) {
    throw new DbConnectionError(builtInTarget(connection, database), err);
  }
}

/**
 * Builds the capabilities the connection-error actions use.
 *
 * @param outputChannel - The VS Code channel opened by the Show Log action.
 * @param connectionId - Saved built-in connection an error belongs to, when there is one.
 * @param retry - Repeats the failed operation once.
 */
export function connectionErrorHooks(
  outputChannel: vscode.LogOutputChannel,
  connectionId: string | undefined,
  retry: ConnectionErrorHooks['retry'],
): ConnectionErrorHooks {
  return {
    retry,
    showLog: () => outputChannel.show(true),
    chooseDatabase: async () => {
      const connection = readBuiltInConnections().find((c) => c.id === connectionId);
      return connection ? pickDatabase(connection) : undefined;
    },
  };
}
