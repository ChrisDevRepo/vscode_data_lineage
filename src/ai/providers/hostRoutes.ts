import type { HostFetch } from '../../ports';
import { isCredentialOption, type ModelEntry, type HostedModelEntry, type HostedCompatibleEntry } from './modelEntries';

export const AZURE_V1_PATH = '/openai/v1';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

export const HOST_ROUTED_ORIGIN = 'https://host.invalid';

/** The base URL as the SDKs join their paths to it. */
export const withoutTrailingSlash = (url: string) => url.replace(/\/+$/, '');

/** Canonical base URL without trailing slash, matching WHATWG `Request.url`. */
export const canonicalBaseUrl = (url: string) => withoutTrailingSlash(new URL(url).href);

// Even a configured provider option must not introduce a transport or conversation override.
const forbiddenOption = /^(?:headers|url|base[_-]?url|endpoint|credentials?|configuration|client[_-]?options|request[_-]?headers|__proto__|constructor|prototype)$/i;

export function hasForbiddenOptionKey(value: object, seen = new WeakSet<object>()): boolean {
  if (seen.has(value)) return false;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (isCredentialOption(key) || forbiddenOption.test(key)) return true;
    if (typeof child === 'object' && child !== null && hasForbiddenOptionKey(child, seen)) return true;
  }
  return false;
}

export function compatiblePath(entry: Pick<HostedCompatibleEntry, 'url'>): string {
  return withoutTrailingSlash(new URL(entry.url).pathname);
}

/** Browser hosts own all headers. Only unambiguous base paths can be joined to their origin. */
export function canHostCompatible(entry: ModelEntry): entry is HostedCompatibleEntry {
  return entry.provider === 'openai-compatible' && !Object.keys(entry.requestHeaders ?? {}).length
    && (entry.requestBody.store === undefined || entry.requestBody.store === false)
    && !hasForbiddenOptionKey(entry.requestBody)
    && /^(?:\/[a-zA-Z0-9._~-]+)*$/.test(compatiblePath(entry));
}

/** The method and full URL pathname the host may receive for the entry. */
export function hostRoutes(entry: HostedModelEntry): readonly string[] {
  switch (entry.provider) {
    case 'openai-compatible': {
      if (!canHostCompatible(entry)) return [];
      const operation = entry.apiType === 'responses' ? 'responses' : 'chat/completions';
      return [`POST ${compatiblePath(entry)}/${operation}`];
    }
    case 'azure': return [`POST ${AZURE_V1_PATH}/responses`];
    case 'openai': return [`POST ${new URL(OPENAI_BASE_URL).pathname}/responses`];
    case 'anthropic': {
      const modelPath = `/v1/models/${encodeURIComponent(entry.model)}`;
      return new URL(modelPath, ANTHROPIC_BASE_URL).pathname === modelPath
        ? ['POST /v1/messages', `GET ${modelPath}`]
        : ['POST /v1/messages'];
    }
  }
}

/**
 * The `fetch` of a client the host sends for: only the entry's provider routes reach it, without
 * credential headers.
 * @internal test seam: the route check is called without a client.
 */
export function hostedFetch(entry: HostedModelEntry, send: HostFetch, baseURL: string): typeof fetch {
  const routes = hostRoutes(entry);
  const canonical = canonicalBaseUrl(baseURL);
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!request.url.startsWith(`${canonical}/`) ||
        !routes.includes(`${request.method} ${request.url.slice(url.origin.length)}`)) {
      throw new Error('Unexpected request.');
    }
    if (entry.provider === 'openai-compatible') {
      return send(entry, new Request(request, { headers: { 'content-type': 'application/json' } }));
    }
    request.headers.delete('authorization');
    request.headers.delete('x-api-key');
    return send(entry, request);
  };
}

/** The client options of a host-routed entry: the host as `fetch`, the endpoint its own. */
export const hostOptions = (entry: HostedModelEntry, send: HostFetch, baseURL: string) => (
  { baseURL, fetch: hostedFetch(entry, send, baseURL), dangerouslyAllowBrowser: true }
);
