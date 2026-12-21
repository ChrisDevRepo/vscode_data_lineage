import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderModelPort, type ProviderChat } from '../../../src/ai/model/providerModelPort';
import { STRUCTURED_OUTPUT_TOOL } from '../../../src/ai/providers/structuredOutput';
import type { Logger } from '../../../src/utils/log';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { scriptedChat } from './helpers/scriptedChat';

/**
 * Pins the success `[AI] usage` line of every generation method: the cache counts are the ones the
 * provider reports (`usage_metadata.input_token_details`), and no local cache estimate is logged.
 */
const usage_metadata = {
  input_tokens: 2000,
  output_tokens: 10,
  total_tokens: 2010,
  input_token_details: { cache_read: 1536, cache_creation: 64 },
};
const textReply = () => [
  new AIMessageChunk({ content: 'ok' }),
  new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'stop' }, usage_metadata }),
];
const structuredReply = () => [
  new AIMessageChunk({
    content: '',
    tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id: 'c1', name: STRUCTURED_OUTPUT_TOOL, args: '{"answer":"x"}' }],
  }),
  new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' }, usage_metadata }),
];

const LONG = 'lineage instruction '.repeat(700);

function harness(chat: ProviderChat) {
  const lines: string[] = [];
  const logger = { debug: (line: string) => lines.push(line), error: () => undefined } as unknown as Logger;
  const port = new ProviderModelPort(chat, { budget: shippedTurnBudget(0), logger });
  const usageLine = () => lines.filter((entry) => entry.startsWith('usage ')).at(-1) ?? '';
  return { port, usageLine };
}

function expectProviderCacheOnly(line: string): void {
  expect(line).toContain('input_tokens=2000');
  expect(line).toContain('cached_tokens=1536');
  expect(line).toContain('cache_write_tokens=64');
  expect(line).not.toContain('cache_prefix');
  expect(line).not.toContain('cache_min_met');
  expect(line).not.toContain('\n');
}

describe('ProviderModelPort [AI] usage line', () => {
  it('states the provider-reported cache counts of a tool turn', async () => {
    const { port, usageLine } = harness(scriptedChat(textReply()));
    await port.generateToolTurn({
      messages: [new HumanMessage('go')],
      system: LONG,
      tools: [{ name: 'a', description: 'the a tool', inputSchema: z.object({ id: z.string() }) }],
      phase: 'test',
    });
    expect(usageLine()).toMatch(/^usage phase=test outcome=stop call=1 /);
    expectProviderCacheOnly(usageLine());
  });

  it('states the provider-reported cache counts of a successful structured call', async () => {
    const { port, usageLine } = harness(scriptedChat(structuredReply()));
    const input = { messages: [new HumanMessage('go')], system: LONG, schema: z.object({ answer: z.string() }), phase: 'synthesis' };
    await expect(port.generateStructured(input)).resolves.toEqual({ answer: 'x' });
    expect(usageLine()).toMatch(/^usage phase=synthesis outcome=tool-calls call=1 /);
    expectProviderCacheOnly(usageLine());
  });

  it('states the provider-reported cache counts of a successful text call', async () => {
    const { port, usageLine } = harness(scriptedChat(textReply()));
    await expect(port.completeText({ messages: [new HumanMessage('go')], system: LONG, phase: 'summary' })).resolves.toBe('ok');
    expect(usageLine()).toMatch(/^usage phase=summary outcome=stop call=1 /);
    expectProviderCacheOnly(usageLine());
  });

  it('states n/a for cache counts the provider does not report', async () => {
    const { input_token_details: _omitted, ...withoutDetails } = usage_metadata;
    const { port, usageLine } = harness(scriptedChat([
      new AIMessageChunk({ content: 'ok', response_metadata: { finish_reason: 'stop' }, usage_metadata: withoutDetails }),
    ]));
    await port.completeText({ messages: [new HumanMessage('go')], system: LONG, phase: 'summary' });
    expect(usageLine()).toContain('input_tokens=2000');
    expect(usageLine()).toContain('cached_tokens=n/a');
    expect(usageLine()).toContain('cache_write_tokens=n/a');
    expect(usageLine()).not.toContain('cache_prefix');
  });

  it('states that provider usage is unavailable when the reply carries none', async () => {
    const { port, usageLine } = harness(scriptedChat([new AIMessageChunk({ content: 'ok', response_metadata: { finish_reason: 'stop' } })]));
    await port.completeText({ messages: [new HumanMessage('go')], system: LONG, phase: 'summary' });
    expect(usageLine()).toContain('(provider usage unavailable)');
    expect(usageLine()).not.toContain('cached_tokens');
  });
});
