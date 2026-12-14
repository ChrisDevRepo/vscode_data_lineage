import { z } from 'zod';
import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/utils/log';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { asksStream } from '../../harness/providerReply';
import { shippedTurnBudget } from '../../harness/turnBudget';
import type { WireRecord } from '../../../src/ai/observability/wireLog';

/**
 * Pins prompt caching on the named Anthropic lane: the request carries no top-level `cache_control`
 * (automatic caching would write a tail no later hop reads) and marks the system block as the one
 * breakpoint, and the reply's `cache_read_input_tokens` reach the usage line as cached tokens and
 * its `cache_creation_input_tokens` as cache-write tokens. Anthropic itemizes no thinking tokens
 * (they sit inside `output_tokens`), so no reasoning count is reported.
 */
const entry = { id: 'claude', name: 'Claude', provider: 'anthropic', model: 'claude-haiku-4-5', maxOutputTokens: 1024 } as NamedModelEntry;

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
// The reply as the request asked for it: a stream gets the events, any other call the message.
const message = { id: 'msg_1', type: 'message', role: 'assistant', model: entry.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null };
const usage = { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 700, cache_creation_input_tokens: 300 };
const reply = (streamed: boolean) => streamed ? new Response([
  sse('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: entry.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 700, cache_creation_input_tokens: 300 } } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
  sse('message_stop', { type: 'message_stop' }),
].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }) : Response.json({ ...message, usage });

afterEach(() => vi.unstubAllGlobals());

describe('named Anthropic prompt caching', () => {
  it.each([false, true])('sends no top-level cache_control and reports cache reads and writes (streamed: %s)', async (streamed) => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
      return reply(asksStream(init));
    }));
    const lines: string[] = [];
    const records: WireRecord[] = [];
    const port = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0), wireLog: (record) => records.push(record), logger: Logger.create({ info() {}, debug: (line) => lines.push(line), warn() {}, error() {}, show() {} }, 'AI') }, { environment: 'node' });
    const result = await port.generateToolTurn({ system: 'Stable system instruction.', messages: [new HumanMessage('Analyze.')], tools: [], phase: 'test', ...(streamed ? { onTextDelta: () => undefined } : {}) });
    expect(result.status).toBe('completed');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.stream).toBe(streamed);
    expect(bodies[0]).not.toHaveProperty('cache_control');
    expect(bodies[0]!.system).toEqual([{ type: 'text', text: 'Stable system instruction.', cache_control: { type: 'ephemeral' } }]);
    expect(lines.find((line) => line.startsWith('[AI] usage'))).toContain('cached_tokens=700 cache_write_tokens=300');
    const usageRecord = records.find((record) => record.type === 'generation')?.usage;
    expect(usageRecord).toMatchObject({ cachedTokens: 700, cacheWriteTokens: 300 });
    expect(usageRecord).not.toHaveProperty('reasoningTokens');
  });

  it('marks the system block as a breakpoint, so hops with one tools and system prefix share a cache entry', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
      return reply(asksStream(init));
    }));
    const port = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0) }, { environment: 'node' });
    const tools = [{ name: 'lineage_submit_findings', description: 'Submits findings.', inputSchema: z.object({ text: z.string() }) }];
    const system = 'Stable system instruction.';
    for (const hop of ['first hop', 'second hop, other content']) {
      await port.generateToolTurn({ system, messages: [new HumanMessage('Analyze.'), new HumanMessage(hop)], tools, phase: 'test' });
    }
    const [first, second] = bodies;
    // Anthropic caches tools, then system, then messages up to a breakpoint.
    expect(first!.system).toEqual([{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]);
    expect({ tools: second!.tools, system: second!.system }).toEqual({ tools: first!.tools, system: first!.system });
    expect(JSON.stringify(second!.messages)).not.toBe(JSON.stringify(first!.messages));
  });
});
