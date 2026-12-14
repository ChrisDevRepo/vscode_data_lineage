import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { asksStream, replyTo } from '../../harness/providerReply';

/**
 * Pins the `prompt_cache_key` the OpenAI and Azure Responses requests carry: one key per prefix
 * (phase, system text and served tool names), so a prefix shared across hops and runs keeps one
 * cache group, and a different prefix gets its own. Anthropic sends none. Offline: a stubbed
 * `fetch` answers.
 */
const ENTRIES = {
  azure: { id: 'az', name: 'Az', provider: 'azure', model: 'gpt-x', url: 'https://example.openai.azure.com', maxOutputTokens: 100 },
  openai: { id: 'oa', name: 'Oa', provider: 'openai', model: 'gpt-x', maxOutputTokens: 100 },
  anthropic: { id: 'an', name: 'An', provider: 'anthropic', model: 'claude-haiku-4-5', maxOutputTokens: 100 },
} as unknown as Record<'azure' | 'openai' | 'anthropic', NamedModelEntry>;

type Body = Record<string, unknown>;
const tool = (name: string) => ({ name, description: `Runs ${name}.`, inputSchema: z.object({ id: z.string() }) });
const submit = tool('lineage_submit_findings');
const prune = tool('lineage_prune_current');

const responsesReply = (streamed: boolean) => {
  const part = { type: 'output_text', text: 'ok', annotations: [] };
  const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [part] };
  return replyTo(streamed, [
    { type: 'response.created', response: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
  ]);
};

/** The `prompt_cache_key` of each request the stubbed endpoint received for `turns`. */
async function keysOf(provider: keyof typeof ENTRIES, turns: readonly { system: string; phase: string; tools: ReturnType<typeof tool>[]; hop: string }[]) {
  const bodies: Body[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? '{}'));
    return provider === 'anthropic' ? Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 3 } }) : responsesReply(asksStream(init));
  }));
  const port = createNamedModelPort(ENTRIES[provider], { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0) }, { environment: 'node' });
  for (const { system, phase, tools, hop } of turns) {
    await port.generateToolTurn({ system, messages: [new HumanMessage(hop)], tools, phase });
  }
  return bodies.map((body) => body.prompt_cache_key);
}

const base = { system: 'Stable system instruction.', phase: 'active', tools: [submit] };

afterEach(() => vi.unstubAllGlobals());

describe.each(['openai', 'azure'] as const)('named %s prompt_cache_key', (provider) => {
  it('is present and the same for hops of one prefix, whatever the messages', async () => {
    const [first, second] = await keysOf(provider, [{ ...base, hop: 'first hop' }, { ...base, hop: 'second hop, other content' }]);
    expect(first).toEqual(expect.any(String));
    expect(first).not.toBe('');
    expect(second).toBe(first);
  });

  it.each([
    ['tool set', { tools: [submit, prune] }],
    ['system text', { system: 'Another system instruction.' }],
    ['phase', { phase: 'sm_entry' }],
  ])('differs when the %s differs', async (_name, change) => {
    const [first, other] = await keysOf(provider, [{ ...base, hop: 'go' }, { ...base, ...change, hop: 'go' }]);
    expect(first).toEqual(expect.any(String));
    expect(other).toEqual(expect.any(String));
    expect(other).not.toBe(first);
  });
});

describe('named anthropic prompt_cache_key', () => {
  it('sends none', async () => {
    expect(await keysOf('anthropic', [{ ...base, hop: 'go' }])).toEqual([undefined]);
  });
});
