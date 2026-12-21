import { AIMessageChunk, HumanMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderModelPort, type ProviderChat } from '../../../src/ai/model/providerModelPort';
import { STRUCTURED_OUTPUT_TOOL } from '../../../src/ai/providers/structuredOutput';
import type { Logger } from '../../../src/utils/log';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { scriptedChat } from './helpers/scriptedChat';

/**
 * Pins the cache-miss diagnosis of the `[AI] usage` line: the cacheable prefix (tools + system) in
 * tokens, its change against the port's previous answered call, and the adapter's cache minimum.
 * Hashes decide; no prompt text reaches the line.
 */
const reply = () => [
  new AIMessageChunk({ content: 'ok', response_metadata: { finish_reason: 'stop' } }),
];

const tool = (name: string) => ({ name, description: `the ${name} tool`, inputSchema: z.object({ id: z.string() }) });
const LONG = 'lineage instruction '.repeat(700);

function harness(chat: ProviderChat) {
  const lines: string[] = [];
  const logger = { debug: (line: string) => lines.push(line), error: () => undefined } as unknown as Logger;
  const port = new ProviderModelPort(chat, { budget: shippedTurnBudget(0), logger });
  const usage = () => {
    const line = lines.filter((entry) => entry.startsWith('usage ')).at(-1) ?? '';
    return {
      line,
      prefix: /cache_prefix=(\w+)/.exec(line)?.[1],
      tokens: Number(/cache_prefix_tokens=(\d+)/.exec(line)?.[1]),
      met: /cache_min_met=(\w+)/.exec(line)?.[1],
    };
  };
  const call = async (system: string, names: string[]) => {
    await port.generateToolTurn({ messages: [new HumanMessage('go')], system, tools: names.map(tool), phase: 'test' });
    return usage();
  };
  return { port, call, usage };
}

describe('ProviderModelPort [AI] usage cache prefix fields', () => {
  it('states first, same, tools_changed, system_changed and the adapter minimum on one line', async () => {
    const { call } = harness({ ...scriptedChat(reply()), cacheMinPrefixTokens: 1024 });
    const first = await call(LONG, ['a', 'b']);
    expect(first).toMatchObject({ prefix: 'first', met: 'true' });
    expect(first.tokens).toBeGreaterThanOrEqual(1024);
    expect((await call(LONG, ['a', 'b'])).prefix).toBe('same');
    expect((await call(LONG, ['a', 'b', 'c'])).prefix).toBe('tools_changed');
    expect((await call(`${LONG} changed`, ['a', 'b', 'c'])).prefix).toBe('system_changed');
    const small = await call('short', ['a']);
    expect(small).toMatchObject({ prefix: 'tools_changed', met: 'false' });
    expect(small.tokens).toBeLessThan(1024);
    expect(small.line).not.toContain('\n');
    expect(small.line).not.toContain('short');
  });

  it('judges the minimum on the unscaled estimate: a margin-scaled count at the minimum is not met', async () => {
    const estimate = (await harness({ ...scriptedChat(reply()), cacheMinPrefixTokens: 1024 }).call(LONG, ['a'])).tokens;
    const atMinimum = harness({ ...scriptedChat(reply()), cacheMinPrefixTokens: estimate });
    expect((await atMinimum.call(LONG, ['a'])).met).toBe('false');
  });

  it('states no cache_min_met for an adapter that sets no minimum (Anthropic)', async () => {
    const { call } = harness(scriptedChat(reply(), { id: 'm', name: 'm', vendor: 'anthropic', family: 'f', version: '1' }));
    const result = await call(LONG, ['a']);
    expect(result.prefix).toBe('first');
    expect(result.line).toContain('cache_prefix_tokens=');
    expect(result.line).not.toContain('cache_min_met');
  });

  it('states format_changed when a refused strict structured call resends lenient with the same tools and system', async () => {
    const structuredReply = [
      new AIMessageChunk({
        content: '',
        tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id: 'c1', name: STRUCTURED_OUTPUT_TOOL, args: '{"answer":"x"}' }],
      }),
      new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
    ];
    const base = scriptedChat(structuredReply);
    const failing = (status: number) => () => Promise.reject(Object.assign(new Error('provider failed'), { status }));
    let bindings = 0;
    const chat: ProviderChat = {
      ...base,
      structuredOutput: { method: 'functionCalling', strict: true },
      strictSchemaRefused: () => true,
      request: (...args) => {
        const request = base.request(...args);
        const model = request.model;
        // The scripted model takes no strict binding. Binding 1 answers; binding 2 (strict) is
        // refused; binding 3 is the lenient resend, which fails so that the failure line states it.
        const withStructuredOutput = (schema: Record<string, unknown>, config: { strict?: boolean; name: string; includeRaw: true; method?: 'functionCalling' | 'jsonSchema' }) => {
          bindings += 1;
          if (bindings === 1) return model.withStructuredOutput(schema, { ...config, strict: undefined });
          const reject = failing(bindings === 2 ? 400 : 500);
          return { stream: reject, invoke: reject };
        };
        return { ...request, model: { ...model, stream: model.stream.bind(model), invoke: model.invoke.bind(model), bindTools: model.bindTools.bind(model), withStructuredOutput } as unknown as typeof model };
      },
    };
    const { port, usage } = harness(chat);
    const input = { messages: [new HumanMessage('go')], system: LONG, schema: z.object({ answer: z.string() }), phase: 'test' };
    await port.generateStructured(input);
    await expect(port.generateStructured(input)).rejects.toThrow();
    expect(bindings).toBe(3);
    expect(usage()).toMatchObject({ prefix: 'format_changed' });
    expect(usage().line).toContain('outcome=failed');
  });

  it('logs the same usage line, cached_tokens and cache fields included, for a successful structured and text call', async () => {
    const usage_metadata = { input_tokens: 2000, output_tokens: 10, total_tokens: 2010, input_token_details: { cache_read: 1536 } };
    const { port, usage } = harness({
      ...scriptedChat([
        new AIMessageChunk({
          content: '',
          tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id: 'c1', name: STRUCTURED_OUTPUT_TOOL, args: '{"answer":"x"}' }],
        }),
        new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' }, usage_metadata }),
      ]),
      cacheMinPrefixTokens: 1024,
    });
    const input = { messages: [new HumanMessage('go')], system: LONG, schema: z.object({ answer: z.string() }), phase: 'synthesis' };
    await expect(port.generateStructured(input)).resolves.toEqual({ answer: 'x' });
    expect(usage().line).toMatch(/^usage phase=synthesis outcome=tool-calls call=1 /);
    expect(usage()).toMatchObject({ prefix: 'first', met: 'true' });
    expect(usage().line).toContain('cached_tokens=1536');
    expect(usage().line).toContain('input_tokens=2000');
  });

  it('logs the usage line of a successful text call', async () => {
    const { port, usage } = harness({ ...scriptedChat(reply()), cacheMinPrefixTokens: 1024 });
    await port.completeText({ messages: [new HumanMessage('go')], system: LONG, phase: 'summary' });
    await port.completeText({ messages: [new HumanMessage('go')], system: LONG, phase: 'summary' });
    expect(usage().line).toMatch(/^usage phase=summary outcome=stop call=2 /);
    expect(usage().prefix).toBe('same');
  });
});
