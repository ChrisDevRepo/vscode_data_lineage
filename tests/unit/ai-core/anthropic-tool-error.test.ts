import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatAnthropic } from '@langchain/anthropic';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { modelToolResultMessage } from '../../../src/ai/model/modelPort';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * Pins that a rejected tool call reaches Anthropic as a `tool_result` with `is_error: true`
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls), next to the
 * results of the calls that ran, in call order. The guard test fails once `@langchain/anthropic`
 * sends `is_error` for a status-error `ToolMessage` itself: then delete `asNativeToolError`.
 */
const entry = { id: 'claude', name: 'Claude', provider: 'anthropic', model: 'claude-haiku-4-5', maxOutputTokens: 1024 } as NamedModelEntry;
const message = { id: 'msg_1', type: 'message', role: 'assistant', model: entry.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };

const calls = new AIMessage({ content: '', tool_calls: [
  { id: 'toolu_1', name: 'read', args: {} },
  { id: 'toolu_2', name: 'commit', args: {} },
  { id: 'toolu_3', name: 'read', args: {} },
] });

afterEach(() => vi.unstubAllGlobals());

describe('Anthropic rejected tool call', () => {
  it('is sent as a tool_result with is_error, in order with the successful results', async () => {
    const bodies: { messages: { role: string; content: unknown }[] }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
      return Response.json(message);
    }));
    const port = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0) }, { environment: 'node' });
    const result = await port.generateToolTurn({
      messages: [
        new HumanMessage('go'),
        calls,
        modelToolResultMessage('toolu_1', 'read', 'rows', 'success'),
        modelToolResultMessage('toolu_2', 'commit', 'rejected: no', 'error'),
        modelToolResultMessage('toolu_3', 'read', 'more rows', 'success'),
      ],
      tools: [],
      phase: 'test',
    });
    expect(result.status).toBe('completed');
    expect(bodies[0]!.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'rows' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: 'rejected: no', is_error: true },
        { type: 'tool_result', tool_use_id: 'toolu_3', content: 'more rows' },
      ],
    });
  });

  it('guard: the library alone still drops ToolMessage status error', async () => {
    const bodies: { messages: { content: { is_error?: boolean }[] }[] }[] = [];
    const model = new ChatAnthropic({
      model: entry.model,
      apiKey: 'test-key',
      maxRetries: 0,
      clientOptions: { fetch: async (_url: RequestInfo | URL, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body ?? '{}'))); return Response.json(message); } },
    });
    await model.invoke([
      new HumanMessage('go'),
      new AIMessage({ content: '', tool_calls: [{ id: 'toolu_1', name: 'commit', args: {} }] }),
      new ToolMessage({ tool_call_id: 'toolu_1', content: 'rejected: no', status: 'error' }),
    ]);
    expect(bodies[0]!.messages.at(-1)!.content[0]).not.toHaveProperty('is_error');
  });
});
