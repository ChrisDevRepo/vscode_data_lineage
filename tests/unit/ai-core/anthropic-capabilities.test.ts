import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/utils/log';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { hostedFetch } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * A named Anthropic entry sends adaptive thinking and the effort level only where the Models API
 * says the model takes them; otherwise it sends neither and the port logs one warning. The lookup
 * is made once per model. Offline: a stubbed `fetch` answers the lookup and the request, or, for a
 * host-supplied transport, the transport does and no `fetch` is made.
 */
const support = (supported: boolean) => ({ supported });
const capabilities = (adaptive: boolean, effort: boolean, levels: string[] = ['low', 'medium', 'high']) => ({
  thinking: { supported: adaptive, types: { adaptive: support(adaptive) } },
  effort: { supported: effort, ...Object.fromEntries(['low', 'medium', 'high', 'max'].map((level) => [level, support(effort && levels.includes(level))])), xhigh: null },
});
const entryOf = (model: string, effort?: string) => ({
  id: 'an', name: 'An', provider: 'anthropic', model, maxInputTokens: 1000, maxOutputTokens: 100, ...(effort ? { effort } : {}),
});

type Answer = (route: 'lookup' | 'request', init?: { body?: string; headers?: HeadersInit; signal?: AbortSignal }) => Response | Promise<Response>;
type Mode = 'api key' | 'host fetch';
const MODES: Mode[] = ['api key', 'host fetch'];

/** Wires the own-key or the host route to `answer`; `direct` is any `fetch` bypassing the host. */
function transport(mode: Mode, model: string, answer: Answer) {
  const lookups = { count: 0 };
  const count = (route: 'lookup' | 'request', init?: Parameters<Answer>[1]) => {
    if (route === 'lookup') lookups.count += 1;
    return answer(route, init);
  };
  const direct = vi.fn();
  if (mode === 'api key') {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { method?: string; body?: string; headers?: HeadersInit; signal?: AbortSignal }) => {
      if (init?.method === 'GET') expect(String(url)).toContain(`/v1/models/${model}`);
      return count(init?.method === 'GET' ? 'lookup' : 'request', init);
    }));
    return { lookups, direct, sources: { environment: 'node' as const, secrets: { get: async () => 'key' } } };
  }
  vi.stubGlobal('fetch', direct);
  const hostFetch = async (_entry: unknown, request: Request) => {
    expect(request.headers.get('authorization') ?? request.headers.get('x-api-key')).toBeFalsy();
    return count(request.method === 'GET' ? 'lookup' : 'request', {
      body: await request.text(), headers: request.headers, signal: request.signal,
    });
  };
  return { lookups, direct, sources: { environment: 'browser' as const, hostFetch } };
}

/** The lookup count, the request one turn sent, and the port's warnings. */
async function turn(mode: Mode, model: string, lookup: Answer, effort?: string) {
  const sentBy: { body?: Record<string, any>; beta?: boolean } = {};
  const wired = transport(mode, model, (route, init) => {
    if (route === 'lookup') return lookup('lookup', init);
    sentBy.body = JSON.parse(init?.body ?? '{}');
    sentBy.beta = new Headers(init?.headers).get('anthropic-beta') !== null;
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }, { status: 400 });
  });
  const warnings: string[] = [];
  const logger = Logger.create({ info() {}, debug() {}, warn: (line) => warnings.push(line), error() {}, show() {} }, 'AI');
  const port = await createConfiguredModelPort(
    { provider: 'api-key', models: [entryOf(model, effort)], ...wired.sources },
    { entryId: 'an', budget: shippedTurnBudget(1000), logger },
  );
  await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
  if (mode === 'host fetch') expect(wired.direct).not.toHaveBeenCalled();
  return { lookups: wired.lookups.count, body: sentBy.body!, beta: sentBy.beta, warnings };
}

const info = (model: string, caps: unknown): Answer => () => Response.json({ id: model, type: 'model', display_name: model, created_at: '2026-01-01T00:00:00Z', capabilities: caps });

afterEach(() => vi.unstubAllGlobals());

describe.each(MODES)('named Anthropic thinking level from the Models API, through the %s', (mode) => {
  // The session cache is per model id, so each mode looks up its own models.
  const id = (name: string) => `${name}-${mode === 'api key' ? 'key' : 'host'}`;

  it.each([
    ['adaptive thinking and effort (4.6 and later)', 'claude-a', capabilities(true, true), true, true],
    ['effort without adaptive thinking (Opus 4.5)', 'claude-b', capabilities(false, true), false, true],
    ['neither (Haiku and Sonnet 4.5)', 'claude-c', capabilities(false, false), false, false],
  ])('%s', async (_name, name, caps, thinking, effort) => {
    const model = id(name);
    const sent = await turn(mode, model, info(model, caps));
    expect(sent.body.thinking !== undefined).toBe(thinking);
    expect(sent.beta).toBe(thinking);
    expect(sent.body.output_config?.effort).toBe(effort ? 'medium' : undefined);
    expect(sent.warnings).toHaveLength(effort ? 0 : 1);
    if (!effort) expect(sent.warnings[0]).toContain(`entry=an model=${model}`);
  });

  it('leaves out a level the model does not list, keeping adaptive thinking, with one warning', async () => {
    const model = id('claude-d');
    const sent = await turn(mode, model, info(model, capabilities(true, true, ['low'])), 'high');
    expect(sent.body.thinking).toMatchObject({ type: 'adaptive' });
    expect(sent.body.output_config?.effort).toBeUndefined();
    expect(sent.warnings).toHaveLength(1);
  });

  it.each([
    ['reports no capabilities', 'claude-e', (model: string) => info(model, null)],
    ['fails the lookup', 'claude-f', () => () => Response.json({ type: 'error', error: { type: 'not_found_error', message: 'no' } }, { status: 404 })],
  ])('sends neither when the Models API %s, with one warning', async (_name, name, lookup) => {
    const model = id(name);
    const sent = await turn(mode, model, lookup(model));
    expect(sent.body.thinking).toBeUndefined();
    expect(sent.body.output_config?.effort).toBeUndefined();
    expect(sent.warnings).toHaveLength(1);
  });

  it('looks a model up once, then again after a failed lookup', async () => {
    const model = id('claude-g');
    const first = await turn(mode, model, info(model, capabilities(true, true)));
    const second = await turn(mode, model, info(model, capabilities(true, true)));
    expect([first.lookups, second.lookups]).toEqual([1, 0]);
    const failedModel = id('claude-h');
    const failed = await turn(mode, failedModel, () => Response.json({ type: 'error', error: { type: 'api_error', message: 'x' } }, { status: 500 }));
    const retried = await turn(mode, failedModel, info(failedModel, capabilities(true, true)));
    expect([failed.lookups, retried.lookups, retried.body.output_config?.effort]).toEqual([1, 1, 'medium']);
  });

  it('gives up a lookup that does not answer in time: neither sent, one warning, only the status logged', async () => {
    vi.useFakeTimers();
    try {
      const model = id('claude-slow');
      const wired = transport(mode, model, (route, init) => (route === 'lookup'
        ? new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
        : Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }, { status: 400 })));
      const lines: string[] = [];
      const logger = Logger.create({ info() {}, debug: (line) => lines.push(line), warn: (line) => lines.push(`warn ${line}`), error() {}, show() {} }, 'AI');
      const pending = createConfiguredModelPort(
        { provider: 'api-key', models: [entryOf(model)], ...wired.sources },
        { entryId: 'an', budget: shippedTurnBudget(1000), logger },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const port = await pending;
      await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
      expect(lines.filter((line) => line.startsWith('warn '))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('lookup failed'))).toEqual([`[AI] model-capabilities lookup failed model=${model} status=timeout`]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('host-routed requests', () => {
  const ANTHROPIC = 'https://api.anthropic.com';
  it.each([
    ['POST', `${ANTHROPIC}/v1/messages`, true],
    ['GET', `${ANTHROPIC}/v1/models/claude-host-c`, true],
    ['GET', `${ANTHROPIC}/v1/models/claude-other`, false],
    ['GET', `${ANTHROPIC}/v1/models`, false],
    ['POST', `${ANTHROPIC}/v1/messages/batches`, false],
    ['GET', `${ANTHROPIC}/v1/messages`, false],
    ['POST', 'https://other.example.test/v1/messages', false],
  ])('%s %s reaches the host: %s', async (method, url, allowed) => {
    const send = vi.fn(async () => Response.json({}));
    const fetchTo = hostedFetch({ ...entryOf('claude-host-c'), provider: 'anthropic' } as NamedModelEntry, send, ANTHROPIC);
    const result = fetchTo(url, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
    if (allowed) await result; else await expect(result).rejects.toThrow('Unexpected request');
    expect(send).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
});
