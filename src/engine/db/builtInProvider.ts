/**
 * Built-in SQL Server connection provider on `tedious` (SQL login or Microsoft Entra ID), rendering
 * results as the mssql extension does so the DMV consumers need no provider branch.
 */

import type { EventEmitter } from 'node:events';
import type { Connection } from 'tedious';
import type { DbCellValue, IDbColumn, IServerInfo, SimpleExecuteResult } from '../../types/database';
import { Logger, type LogChannel } from '../../utils/log';
import { StoredConnectionInfoSchema, type StoredConnectionInfo } from '../shared/bridgeContract';
import { readSavedPassword, savePassword, describeConnection, resolveConnectionEndpoint, type BuiltInConnection } from './connectionSettings';
import type { SecretStore } from '../../ports';
import { redactSecrets } from '../../utils/redact';
import type { DbQueryOptions, DbSession } from './dbSession';
import { untilSignedIn } from './signInWait';
import { validateCatalogQuerySql } from '../catalogQueryGuard';
import type { DmvQuery } from '../connectionManager';

/** Host services the provider needs to open a connection. */
export interface BuiltInEnv {
  /** Reads and stores SQL login passwords when no per-open password was supplied. */
  secrets?: SecretStore;
  outputChannel: LogChannel;
  /** Loads the DMV queries YAML; every statement the built-in connection sends comes from it. */
  loadQueries: () => Promise<DmvQuery[]>;
  /** Seconds a query may run when its caller sets none, read per query. */
  queryTimeoutSeconds: () => number;
  /** The host's words on raising the query limit, appended to a timeout message. */
  timeoutAdvice?: string;
  /** The host's name for a setting key in text that points the user to it; absent: the bare key. */
  settingName?: (key: string) => string;
  /**
   * Asks for a SQL login password once, and whether to keep it; `undefined` when cancelled. An
   * aborted `signal` closes the prompt.
   */
  promptPassword?: (connection: BuiltInConnection, signal?: AbortSignal) => Promise<{ password: string; save: boolean } | undefined>;
  /**
   * Signs in with a Microsoft account and returns the access token for the connection. It may
   * never settle: the caller ends the wait on cancel and after some minutes.
   */
  acquireSqlToken?: (connection: BuiltInConnection, logger: Logger, signal?: AbortSignal) => Promise<string>;
}

/** Per-open overrides of a saved connection. */
export interface BuiltInOpenOptions {
  /** Password to use instead of the secret store; never persisted. */
  password?: string;
  /** Database to open instead of the saved one. */
  database?: string;
  /** Aborts a sign-in or connect in progress; the open resolves `undefined`. */
  signal?: AbortSignal;
  /** Told what the wait is for: the Microsoft sign-in, the connect, each repeated attempt. */
  onConnecting?: (label: string) => void;
}

/** Application name SQL Server reports for these connections. */
const APP_NAME = 'Data Lineage Viz';

const MS_PER_SECOND = 1000;
/**
 * Connect retries on the transient errors the driver recognises (the SqlClient list: 10928, 10929,
 * 40197, 40501, 40613, and 4060, which {@link CANNOT_OPEN_DATABASE} takes out), waiting at least
 * the five seconds Microsoft recommends.
 */
const CONNECT_RETRY_INTERVAL_MS = 10 * MS_PER_SECOND;
/**
 * How long a connect keeps retrying: Azure SQL serverless takes "generally about one minute to
 * auto-resume" and answers the first login with transient error 40613
 * (learn.microsoft.com/azure/azure-sql/database/serverless-tier-auto-pause-resume). The interval
 * stays above the 5 s minimum
 * (learn.microsoft.com/azure/azure-sql/database/troubleshoot-common-connectivity-issues).
 * The driver retries only its transient errors, so a failed login (18456) is not repeated.
 */
const CONNECT_RETRY_WINDOW_MS = 60 * MS_PER_SECOND;
const CONNECT_MAX_RETRIES = CONNECT_RETRY_WINDOW_MS / CONNECT_RETRY_INTERVAL_MS;
/**
 * The database does not exist or the login has no access to it. A paused database answers 40613, so
 * a retry cannot help and the user hears it at once.
 */
const CANNOT_OPEN_DATABASE = 4060;
/** Login budget of one connect attempt; Microsoft recommends 30 s for Azure SQL and Synapse. */
const CONNECT_TIMEOUT_MS = 30 * MS_PER_SECOND;

/** The answer of a paused Azure SQL database (source: CONNECT_RETRY_WINDOW_MS). */
const DATABASE_UNAVAILABLE = 40613;
const WAKING_LABEL = 'Waking up the database. An idle Azure SQL database can take about a minute to resume.';

const SIGN_IN_LABEL = 'Waiting for the Microsoft sign-in. It may have opened a window or a browser tab.';

/** The part of `tedious` column metadata that decides how a value is rendered. */
interface CellMetadata {
  type: { name: string };
  scale?: number;
  precision?: number;
  dataLength?: number;
}

/** Column metadata as `tedious` reports it in the `columnMetadata` event. */
interface ColumnMetadata extends CellMetadata {
  colName: string;
}

const NULL_CELL: DbCellValue = { displayValue: 'NULL', isNull: true };

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

function isoDate(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
}

function clockTime(d: Date): string {
  return `${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}`;
}

/** Fractional-second digits of a temporal value, cut to `digits` (0-7): ms plus sub-ms delta. */
function fraction(d: Date, digits: number): string {
  if (digits <= 0) return '';
  const delta = (d as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0;
  const full = `${pad(d.getUTCMilliseconds(), 3)}${pad(Math.round(delta * 1e7), 4)}`;
  return `.${full.slice(0, Math.min(digits, 7)).padEnd(digits, '0')}`;
}

function renderTemporal(d: Date, typeName: string, meta: CellMetadata): string {
  switch (typeName) {
    case 'Date':
      return isoDate(d);
    case 'Time':
      return `${clockTime(d)}${fraction(d, meta.scale ?? 7)}`;
    case 'SmallDateTime':
      return `${isoDate(d)} ${clockTime(d)}`;
    case 'DateTimeN':
      return `${isoDate(d)} ${clockTime(d)}${meta.dataLength === 4 ? '' : fraction(d, 3)}`;
    case 'DateTime2':
      return `${isoDate(d)} ${clockTime(d)}${fraction(d, meta.scale ?? 7)}`;
    case 'DateTimeOffset':
      return `${isoDate(d)} ${clockTime(d)}${fraction(d, meta.scale ?? 7)} +00:00`;
    default:
      return `${isoDate(d)} ${clockTime(d)}${fraction(d, 3)}`;
  }
}

/** Longest float32 decimal needed to round-trip any `real` value. */
const REAL_MAX_DIGITS = 9;
/** Fixed scale of `money` and `smallmoney`. */
const MONEY_SCALE = 4;

/** The shortest decimal text that reads back as the same 32-bit `real`. */
function renderReal(n: number): string {
  const single = Math.fround(n);
  for (let digits = 1; digits < REAL_MAX_DIGITS; digits++) {
    const candidate = Number(single.toPrecision(digits));
    if (Math.fround(candidate) === single) return String(candidate);
  }
  return String(Number(single.toPrecision(REAL_MAX_DIGITS)));
}

/**
 * Renders an exact numeric with its declared scale. The driver delivers `decimal`, `numeric` and
 * `money` as a double; beyond the digits a double holds, padding to the scale would print digits
 * the server never sent, so such a value keeps the double's shortest text.
 */
function renderScaled(n: number, scale: number): string {
  return Math.abs(n) * 10 ** scale <= Number.MAX_SAFE_INTEGER ? n.toFixed(scale) : String(n);
}

function renderNumber(n: number, typeName: string, meta: CellMetadata): string {
  switch (typeName) {
    case 'Decimal':
    case 'DecimalN':
    case 'Numeric':
    case 'NumericN':
      return meta.scale === undefined ? String(n) : renderScaled(n, meta.scale);
    case 'Money':
    case 'MoneyN':
    case 'SmallMoney':
      return renderScaled(n, MONEY_SCALE);
    case 'Real':
      return renderReal(n);
    case 'FloatN':
      return meta.dataLength === 4 ? renderReal(n) : String(n);
    default:
      return String(n);
  }
}

/**
 * Renders one `tedious` cell value as the mssql extension's `displayValue`: `bit` as `1`/`0`,
 * binary as `0x` hex, decimals with their declared scale, temporal values in UTC with the fraction
 * their type carries, and `NULL` as `isNull` with the text `NULL`.
 */
function mapCell(value: unknown, meta: CellMetadata): DbCellValue {
  if (value === null || value === undefined) return NULL_CELL;
  const typeName = meta.type.name;
  if (value instanceof Date) return { displayValue: renderTemporal(value, typeName, meta), isNull: false };
  if (typeof value === 'boolean') return { displayValue: value ? '1' : '0', isNull: false };
  if (Buffer.isBuffer(value)) return { displayValue: `0x${value.toString('hex').toUpperCase()}`, isNull: false };
  if (typeof value === 'number') return { displayValue: renderNumber(value, typeName, meta), isNull: false };
  return { displayValue: String(value), isNull: false };
}

function toColumnInfo(meta: ColumnMetadata): IDbColumn {
  return { columnName: meta.colName };
}

/** Returns the SQL of the named DMV query, or `undefined` when the YAML does not define it. */
async function yamlQuerySql(loadQueries: () => Promise<DmvQuery[]>, name: string): Promise<string | undefined> {
  return (await loadQueries()).find((q) => q.name === name)?.sql;
}

/**
 * Reads the engine edition id from the first row of the `platform-info` result.
 * @throws When the column is missing or its first cell is NULL or not an integer.
 * @internal
 */
export function engineEditionOf(result: SimpleExecuteResult): number {
  const at = result.columnInfo.findIndex((c) => c.columnName.toLowerCase() === 'engine_edition');
  const cell = at < 0 ? undefined : result.rows[0]?.[at];
  if (!cell || cell.isNull || !/^\d+$/.test(cell.displayValue)) throw new Error('platform-info returned no engine_edition');
  return Number(cell.displayValue);
}

/** A `tedious` connection wrapped as a {@link DbSession}. */
class BuiltInSession implements DbSession {
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private failure: Error | undefined;
  private abortCurrent: ((err: Error) => void) | undefined;

  constructor(
    private readonly connection: Connection,
    private readonly lib: typeof import('tedious'),
    readonly connectionInfo: StoredConnectionInfo,
    private readonly label: string,
    private readonly logger: Logger,
    private readonly loadQueries: () => Promise<DmvQuery[]>,
    private readonly queryTimeoutSeconds: () => number,
    readonly timeoutAdvice?: string,
  ) {
    connection.on('error', (err: Error) => {
      this.failure = err;
      this.logger.warn('Connection error event');
      this.logger.debug(`Connection error on ${label}: ${redactSecrets(err.message)}`);
    });
    connection.on('end', () => { this.closed = true; });
  }

  executeSimpleQuery(sql: string, options?: DbQueryOptions): Promise<SimpleExecuteResult> {
    const run = () => this.run(sql, options);
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private run(sql: string, options?: DbQueryOptions): Promise<SimpleExecuteResult> {
    // The driver also ends a connection that failed; the failure is the cause.
    if (this.failure) return Promise.reject(Object.assign(new Error(redactSecrets(this.failure.message)), { code: 'ESOCKET' }));
    if (this.closed) return Promise.reject(new Error(`The connection to ${this.label} is closed.`));
    const timeoutMs = options?.timeoutMs ?? this.queryTimeoutSeconds() * MS_PER_SECOND;
    const timeoutMessage = options?.timeoutMessage
      ?? `Query timed out after ${timeoutMs / MS_PER_SECOND}s.${this.timeoutAdvice ? ` ${this.timeoutAdvice}` : ''}`;

    return new Promise<SimpleExecuteResult>((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) return reject(signal.reason);
      let timedOut = false;
      let resultSets = 0;
      let columns: ColumnMetadata[] = [];
      const rows: DbCellValue[][] = [];
      const onAbort = () => this.connection.cancel();
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.abortCurrent = undefined;
        settle();
      };
      const request = new this.lib.Request(sql, (err) => {
        if (err || signal?.aborted || timedOut) {
          finish(() => reject(signal?.aborted ? signal.reason : timedOut ? new Error(timeoutMessage) : err));
        } else {
          finish(() => resolve({ rowCount: rows.length, columnInfo: columns.map(toColumnInfo), rows }));
        }
      });
      request.on('columnMetadata', (meta) => {
        resultSets++;
        if (resultSets === 1) columns = Array.isArray(meta) ? meta : Object.values(meta);
      });
      request.on('row', (cells: Array<{ value: unknown }>) => {
        if (resultSets !== 1) return;
        rows.push(cells.map((cell, i) => mapCell(cell.value, columns[i])));
      });
      const timer = setTimeout(() => {
        timedOut = true;
        this.connection.cancel();
      }, timeoutMs);
      this.abortCurrent = (err) => finish(() => reject(err));
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.connection.execSql(request);
      } catch (err) {
        finish(() => reject(err));
      }
    });
  }

  async getServerInfo(options?: DbQueryOptions): Promise<IServerInfo> {
    const sql = await yamlQuerySql(this.loadQueries, 'platform-info');
    if (!sql) throw new Error("The DMV queries YAML defines no 'platform-info' query, so server details are unavailable.");
    const check = validateCatalogQuerySql('platform-info', sql);
    if (!check.ok) throw new Error(`Catalog query 'platform-info' rejected: ${check.reason}`);
    return { engineEditionId: engineEditionOf(await this.executeSimpleQuery(sql, options)) };
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abortCurrent?.(new Error(`The connection to ${this.label} was closed.`));
    this.connection.close();
    this.logger.debug(`Closed connection to ${this.label}`);
  }
}

/** Builds the `tedious` authentication block, or `undefined` when the user cancels. */
async function resolveAuthentication(
  connection: BuiltInConnection,
  env: BuiltInEnv,
  options: BuiltInOpenOptions,
  logger: Logger,
): Promise<{ type: 'default'; options: { userName: string; password: string } }
  | { type: 'azure-active-directory-access-token'; options: { token: string } } | undefined> {
  if (connection.authenticationType === 'entraId') {
    const { acquireSqlToken } = env;
    if (!acquireSqlToken) throw new Error('Microsoft Entra ID authentication requires a host token acquisition service.');
    if (!options.signal?.aborted) {
      options.onConnecting?.(SIGN_IN_LABEL);
      logger.info('Waiting for the Microsoft sign-in');
    }
    const token = await untilSignedIn(ended => acquireSqlToken(connection, logger, ended), options.signal);
    return token === undefined ? undefined : { type: 'azure-active-directory-access-token', options: { token } };
  }

  if (!connection.user) {
    throw new Error('The SQL login has no user name. Edit the connection to add one.');
  }
  if (options.password !== undefined) {
    return { type: 'default', options: { userName: connection.user, password: options.password } };
  }
  if (!env.secrets) throw new Error('SQL login requires a secret store or a per-open password.');
  let password = await readSavedPassword(env.secrets, connection, logger);
  if (password === undefined) {
    if (!env.promptPassword) throw new Error('SQL login requires a password prompt when no password is saved.');
    logger.debug(`No saved password for connection ${connection.id} — prompting`);
    const prompted = await env.promptPassword(connection, options.signal);
    if (!prompted) return undefined;
    password = prompted.password;
    if (prompted.save) await savePassword(env.secrets, connection, password);
  }
  return { type: 'default', options: { userName: connection.user, password } };
}

/**
 * Opens a built-in session for a saved connection. SQL login reads the password from the secret
 * store and prompts once when none is saved. Entra ID requests a token from the host for the saved
 * directory, or the one {@link BuiltInEnv.acquireSqlToken} chooses. Neither credential is
 * logged or persisted in a settings file. The connection declares `ApplicationIntent=ReadOnly`, so
 * availability-group and read scale-out routing may serve it from a readable secondary. The server
 * may carry a `tcp:` prefix or a `host\instance` name; an explicit port takes precedence over the
 * instance.
 *
 * @param options - Per-open overrides.
 * @returns The open session, or `undefined` when the user cancelled a prompt or the connect.
 * @throws The driver's own error, unchanged, when login or the network fails;
 *   `MicrosoftSignInError` when Entra sign-in fails or does not answer in time; an `Error` before
 *   any sign-in when an Entra ID connection sets `encrypt` to `false`.
 */
export async function openBuiltInSession(
  connection: BuiltInConnection,
  env: BuiltInEnv,
  options: BuiltInOpenOptions = {},
): Promise<DbSession | undefined> {
  const logger = Logger.create(env.outputChannel, 'DB');
  const label = describeConnection(connection);
  const database = options.database ?? connection.database;

  if (connection.authenticationType === 'entraId' && connection.encrypt === false) {
    throw new Error(`Microsoft Entra ID sign-in needs an encrypted connection. Remove "encrypt": false from this connection in ${env.settingName?.('database.connections') ?? 'database.connections'}.`);
  }

  const authentication = await resolveAuthentication(connection, env, options, logger);
  if (!authentication) {
    logger.info('Sign-in cancelled');
    return undefined;
  }
  if (options.signal?.aborted) return undefined;

  const lib = await import('tedious');
  if (options.signal?.aborted) return undefined;
  const encrypt = connection.encrypt ?? true;
  const trustServerCertificate = connection.trustServerCertificate ?? false;
  const address = resolveConnectionEndpoint(connection.server, connection.port);
  const raw = new lib.Connection({
    server: address.host,
    authentication,
    options: {
      ...(address.port !== undefined ? { port: address.port } : address.instanceName ? { instanceName: address.instanceName } : {}),
      ...(database ? { database } : {}),
      encrypt,
      trustServerCertificate,
      useColumnNames: false,
      requestTimeout: 0,
      readOnlyIntent: true,
      connectionRetryInterval: CONNECT_RETRY_INTERVAL_MS,
      maxRetriesOnTransientErrors: CONNECT_MAX_RETRIES,
      connectTimeout: CONNECT_TIMEOUT_MS,
      appName: APP_NAME,
    },
  });

  const connectionInfo = StoredConnectionInfoSchema.parse({
    server: connection.server,
    database: database ?? '',
    ...(connection.authenticationType === 'sqlLogin' && connection.user ? { user: connection.user } : {}),
    authenticationType: connection.authenticationType,
    ...(connection.tenantId ? { tenantId: connection.tenantId } : {}),
    ...(connection.port ? { port: connection.port } : {}),
    encrypt,
    trustServerCertificate,
    provider: 'builtIn',
    connectionId: connection.id,
  });
  const session = new BuiltInSession(raw, lib, connectionInfo, label, logger, env.loadQueries, env.queryTimeoutSeconds, env.timeoutAdvice);

  options.onConnecting?.(`Connecting to ${address.host}…`);
  let attempt = 1;
  let answer: number | undefined;
  // Emitted by the driver before each repeated attempt; its type declaration omits the event.
  (raw as EventEmitter).on('retry', () => {
    attempt++;
    logger.info(`Connect attempt ${attempt} of ${CONNECT_MAX_RETRIES + 1}`);
    const waitLabel = answer === DATABASE_UNAVAILABLE ? WAKING_LABEL : `Connecting to ${address.host}…`;
    options.onConnecting?.(`${waitLabel} Attempt ${attempt} of ${CONNECT_MAX_RETRIES + 1}.`);
  });
  logger.debug(`Connecting (${connection.authenticationType})`);
  logger.debug(`Connection target: ${label}${database && database !== connection.database ? ` / ${database}` : ''}`);
  const started = Date.now();
  const onDatabaseChange = (name: string) => { connectionInfo.database = name; };
  raw.on('databaseChange', onDatabaseChange);
  let cancelled: boolean;
  try {
    cancelled = await new Promise<boolean>((resolve, reject) => {
      const cleanup = () => {
        raw.removeListener('databaseChange', onDatabaseChange);
        raw.removeListener('errorMessage', onServerError);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        resolve(true);
      };
      const onServerError = ({ number, message }: { number: number; message: string }) => {
        answer = number;
        if (number !== CANNOT_OPEN_DATABASE) return;
        cleanup();
        reject(Object.assign(new Error(message), { code: 'ELOGIN', number }));
      };
      raw.on('errorMessage', onServerError);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        raw.connect((err?: Error) => {
          cleanup();
          if (err) reject(err);
          else resolve(false);
        });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  } catch (err) {
    logger.debug(`Connect failed after ${Date.now() - started}ms`);
    await session.dispose();
    throw err;
  }
  if (cancelled) {
    await session.dispose();
    logger.info('Connection cancelled');
    return undefined;
  }
  logger.info(`Connected (${Date.now() - started}ms)`);
  return session;
}
