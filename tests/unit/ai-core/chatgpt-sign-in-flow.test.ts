/**
 * The ChatGPT sign-in against a faked OpenAI authorization server: the browser callback, the token
 * exchange with the id token's signature, and the refresh with the two shapes a token error takes.
 */
import { createSign, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatgptSignIn } from '../../../src/host-vscode/chatgptSignIn';
import type { Logger } from '../../../src/utils/log';

const browser = vi.hoisted(() => ({ opened: (_url: string) => {} }));
vi.mock('vscode', () => ({
  Uri: { parse: (value: string) => value },
  env: { openExternal: async (url: string) => { browser.opened(url); return true; } },
}));

const ISSUER = 'https://auth.openai.com';
const CLIENT = 'oaiapp_test';
const realFetch = globalThis.fetch;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] };

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function idToken(claims: object): string {
  const signing = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${signing}.${createSign('RSA-SHA256').update(signing).sign(privateKey).toString('base64url')}`;
}

/** The token endpoint's answers in order, the requests it received, and the stored session. */
let tokenAnswers: (() => Response)[];
let tokenRequests: URLSearchParams[];
let saved: Record<string, string>;

beforeEach(() => {
  tokenAnswers = [];
  tokenRequests = [];
  saved = {};
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    if (url.href === `${ISSUER}/.well-known/openid-configuration`) return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
    if (url.href === `${ISSUER}/.well-known/jwks.json`) return json(JWKS);
    if (url.href === `${ISSUER}/api/accounts/oauth/token`) {
      tokenRequests.push(new URLSearchParams(String(init?.body)));
      return tokenAnswers.shift()!();
    }
    throw new Error(`unexpected request ${url.href}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

function newSignIn(session?: object) {
  if (session) saved.s = JSON.stringify(session);
  const secrets = { get: async () => saved.s, store: async (_key: string, value: string) => { saved.s = value; }, delete: async () => {} };
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Logger;
  return new ChatgptSignIn(secrets, logger);
}

/** Answers the opened browser like the provider: the callback with the request's own state. */
function browserCallsBack(extra: Record<string, string> = {}): { nonce: () => string } {
  let nonce = '';
  browser.opened = (url) => {
    const authorize = new URL(url);
    nonce = authorize.searchParams.get('nonce')!;
    const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
    redirect.search = new URLSearchParams({ code: 'the-code', state: authorize.searchParams.get('state')!, client_id: CLIENT, ...extra }).toString();
    setTimeout(() => void realFetch(redirect), 0);
  };
  return { nonce: () => nonce };
}

const tokens = (id: string) => ({ access_token: 'access-1', refresh_token: 'refresh-1', id_token: id, token_type: 'Bearer', expires_in: 3600, scope: 'openid chatgpt.tokens.use.direct' });
const claimsOf = (nonce: string, over: object = {}) => ({
  iss: ISSUER, sub: 'user-1', aud: CLIENT, iat: 1, exp: Math.floor(Date.now() / 1000) + 600, nonce, email: 'a@example.test', ...over,
});

describe('ChatgptSignIn browser sign-in', () => {
  it('exchanges the code with the issued client and stores the validated session', async () => {
    const flow = browserCallsBack();
    tokenAnswers = [() => json(tokens(idToken(claimsOf(flow.nonce()))))];
    await expect(newSignIn().signIn(new AbortController().signal)).resolves.toBe('a@example.test');
    expect(Object.fromEntries(tokenRequests[0]!)).toMatchObject({
      grant_type: 'authorization_code', client_id: CLIENT, code: 'the-code', resource: 'https://api.openai.com/v1',
    });
    expect(tokenRequests[0]!.get('code_verifier')).toBeTruthy();
    expect(JSON.parse(saved.s!)).toMatchObject({ clientId: CLIENT, sub: 'user-1', accessToken: 'access-1', refreshToken: 'refresh-1', email: 'a@example.test' });
  });

  it('refuses an id token whose payload was changed after signing, and stores nothing', async () => {
    const flow = browserCallsBack();
    tokenAnswers = [() => {
      // Every claim check passes; only the signature no longer matches the payload.
      const [header, , signature] = idToken(claimsOf(flow.nonce())).split('.');
      return json(tokens(`${header}.${encode(claimsOf(flow.nonce(), { sub: 'someone-else' }))}.${signature}`));
    }];
    await expect(newSignIn().signIn(new AbortController().signal)).rejects.toThrow('signature');
    expect(saved.s).toBeUndefined();
  });
});

describe('ChatgptSignIn refresh', () => {
  const session = { hostId: 'urn:uuid:h', clientId: CLIENT, sub: 'user-1', accessToken: 'old', refreshToken: 'refresh-0', expiresAt: 0 };

  it('stores the rotated refresh token and returns the new access token', async () => {
    const signIn = newSignIn(session);
    tokenAnswers = [() => json({ access_token: 'access-2', refresh_token: 'refresh-2', token_type: 'Bearer', expires_in: 3600 })];
    await expect(signIn.accessToken()).resolves.toBe('access-2');
    expect(Object.fromEntries(tokenRequests[0]!)).toEqual({
      grant_type: 'refresh_token', refresh_token: 'refresh-0', client_id: CLIENT, resource: 'https://api.openai.com/v1',
    });
    expect(JSON.parse(saved.s!)).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2', clientId: CLIENT });
  });

  it.each([
    ['a string error', { error: 'refresh_token_reused' }],
    ['an object-shaped error', { error: { code: 'refresh_token_reused', message: 'reused' } }],
  ])('clears the tokens and asks for a new sign-in on %s', async (_name, body) => {
    const signIn = newSignIn(session);
    tokenAnswers = [() => json(body, 401)];
    await expect(signIn.accessToken()).rejects.toMatchObject({ code: 'no_permission' });
    expect(JSON.parse(saved.s!)).toEqual({ hostId: 'urn:uuid:h', clientId: CLIENT, sub: 'user-1' });
  });

  it('keeps the tokens when a refresh fails for another reason', async () => {
    const signIn = newSignIn(session);
    tokenAnswers = [() => json({ error: { code: 'server_error' } }, 500)];
    await expect(signIn.accessToken()).rejects.toMatchObject({ code: 'provider_error', message: expect.stringContaining('server_error') });
    expect(JSON.parse(saved.s!)).toEqual(session);
  });
});
