/**
 * Microsoft Entra sign-in through VS Code's Microsoft account, with
 * `@microsoft/vscode-azext-azureauth`, as the SQL Server (mssql) extension signs in: for built-in
 * connections (Azure SQL) and for Azure AI Foundry model entries (Cognitive Services).
 */

import * as vscode from 'vscode';
import { getConfiguredAuthProviderId, getConfiguredAzureEnv, getSessionFromVSCode, VSCodeAzureSubscriptionProvider, type AzureTenant } from '@microsoft/vscode-azext-azureauth';
import type { Logger } from '../utils/log';
import { MicrosoftSignInError } from '../engine/db/dbSession';
import { errorMessage } from '../utils/errorMessage';

/** Azure SQL resource of the public cloud. */
const PUBLIC_SQL_RESOURCE = 'https://database.windows.net/';

/**
 * Azure SQL resource of the Microsoft cloud VS Code signs in to; the library requests its
 * `.default` scope. Built from the cloud's SQL server host name suffix, giving the resources the
 * mssql extension uses (`database.windows.net`, `database.usgovcloudapi.net`,
 * `database.chinacloudapi.cn`); a custom cloud naming no suffix uses the public resource.
 *
 * @throws When VS Code selects a custom cloud that is not configured.
 */
function sqlResource(): string {
  const suffix = getConfiguredAzureEnv().sqlServerHostnameSuffix?.replace(/^\./, '');
  return suffix ? `https://${suffix}/` : PUBLIC_SQL_RESOURCE;
}

/** A directory the signed-in account can use. */
export interface EntraTenant {
  tenantId: string;
  /** Display name, or the id when the directory has none. */
  displayName: string;
  /** Default domain, when known. */
  defaultDomain?: string;
}

let provider: VSCodeAzureSubscriptionProvider | undefined;

/**
 * Signs in to `resource` with VS Code's Microsoft account; the library requests its `.default`
 * scope, so `resource` ends with a slash.
 *
 * @param tenantId - Directory to sign in to; the account's default directory when omitted.
 * @param options - VS Code session options, e.g. `createIfNone`, `silent` or `forceNewSession`.
 * @returns The session; `undefined` only for a `silent` request with no signed-in account.
 * @throws {@link MicrosoftSignInError} when the user cancels or the sign-in fails.
 */
export async function signInForResource(
  resource: string,
  tenantId: string | undefined,
  options: vscode.AuthenticationGetSessionOptions,
): Promise<vscode.AuthenticationSession | undefined> {
  try {
    return await getSessionFromVSCode(resource, tenantId, options);
  } catch (err) {
    throw new MicrosoftSignInError(errorMessage(err));
  }
}

/** {@link sqlResource}; an unconfigured custom cloud is reported as a sign-in failure. */
function sqlResourceOrFail(): string {
  try {
    return sqlResource();
  } catch (err) {
    throw new MicrosoftSignInError(errorMessage(err));
  }
}

/**
 * Signs in for Azure SQL with VS Code's Microsoft account.
 *
 * @param tenantId - Directory to sign in to; the account's default directory when omitted.
 * @param options - VS Code session options, e.g. `createIfNone` or `forceNewSession`.
 * @throws {@link MicrosoftSignInError} when the user cancels or the sign-in fails.
 */
export async function signInForSql(
  tenantId: string | undefined,
  options: vscode.AuthenticationGetSessionOptions,
): Promise<vscode.AuthenticationSession> {
  const session = await signInForResource(sqlResourceOrFail(), tenantId, options);
  if (!session) throw new MicrosoftSignInError('no Microsoft account was signed in');
  return session;
}

/**
 * Lets the user choose the Microsoft account in VS Code's account picker, which also offers signing
 * in to another account.
 *
 * @throws {@link MicrosoftSignInError} when the user cancels or the sign-in fails.
 */
export async function pickAccount(): Promise<vscode.AuthenticationSessionAccountInformation> {
  return (await signInForSql(undefined, { createIfNone: true, clearSessionPreference: true })).account;
}

async function savedAccount(accountId: string): Promise<vscode.AuthenticationSessionAccountInformation> {
  const accounts = await vscode.authentication.getAccounts(getConfiguredAuthProviderId());
  const account = accounts.find((a) => a.id === accountId);
  if (!account) throw new MicrosoftSignInError('the Microsoft account saved with this connection is not signed in to VS Code');
  return account;
}

/** Lists the directories an account can use, sorted by name; empty when they cannot be listed. */
export async function listTenants(
  account: vscode.AuthenticationSessionAccountInformation,
  logger: Pick<Logger, 'warn' | 'debug'>,
): Promise<EntraTenant[]> {
  try {
    provider ??= new VSCodeAzureSubscriptionProvider();
    const tenants: AzureTenant[] = await provider.getTenants(account);
    return tenants
      .filter((t): t is AzureTenant & { tenantId: string } => !!t.tenantId)
      .map((t) => ({ tenantId: t.tenantId, displayName: t.displayName || t.tenantId, ...(t.defaultDomain ? { defaultDomain: t.defaultDomain } : {}) }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  } catch (err) {
    logger.warn('Tenant listing failed — using the account default');
    logger.debug(`Tenant listing failed — ${errorMessage(err)}`);
    return [];
  }
}

/**
 * Picks the directory the mssql extension preselects: the account's home directory when listed,
 * else the first listed. VS Code account ids are `<objectId>.<homeTenantId>`; a personal Microsoft
 * account's home directory is often unusable for Azure resources, hence the fallback. `undefined`
 * when none is listed.
 */
export function defaultTenantId(account: vscode.AuthenticationSessionAccountInformation, tenants: readonly EntraTenant[]): string | undefined {
  const home = account.id.includes('.') ? account.id.split('.')[1] : undefined;
  return tenants.find((t) => t.tenantId === home)?.tenantId ?? tenants[0]?.tenantId;
}

/** A session and the directory it was issued for. */
export interface AcquiredSession {
  readonly session: vscode.AuthenticationSession;
  /** The directory used; `undefined` when the account's default served. */
  readonly tenantId: string | undefined;
}

/**
 * Gets a session for `resource`. A saved account and directory are used as is; without an account
 * the one VS Code remembers signs in; without a directory the account's directories are listed and
 * {@link defaultTenantId} chooses (the account's default when none is listed).
 *
 * @param interaction - `createIfNone` may prompt; `silent` never does and yields `undefined` while
 *   no account is signed in.
 * @param logger - Receives a sign-in milestone at info level (when it may prompt) and
 *   directory/account diagnostics at debug level, never the token.
 * @throws {@link MicrosoftSignInError} when the user cancels, the sign-in fails or the saved
 *   account is no longer signed in to VS Code.
 */
export async function acquireSession(
  resource: string,
  connection: { accountId?: string; tenantId?: string },
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>,
  interaction: { createIfNone: true },
): Promise<AcquiredSession>;
export async function acquireSession(
  resource: string,
  connection: { accountId?: string; tenantId?: string },
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>,
  interaction: { silent: true },
): Promise<AcquiredSession | undefined>;
export async function acquireSession(
  resource: string,
  connection: { accountId?: string; tenantId?: string },
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>,
  interaction: { createIfNone: true } | { silent: true },
): Promise<AcquiredSession | undefined> {
  const { tenantId } = connection;
  const account = connection.accountId ? await savedAccount(connection.accountId) : undefined;
  let session = await signInForResource(resource, tenantId, { ...interaction, ...(account ? { account } : {}) });
  if (!session) return undefined;
  let used = tenantId;
  if (!tenantId) {
    used = defaultTenantId(session.account, await listTenants(session.account, logger));
    if (used) {
      session = await signInForResource(resource, used, { ...interaction, account: session.account });
      if (!session) return undefined;
    }
  }
  if ('createIfNone' in interaction) logger.info('Entra sign-in completed');
  logger.debug(`Entra sign-in: tenant=${used ?? 'account default'}`);
  logger.debug(`Entra sign-in: account=${session.account.label}`);
  return { session, tenantId: used };
}

/** Gets an Azure SQL access token for a connection; see {@link acquireSession}. */
export async function acquireSqlToken(
  connection: { accountId?: string; tenantId?: string },
  logger: Pick<Logger, 'info' | 'warn' | 'debug'>,
): Promise<string> {
  return (await acquireSession(sqlResourceOrFail(), connection, logger, { createIfNone: true })).session.accessToken;
}
