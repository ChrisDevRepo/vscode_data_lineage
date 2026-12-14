import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/utils/log';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * A named Anthropic entry sends adaptive thinking and the effort level only where the Models API
 * says the model takes them; otherwise it sends neither and the port logs one warning. The lookup
 * is made once per model. Offline: a stubbed `fetch` answers the lookup and the request.
 */
const support = (supported: boolean) => ({ supported });
const capabilities = (adaptive: boolean, effort: boolean, levels: string[] = ['low', 'medium', 'high']) => ({
  thinking: { supported: adaptive, types: { adaptive: support(adaptive) } },
  effort: { supported: effort, ...Object.fromEntries(['low', 'medium', 'high', 'max'].map((level) => [level, support(effort && levels.includes(level))])), xhigh: null },
});
const entryOf = (model: string, effort?: string) => ({
  id: 'an', name: 'An', provider: 'anthropic', model, maxInputTokens: 1000, maxOutputTokens: 100, ...(effort ? { effort } : {}),
});

/** The lookup and request counts, the request one turn sent, and the port's warnings. */
async function turn(model: string, lookup: () => Response, effort?: string) {
  const calls = { lookups: 0 };
  let sent: { body: Record<string, any>; beta: string | null } | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { method?: string; body?: string; headers?: HeadersInit }) => {
    if (init?.method === 'GET') {
      calls.lookups += 1;
      expect(String(url)).toContain(`/v1/models/${model}`);
      return lookup();
    }
    sent = { body: JSON.parse(init?.body ?? '{}'), beta: new Headers(init?.headers).get('anthropic-beta') };
    return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }, { status: 400 });
  }));
  const warnings: string[] = [];
  const logger = Logger.create({ info() {}, debug() {}, warn: (line) => warnings.push(line), error() {}, show() {} }, 'AI');
  const port = await createConfiguredModelPort(
    { provider: 'api-key', environment: 'node', models: [entryOf(model, effort)], secrets: { get: async () => 'key' } },
    { entryId: 'an', budget: shippedTurnBudget(1000), logger },
  );
  await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
  return { ...calls, body: sent!.body, beta: sent!.beta, warnings };
}

const info = (model: string, caps: unknown) => () => Response.json({ id: model, type: 'model', display_name: model, created_at: '2026-01-01T00:00:00Z', capabilities: caps });

afterEach(() => vi.unstubAllGlobals());

describe('named Anthropic thinking level from the Models API', () => {
  it.each([
    ['adaptive thinking and effort (4.6 and later)', 'claude-a', capabilities(true, true), true, true],
    ['effort without adaptive thinking (Opus 4.5)', 'claude-b', capabilities(false, true), false, true],
    ['neither (Haiku and Sonnet 4.5)', 'claude-c', capabilities(false, false), false, false],
  ])('%s', async (_name, model, caps, thinking, effort) => {
    const sent = await turn(model, info(model, caps));
    expect(sent.body.thinking !== undefined).toBe(thinking);
    expect(sent.beta !== null).toBe(thinking);
    expect(sent.body.output_config?.effort).toBe(effort ? 'medium' : undefined);
    expect(sent.warnings).toHaveLength(effort ? 0 : 1);
    if (!effort) expect(sent.warnings[0]).toContain(`entry=an model=${model}`);
  });

  it('leaves out a level the model does not list, keeping adaptive thinking, with one warning', async () => {
    const sent = await turn('claude-d', info('claude-d', capabilities(true, true, ['low'])), 'high');
    expect(sent.body.thinking).toMatchObject({ type: 'adaptive' });
    expect(sent.body.output_config?.effort).toBeUndefined();
    expect(sent.warnings).toHaveLength(1);
  });

  it.each([
    ['reports no capabilities', 'claude-e', info('claude-e', null)],
    ['fails the lookup', 'claude-f', () => Response.json({ type: 'error', error: { type: 'not_found_error', message: 'no' } }, { status: 404 })],
  ])('sends neither when the Models API %s, with one warning', async (_name, model, lookup) => {
    const sent = await turn(model, lookup);
    expect(sent.body.thinking).toBeUndefined();
    expect(sent.body.output_config?.effort).toBeUndefined();
    expect(sent.warnings).toHaveLength(1);
  });

  it('looks a model up once, then again after a failed lookup', async () => {
    const model = 'claude-g';
    const first = await turn(model, info(model, capabilities(true, true)));
    const second = await turn(model, info(model, capabilities(true, true)));
    expect([first.lookups, second.lookups]).toEqual([1, 0]);
    const failed = await turn('claude-h', () => Response.json({ type: 'error', error: { type: 'api_error', message: 'x' } }, { status: 500 }));
    const retried = await turn('claude-h', info('claude-h', capabilities(true, true)));
    expect([failed.lookups, retried.lookups, retried.body.output_config?.effort]).toEqual([1, 1, 'medium']);
  });

  it('gives up a lookup that does not answer in time: neither sent, one warning, only the status logged', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: { method?: string; body?: string; signal?: AbortSignal }) => (init?.method === 'GET'
        ? new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
        : Promise.resolve(Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }, { status: 400 })))));
      const lines: string[] = [];
      const logger = Logger.create({ info() {}, debug: (line) => lines.push(line), warn: (line) => lines.push(`warn ${line}`), error() {}, show() {} }, 'AI');
      const pending = createConfiguredModelPort(
        { provider: 'api-key', environment: 'node', models: [entryOf('claude-slow')], secrets: { get: async () => 'key' } },
        { entryId: 'an', budget: shippedTurnBudget(1000), logger },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const port = await pending;
      await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
      expect(lines.filter((line) => line.startsWith('warn '))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('lookup failed'))).toEqual(['[AI] model-capabilities lookup failed model=claude-slow status=timeout']);
    } finally {
      vi.useRealTimers();
    }
  });
});
