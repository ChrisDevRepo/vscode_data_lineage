import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/utils/log';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * The Responses client sends a thinking level only for model names it knows as reasoning models
 * (on Azure the name is the deployment the user chose). For any other name the request goes out
 * without the level, one warning line says so, and the debug line states the level actually sent.
 */
const entryOf = (provider: 'azure' | 'openai', model: string, effort?: string) => ({
  id: 'e', name: 'E', provider, model, maxOutputTokens: 100,
  ...(provider === 'azure' ? { url: 'https://res.openai.azure.com' } : {}),
  ...(effort ? { effort } : {}),
}) as NamedModelEntry;

const response = { id: 'resp_1', object: 'response', created_at: 1, model: 'x', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };

/** One plain turn on `entry`: the request body, the warnings and the level the trace states. */
async function turn(entry: NamedModelEntry, defaultEffort?: string) {
  const bodies: Record<string, unknown>[] = [];
  const debug: string[] = [];
  const warnings: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? '{}'));
    return Response.json(response);
  }));
  const logger = Logger.create({ info() {}, debug: (line) => debug.push(line), warn: (line) => warnings.push(line), error() {}, show() {} }, 'AI');
  const port = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0), logger }, { environment: 'node', defaultEffort });
  await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' });
  return { body: bodies[0]!, warnings, stated: /effort=(\S+)/.exec(debug.join('\n'))?.[1] };
}

afterEach(() => vi.unstubAllGlobals());

describe.each([['azure', 'prod-llm'], ['openai', 'gpt-4.1']] as const)('%s model %s that takes no thinking level', (provider, model) => {
  it.each([['its own effort', 'high', undefined], ['the setting\'s default', undefined, 'low']])('sends %s as none, with one warning and no level in the trace', async (_what, effort, setting) => {
    const { body, warnings, stated } = await turn(entryOf(provider, model, effort), setting);
    expect(body).not.toHaveProperty('reasoning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`entry=e model=${model}`);
    expect(stated).toBeUndefined();
  });
});

describe.each(['azure', 'openai'] as const)('%s reasoning-model name', (provider) => {
  it('sends the level, warns of nothing and states the level in the trace', async () => {
    const { body, warnings, stated } = await turn(entryOf(provider, 'gpt-5', 'high'), 'low');
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(warnings).toEqual([]);
    expect(stated).toBe('high');
  });
});
