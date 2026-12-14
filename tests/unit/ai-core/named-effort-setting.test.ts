import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { chatgptLane } from '../../../src/ai/providers/chatgptLane';
import { parseModelEntries } from '../../../src/ai/providers/modelEntries';
import { createConfiguredModelPort, type ModelPortSources } from '../../../src/ai/providers/modelPortFactory';
import { vscodeLmLane } from '../../../src/host-vscode/vscodeLmLane';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * The default thinking level of the named providers (`ai.reasoningEffort`, `medium` when the host
 * reads none): an entry's own `effort` overrides it, a generic entry and a VS Code model never
 * get it. The reply is a refusal; only the request the port sent is read.
 */
const SIZES = { maxInputTokens: 1000, maxOutputTokens: 100 };
const entries = {
  openai: { id: 'oa', name: 'Oa', provider: 'openai', model: 'gpt-5.2', ...SIZES },
  signedIn: { id: 'cg', name: 'Cg', provider: 'openai', model: 'gpt-5.2', auth: 'sign-in', ...SIZES },
  azure: { id: 'az', name: 'Az', provider: 'azure', model: 'gpt-5', url: 'https://res.openai.azure.com', ...SIZES },
  anthropic: { id: 'an', name: 'An', provider: 'anthropic', model: 'claude-x', ...SIZES },
  generic: { id: 'ge', name: 'Ge', url: 'https://example.test/v1/', model: 'm', apiType: 'responses', ...SIZES },
};
const yes = { supported: true };
const TAKES_ALL = { thinking: { supported: true, types: { adaptive: yes } }, effort: { supported: true, low: yes, medium: yes, high: yes, max: yes, xhigh: null } };
const lanes = [chatgptLane(async () => 'token')];

/** The request body one turn on `raw` sends under `setting`. */
async function sentBody(raw: object, setting?: string): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { method?: string; body?: string }) => {
    // Anthropic's Models API says what the model takes.
    if (init?.method === 'GET') return Response.json({ id: 'claude-x', type: 'model', display_name: 'X', created_at: '2026-01-01T00:00:00Z', capabilities: TAKES_ALL });
    bodies.push(JSON.parse(init?.body ?? '{}'));
    return Response.json({ error: { message: 'stop' } }, { status: 400 });
  }));
  const sources: ModelPortSources = {
    provider: 'api-key', environment: 'node', lanes, models: [raw], secrets: { get: async () => 'key' }, reasoningEffort: setting,
  };
  const port = await createConfiguredModelPort(sources, { entryId: (raw as { id: string }).id, budget: shippedTurnBudget(1000) });
  await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
  return bodies[0]!;
}

const level = (body: Record<string, unknown>, provider: string) => (provider === 'anthropic'
  ? (body.output_config as { effort?: string } | undefined)?.effort
  : (body.reasoning as { effort?: string } | undefined)?.effort);

afterEach(() => vi.unstubAllGlobals());

describe.each(['openai', 'signedIn', 'azure', 'anthropic'] as const)('default thinking level of a named %s entry', (name) => {
  const raw = entries[name];
  it('is medium when the host reads no setting', async () => {
    expect(level(await sentBody(raw), raw.provider)).toBe('medium');
  });

  it.each(['low', 'high'])('follows the setting (%s)', async (setting) => {
    expect(level(await sentBody(raw, setting), raw.provider)).toBe(setting);
  });

  it('gives way to the entry\'s own effort', async () => {
    expect(level(await sentBody({ ...raw, effort: 'high' }, 'low'), raw.provider)).toBe('high');
  });
});

describe('other lanes', () => {
  it('a generic entry gets nothing from the setting', async () => {
    const body = await sentBody(entries.generic, 'high');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('a VS Code language model gets no option from the setting', async () => {
    const sendRequest = vi.fn(async () => ({ stream: (async function* () { /* no parts */ })() }));
    const model = { id: 'gpt', name: 'GPT', vendor: 'copilot', family: 'gpt', version: '1', maxInputTokens: 5000, countTokens: async () => 1, sendRequest } as unknown as vscode.LanguageModelChat;
    const info = { selectionId: 'lm:copilot/gpt', id: 'gpt', name: 'GPT', vendor: 'copilot', family: 'gpt', version: '1', maxInputTokens: 5000, model };
    const port = await createConfiguredModelPort(
      { provider: 'vscode-lm', environment: 'node', lanes: [vscodeLmLane(() => [info])], models: undefined, secrets: { get: vi.fn() }, reasoningEffort: 'high' },
      { entryId: info.selectionId, budget: shippedTurnBudget(5000) },
    );
    await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' }).catch(() => undefined);
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendRequest.mock.calls[0])).not.toMatch(/reasoning|effort|thinking/i);
  });
});

describe('the entry schema', () => {
  it('keeps a named entry valid without effort', () => {
    expect(parseModelEntries([entries.anthropic], lanes).entries).toHaveLength(1);
  });
});
