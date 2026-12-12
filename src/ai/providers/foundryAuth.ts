import { z } from 'zod';
import type { NamedModelEntry } from './modelEntries';

/** Microsoft Foundry v1 inference audience. The host's Microsoft identity broker owns consent. */
const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

/** Allow only a public Azure resource root for interactive delegated access. */
export function isFoundryEndpoint(url: string): boolean {
  return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:openai\.azure|services\.ai\.azure)\.com\/?$/i.test(url);
}

export interface FoundryAuthEvent {
  readonly stage: 'connect' | 'save' | 'acquire' | 'renew' | 'disconnect' | 'inference';
  readonly outcome: 'success' | 'denied' | 'failed';
  readonly durationMs: number;
  readonly status?: 401 | 403;
}

export type FoundryAuthObserver = (event: FoundryAuthEvent) => void;

export function foundryEvent(
  observe: FoundryAuthObserver | undefined, stage: FoundryAuthEvent['stage'],
  outcome: FoundryAuthEvent['outcome'], started: number, status?: 401 | 403,
): void {
  try {
    observe?.({ stage, outcome, durationMs: Math.round(performance.now() - started), ...(status === 401 || status === 403 ? { status } : {}) });
  } catch { /* Diagnostics cannot change authentication. */ }
}

/** An approved Azure resource and deployment with a current token per request. */
export interface AzureCredential {
  readonly resource: string;
  readonly deployment: string;
  readonly getToken: () => Promise<string>;
  readonly observe?: FoundryAuthObserver;
}

/** Resolve a fresh credential for each SDK request without forwarding broker errors. */
export function foundryTokenProvider(binding: AzureCredential) {
  let stage: 'acquire' | 'renew' = 'acquire';
  return async () => {
    const started = performance.now();
    const operation = stage;
    try {
      const token = await binding.getToken();
      if (typeof token === 'string' && /^[!-~]+$/.test(token)) {
        stage = 'renew';
        foundryEvent(binding.observe, operation, 'success', started);
        return token;
      }
    } catch { /* A cancelled or revoked credential is unavailable. */ }
    foundryEvent(binding.observe, operation, 'denied', started);
    throw new Error('Azure credential unavailable.');
  };
}

const Binding = z.object({
  accountId: z.string().regex(/\S/),
  resource: z.string().refine(isFoundryEndpoint),
  deployment: z.string().regex(/\S/),
}).strict();
type Binding = z.infer<typeof Binding>;

/** All operations are scoped by the host to the current viewer. Only connect may prompt. */
export interface FoundryAuthHost {
  authorize(scope: string): Promise<string>;
  acquire(scope: string, accountId: string): Promise<{ accountId: string; accessToken: string; expiresAtMs?: number }>;
  read(id: string): PromiseLike<unknown>;
  write(id: string, binding: Binding): PromiseLike<void>;
  remove(id: string): PromiseLike<void>;
  observe?: FoundryAuthObserver;
}

/** A pending connection can be tested before the host saves it. No token is persisted. */
export function createFoundrySignIn(host: FoundryAuthHost) {
  const denied = () => new Error('Microsoft sign-in unavailable. Reconnect the Azure AI Foundry model.');
  const target = (entry: NamedModelEntry) => {
    if (entry.provider !== 'azure' || entry.auth !== 'sign-in' || !entry.url || !isFoundryEndpoint(entry.url)) throw denied();
    return { resource: new URL(entry.url).origin, deployment: entry.model };
  };
  async function read(id: string, { resource, deployment }: ReturnType<typeof target>): Promise<Binding> {
    const saved = Binding.parse(await host.read(id));
    if (saved.resource !== resource || saved.deployment !== deployment) throw denied();
    return saved;
  }
  function bind(id: string, saved: Binding, pending = false) {
    const { accountId, resource, deployment } = saved;
    const credential: AzureCredential = {
      resource, deployment, observe: host.observe,
      async getToken() {
        try {
          const current = await host.acquire(FOUNDRY_SCOPE, accountId);
          // Check after renewal so a disconnect during the broker call wins.
          if (!pending && (await read(id, saved)).accountId !== accountId) throw denied();
          if (current.accountId !== accountId || (current.expiresAtMs !== undefined
            && (!Number.isFinite(current.expiresAtMs) || current.expiresAtMs <= Date.now()))) throw denied();
          return current.accessToken;
        } catch { throw denied(); }
      },
    };
    return {
      credential,
      async save() {
        if (!pending) throw denied();
        pending = false;
        const started = performance.now();
        try { await host.write(id, saved); }
        catch {
          foundryEvent(host.observe, 'save', 'failed', started);
          throw denied();
        }
        foundryEvent(host.observe, 'save', 'success', started);
      },
    };
  }
  return {
    async connect(entry: NamedModelEntry) {
      const started = performance.now();
      try {
        const deployment = target(entry);
        const binding = Binding.parse({ ...deployment, accountId: await host.authorize(FOUNDRY_SCOPE) });
        foundryEvent(host.observe, 'connect', 'success', started);
        return bind(entry.id, binding, true);
      } catch {
        foundryEvent(host.observe, 'connect', 'denied', started);
        throw denied();
      }
    },
    async credential(entry: NamedModelEntry) {
      const started = performance.now();
      try { return bind(entry.id, await read(entry.id, target(entry))).credential; }
      catch {
        foundryEvent(host.observe, 'acquire', 'denied', started);
        throw denied();
      }
    },
    async disconnect(id: string) {
      const started = performance.now();
      try { await host.remove(id); }
      catch {
        foundryEvent(host.observe, 'disconnect', 'failed', started);
        throw new Error('Could not disconnect the Azure AI Foundry model.');
      }
      foundryEvent(host.observe, 'disconnect', 'success', started);
    },
  };
}
