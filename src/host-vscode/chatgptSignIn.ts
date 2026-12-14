/**
 * Sign in with ChatGPT for a model entry: the OAuth authorization-code flow with PKCE and a
 * loopback redirect, plus the access-token refresh, as OpenAI documents it for open-source and
 * local apps (developers.openai.com/siwc/token-sharing-open-source). Written from that
 * documentation alone; `oauth4webapi` runs the protocol steps, the loopback listener and the
 * stored session are ours. The tokens, the issued client id and the install's host id live in
 * SecretStorage only and are never logged.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import * as oauth from 'oauth4webapi';
import * as vscode from 'vscode';
import { z } from 'zod';
import { ModelPortError } from '../ai/model/modelPort';
import type { NamedModelEntry } from '../ai/providers/modelEntries';
import { isChatGptSignIn } from '../ai/providers/chatgptLane';
import { errorMessage } from '../utils/errorMessage';
import { sanitizeProviderError } from '../ai/support/text';
import type { SecretStore } from '../ports';
import type { Logger } from '../utils/log';

const ISSUER = 'https://auth.openai.com';
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const CHATGPT_API_BASE = 'https://api.openai.com/v1';
const BOOTSTRAP_CLIENT_ID = 'dynamic_agent_client';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const INFERENCE_SCOPE = 'chatgpt.tokens.use.direct';
const APP_NAME = 'Data Lineage Viz';
/**
 * The documented example port; any free port is the fallback, as the docs do not say whether one is
 * accepted.
 */
const PREFERRED_PORT = 1455;
const CALLBACK_PATH = '/auth/callback';
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** A token this close to its expiry is refreshed before the request. */
const REFRESH_MARGIN_MS = 60_000;
const SESSION_SECRET = 'dataLineageViz.ai.chatgpt.session';
/** Refresh errors after which the stored tokens can never work again. */
const TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused',
]);

/**
 * The endpoints the docs name. Inference: the JWKS that signs the id token is found through OpenID
 * discovery, as the docs do not name its URL.
 */
const AS: oauth.AuthorizationServer = { issuer: ISSUER, authorization_endpoint: AUTHORIZE_URL, token_endpoint: TOKEN_URL };
const REQUEST_OPTIONS = { signal: () => AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
const TOKEN_OPTIONS = { ...REQUEST_OPTIONS, additionalParameters: { resource: CHATGPT_API_BASE } };

const CHATGPT_SIGN_IN_REQUIRED = 'Your ChatGPT sign-in is no longer valid. Run "Data Lineage: Update AI Model Key" to sign in again.';

/** A sign-in that failed or was cancelled; the message is safe to show. */
class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignInError';
  }
}

export type { SecretStore };

/**
 * What survives in SecretStorage. `hostId`, `clientId` and `sub` outlive a sign-out: the id
 * identifies the install, a later sign-in authorizes with the issued client id, and its account
 * (`sub` of the validated identity token) must be the one the client was registered for.
 */
const StoredSchema = z.object({
  hostId: z.string(),
  clientId: z.string().optional(),
  sub: z.string().optional(),
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
  email: z.string().optional(),
});
type Stored = z.infer<typeof StoredSchema>;

/** What the extension needs of a token response, on top of the library's own checks. */
const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
});

/**
 * The OAuth error code of a failed token response, else its status. OpenAI sends the code either
 * as `error` or as `error.code`; the library reads only the first.
 */
async function tokenErrorCode(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    const error = typeof body.error === 'object' && body.error !== null ? (body.error as { code?: unknown }).code : body.error;
    if (typeof error === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(error)) return error;
  } catch { /* the status below names the failure */ }
  return `HTTP ${response.status}`;
}

/**
 * Checks the identity token's signature against the issuer's JWKS; the library validates its
 * claims while processing the response, and leaves the signature to this explicit call.
 *
 * @throws When the signature or the issuer's key set is not valid.
 */
async function checkIdTokenSignature(response: Response, options: { signal: () => AbortSignal }): Promise<void> {
  const issuer = new URL(ISSUER);
  const server = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, options));
  await oauth.validateApplicationLevelSignature(server, response, options);
}

/**
 * The callback's parameters when it answers this sign-in's `state` without an error.
 *
 * @throws {@link SignInError} otherwise.
 */
function checkCallback(query: URLSearchParams, state: string, clientId: string): URLSearchParams {
  try {
    return oauth.validateAuthResponse(AS, { client_id: clientId }, query, state);
  } catch (error) {
    const code = error instanceof oauth.AuthorizationResponseError ? /^[a-z_]{1,64}$/.exec(error.error)?.[0] : undefined;
    throw new SignInError(`The ChatGPT sign-in was not completed${code ? ` (${code})` : ''}.`);
  }
}

/** A listening loopback server and the callback query it waits for. */
interface Loopback {
  readonly redirectUri: string;
  /** Resolves with the query of the first `/auth/callback` request. */
  readonly callback: Promise<URLSearchParams>;
  close(): void;
}

/**
 * Listens on 127.0.0.1 (never `localhost`), on the documented port when free, else any free port.
 */
async function startLoopback(): Promise<Loopback> {
  let deliver!: (query: URLSearchParams) => void;
  const callback = new Promise<URLSearchParams>((resolve) => { deliver = resolve; });
  const server: Server = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    }).end('You can close this tab and return to VS Code.', () => deliver(url.searchParams));
  });
  const listen = (port: number) => new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  await listen(PREFERRED_PORT).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error;
    return listen(0);
  });
  const { port } = server.address() as AddressInfo;
  return { redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, callback, close: () => { server.close(); server.closeAllConnections(); } };
}

/**
 * Opens the browser and waits for the callback, for at most the sign-in timeout. Waiting starts
 * first, so a cancel or a fast callback is never missed.
 */
async function awaitCallback(loopback: Loopback, signal: AbortSignal, open: () => PromiseLike<unknown>): Promise<URLSearchParams> {
  if (signal.aborted) throw new SignInError('The ChatGPT sign-in was cancelled.');
  let stop = () => {};
  const waiting = new Promise<URLSearchParams>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SignInError('The ChatGPT sign-in timed out.')), SIGN_IN_TIMEOUT_MS);
    const cancel = () => reject(new SignInError('The ChatGPT sign-in was cancelled.'));
    stop = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); };
    signal.addEventListener('abort', cancel, { once: true });
    void loopback.callback.then(resolve);
  });
  // Attach a rejection handler before awaiting `open()` so an abort while opening never surfaces
  // as an unhandled rejection.
  void waiting.catch(() => {});
  try {
    const opened = await open();
    if (opened === false) throw new SignInError('Could not open the browser for ChatGPT sign-in.');
    return await waiting;
  } finally {
    stop();
  }
}

/** Sign-in state of the ChatGPT account for this install. */
export class ChatgptSignIn {
  /** Serializes refreshes: the refresh token rotates on every use. */
  private refreshing: Promise<string> | undefined;
  private sessionVersion = 0;
  private sessionOperations = Promise.resolve();

  constructor(private readonly secrets: SecretStore, private readonly logger: Logger) {}

  /** Order credential reads and writes without holding the queue over browser or provider I/O. */
  private withSession<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.sessionOperations.then(run);
    this.sessionOperations = operation.then(() => {}, () => {});
    return operation;
  }

  /** A sign-in or sign-out supersedes refresh work for the previous credentials. */
  private advanceSession(): void {
    this.sessionVersion += 1;
    this.refreshing = undefined;
  }

  /**
   * The stored session, or a new one when none is stored. An unreadable value is a coded error;
   * only an explicit sign-in, which replaces the whole value, passes `replaceUnreadable` and logs a
   * warning instead.
   */
  private async load(replaceUnreadable = false): Promise<Stored> {
    const raw = await this.secrets.get(SESSION_SECRET);
    if (raw === undefined) return { hostId: `urn:uuid:${randomUUID()}` };
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = undefined; // not JSON: the schema check below rejects it like any other wrong shape
    }
    const parsed = StoredSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    if (replaceUnreadable) {
      this.logger.warn(`ChatGPT stored sign-in is unreadable and is replaced — provider=openai step=load message="${sanitizeProviderError(parsed.error.message)}"`);
      return { hostId: `urn:uuid:${randomUUID()}` };
    }
    this.logger.error('ChatGPT stored sign-in is unreadable — provider=openai step=load', parsed.error);
    throw new ModelPortError('no_permission', CHATGPT_SIGN_IN_REQUIRED);
  }

  private async save(stored: Stored): Promise<void> {
    await this.secrets.store(SESSION_SECRET, JSON.stringify(stored));
  }

  /**
   * Runs the browser sign-in and stores the tokens.
   *
   * @param signal - Aborts the wait for the browser and closes the loopback listener.
   * @returns The signed-in account's email, when the identity token carries one.
   * @throws {@link SignInError} when the user cancels, the browser flow fails or a check fails.
   */
  async signIn(signal: AbortSignal): Promise<string | undefined> {
    if (signal.aborted) throw new SignInError('The ChatGPT sign-in was cancelled.');
    const { stored, version } = await this.withSession(async () => ({
      stored: await this.load(true), version: this.sessionVersion,
    }));
    const verifier = oauth.generateRandomCodeVerifier();
    const state = oauth.generateRandomState();
    const nonce = oauth.generateRandomNonce();
    this.logger.debug('ChatGPT sign-in started');
    const loopback = await startLoopback();
    this.logger.debug(`ChatGPT sign-in callback port ${new URL(loopback.redirectUri).port}`);
    // A registered install reauthorizes with its issued client id and no name hint; only the first
    // sign-in registers through the bootstrap client.
    const issued = stored.clientId;
    const reqOptions = { signal: () => AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) };
    const tokenOptions = { ...reqOptions, additionalParameters: { resource: CHATGPT_API_BASE } };
    try {
      const authorize = new URL(AUTHORIZE_URL);
      authorize.search = new URLSearchParams({
        client_id: issued ?? BOOTSTRAP_CLIENT_ID,
        ...(issued ? {} : { agent_name_hint: APP_NAME }),
        ext_agent_host_id: stored.hostId,
        response_type: 'code',
        redirect_uri: loopback.redirectUri,
        scope: SCOPE,
        resource: CHATGPT_API_BASE,
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
      }).toString();
      this.logger.debug(`ChatGPT sign-in browser opened (first sign-in ${issued ? 'no' : 'yes'})`);
      const query = await awaitCallback(loopback, signal, () => vscode.env.openExternal(vscode.Uri.parse(authorize.toString())));
      // A reauthorization callback may omit `client_id`; a registration callback without one is
      // incomplete.
      const callback = checkCallback(query, state, issued ?? BOOTSTRAP_CLIENT_ID);
      const returned = callback.get('client_id');
      const clientId = issued ?? returned;
      if (!clientId) throw new SignInError('The ChatGPT sign-in was not completed.');
      if (returned !== null && returned !== clientId) throw new SignInError('The ChatGPT sign-in was issued a different client; sign-in stopped.');
      const client: oauth.Client = { client_id: clientId };
      const response = await oauth.authorizationCodeGrantRequest(AS, client, oauth.None(), callback, loopback.redirectUri, verifier, tokenOptions);
      if (!response.ok) throw new SignInError(`The ChatGPT sign-in was refused (${await tokenErrorCode(response)}). Try again.`);
      const processed = await oauth.processAuthorizationCodeResponse(AS, client, response, { expectedNonce: nonce, requireIdToken: true });
      const tokens = TokenResponseSchema.parse(processed);
      if (!tokens.scope?.split(' ').includes(INFERENCE_SCOPE)) throw new SignInError('The ChatGPT sign-in did not grant the access this extension needs.');
      await checkIdTokenSignature(response, reqOptions);
      const { sub, email } = oauth.getValidatedIdTokenClaims(processed)!;
      // A returning account must be the one the issued client was registered for, before its
      // tokens replace the stored ones.
      if (stored.sub !== undefined && stored.sub !== sub) {
        throw new SignInError('The ChatGPT sign-in returned another account than the one this install signed in with; sign in with that account.');
      }
      await this.withSession(async () => {
        if (signal.aborted) throw new SignInError('The ChatGPT sign-in was cancelled.');
        if (version !== this.sessionVersion) throw new SignInError('The ChatGPT sign-in was superseded.');
        await this.save({
          hostId: stored.hostId,
          clientId,
          sub,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: Date.now() + tokens.expires_in * 1000,
          ...(typeof email === 'string' ? { email } : {}),
        });
        this.advanceSession();
      });
      this.logger.info('ChatGPT sign-in succeeded');
      return typeof email === 'string' ? email : undefined;
    } catch (error) {
      if (error instanceof SignInError) {
        this.logger.error(`ChatGPT sign-in failed — provider=openai step=sign-in message="${error.message}"`, error);
        throw error;
      }
      const message = sanitizeProviderError(errorMessage(error));
      this.logger.error(`ChatGPT sign-in failed — provider=openai step=sign-in message="${message}"`, error);
      throw new SignInError(`The ChatGPT sign-in failed: ${message}`);
    } finally {
      loopback.close();
    }
  }

  /**
   * Signs in like {@link signIn} unless a stored sign-in is still valid, which is reused.
   * @returns The account's email, when known.
   * @throws {@link SignInError} when the user cancels or the sign-in fails; {@link ModelPortError}
   * `provider_error` when a due refresh of the stored sign-in fails.
   */
  async signInOrReuse(signal: AbortSignal): Promise<string | undefined> {
    const stored = await this.storedSession();
    if (!stored) return this.signIn(signal);
    this.logger.info('ChatGPT sign-in reused');
    return stored.email;
  }

  /** The bearer token for an entry that uses Sign in with ChatGPT. */
  async token(entry: NamedModelEntry): Promise<string> {
    if (!isChatGptSignIn(entry)) throw new ModelPortError('invalid_request', `Model entry "${entry.id}" does not use sign-in.`);
    return this.accessToken();
  }

  /**
   * The current access token, refreshed when it is about to expire.
   * @throws {@link ModelPortError} `no_permission` while signed out or after the tokens were
   * revoked.
   */
  async accessToken(): Promise<string> {
    // Keep the refresh promise inside the result so the queue releases before the request settles.
    const { token } = await this.withSession(async () => {
      if (this.refreshing) return { token: this.refreshing };
      const stored = await this.load();
      if (!stored.clientId || !stored.accessToken || !stored.refreshToken) throw new ModelPortError('no_permission', CHATGPT_SIGN_IN_REQUIRED);
      if (stored.expiresAt !== undefined && stored.expiresAt - REFRESH_MARGIN_MS > Date.now()) return { token: stored.accessToken };
      const refresh = this.refresh(stored, this.sessionVersion).finally(() => {
        if (this.refreshing === refresh) this.refreshing = undefined;
      });
      this.refreshing = refresh;
      return { token: refresh };
    });
    return token;
  }

  /**
   * The stored sign-in when it still yields an access token (refreshed when due), else `undefined`;
   * it never opens the browser.
   * @returns The account's email, when the sign-in stored one.
   * @throws {@link ModelPortError} `provider_error` when a due refresh fails for another reason
   * than an ended sign-in.
   */
  async storedSession(): Promise<{ readonly email?: string } | undefined> {
    try {
      await this.accessToken();
    } catch (error) {
      if (error instanceof ModelPortError && error.code === 'no_permission') return undefined;
      throw error;
    }
    const { email, accessToken } = await this.withSession(() => this.load());
    if (!accessToken) return undefined;
    return email ? { email } : {};
  }

  /**
   * Forgets the tokens and the email; the host id, the issued client id and its account stay, as a
   * later sign-in needs them.
   */
  private async clearTokens({ hostId, clientId, sub }: Stored): Promise<void> {
    await this.save({ hostId, ...(clientId ? { clientId } : {}), ...(sub ? { sub } : {}) });
  }

  /**
   * Signs out: the stored tokens are deleted, so no entry can use the account until a new sign-in.
   */
  async signOut(): Promise<void> {
    await this.withSession(async () => {
      await this.clearTokens(await this.load());
      this.advanceSession();
    });
    this.logger.info('ChatGPT sign-out: the stored tokens were cleared');
  }

  private commitRefresh(version: number, commit: () => Promise<void>): Promise<void> {
    return this.withSession(async () => {
      if (version !== this.sessionVersion) throw new ModelPortError('no_permission', CHATGPT_SIGN_IN_REQUIRED);
      await commit();
    });
  }

  private async refresh(stored: Stored, version: number): Promise<string> {
    if (!stored.clientId || !stored.refreshToken) throw new ModelPortError('no_permission', CHATGPT_SIGN_IN_REQUIRED);
    const client: oauth.Client = { client_id: stored.clientId };
    let tokens: z.infer<typeof TokenResponseSchema>;
    try {
      const response = await oauth.refreshTokenGrantRequest(AS, client, oauth.None(), stored.refreshToken, TOKEN_OPTIONS);
      if (!response.ok) {
        const code = await tokenErrorCode(response);
        this.logger.error(`ChatGPT token refresh failed — provider=openai step=refresh status=${response.status} code=${code}`, new Error(`HTTP ${response.status}`));
        if (TERMINAL_REFRESH_ERRORS.has(code)) {
          await this.commitRefresh(version, () => this.clearTokens(stored));
          this.logger.info('ChatGPT sign-in expired; the stored tokens were cleared');
          throw new ModelPortError('no_permission', CHATGPT_SIGN_IN_REQUIRED);
        }
        throw new ModelPortError('provider_error', `The ChatGPT sign-in could not be refreshed (${code}).`);
      }
      tokens = TokenResponseSchema.parse(await oauth.processRefreshTokenResponse(AS, client, response));
    } catch (error) {
      if (error instanceof ModelPortError) throw error;
      const message = sanitizeProviderError(errorMessage(error));
      this.logger.error('ChatGPT token refresh failed — provider=openai step=refresh', error);
      throw new ModelPortError('provider_error', `The ChatGPT sign-in could not be refreshed (${message}).`);
    }
    // The refresh token rotated: it is stored before anything else uses the new access token.
    await this.commitRefresh(version, () => this.save({
      ...stored, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: Date.now() + tokens.expires_in * 1000,
    }));
    this.logger.info('ChatGPT access token refreshed');
    this.logger.debug(`ChatGPT access token valid for ${tokens.expires_in} s`);
    return tokens.access_token;
  }
}

const instances = new WeakMap<object, ChatgptSignIn>();

/**
 * The one {@link ChatgptSignIn} of a SecretStorage, so refreshes of a rotating token never overlap.
 */
export function chatgptSignIn(secrets: SecretStore, logger: Logger): ChatgptSignIn {
  let instance = instances.get(secrets);
  if (!instance) instances.set(secrets, instance = new ChatgptSignIn(secrets, logger));
  return instance;
}
