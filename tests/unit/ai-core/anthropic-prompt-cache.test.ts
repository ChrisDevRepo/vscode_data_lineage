import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { calibrateTurnBudget } from '../../../src/ai/support/tokenBudget';

/**
 * Pins prompt caching on the named Anthropic lane: the request carries the library's `cache_control`
 * call option as Anthropic's top-level `cache_control` parameter (automatic caching of the static
 * system and tools prefix), and the reply's `cache_read_input_tokens` reach the usage line as cached
 * tokens.
 */
const entry = { id: 'claude', name: 'Claude', provider: 'anthropic', model: 'claude-haiku-4-5', maxOutputTokens: 1024 } as NamedModelEntry;

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const reply = () => new Response([
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: entry.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 } } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
  sse('message_stop', { type: 'message_stop' }),
].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

afterEach(() => vi.unstubAllGlobals());

describe('named Anthropic prompt caching', () => {
  it('sends the top-level cache_control and reports cache reads as cached tokens', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
      return reply();
    }));
    const lines: string[] = [];
    const port = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, undefined, { budget: calibrateTurnBudget(0), debugLog: (line) => lines.push(line) });
    const result = await port.generateToolTurn({ messages: [], tools: [], phase: 'test' });
    expect(result.status).toBe('completed');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(lines.find((line) => line.startsWith('[AI] usage'))).toContain('cached_tokens=700');
  });
});
