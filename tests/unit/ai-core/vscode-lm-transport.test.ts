import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ProviderModelPort } from '../../../src/ai/model/providerModelPort';
import type { WireRecord } from '../../../src/ai/observability/wireLog';
import { Logger } from '../../../src/utils/log';
import { calibrateTurnBudget } from '../../../src/ai/support/tokenBudget';
import { StructuredOutputError } from '../../../src/ai/providers/structuredOutput';
import { createVscodeLmChat, loadLmCatalog, onLmModelsChanged, preferredStartModel, VscodeLmChatModel } from '../../../src/ai/providers/vscodeLmTransport';

/**
 * `VscodeLmChatModel` against a mocked `vscode.lm` model, alone and under the port: the message and
 * part mapping, the tool mode, usage, error and cancellation mapping, and the
 * structured-output round trip through the port's forced synthetic tool. No real language model is
 * called.
 */
const tools: Array<{ name: string; description: string; inputSchema: z.ZodType }> = [{ name: 'lineage_search', description: 'd', inputSchema: z.object({ q: z.string() }) }];

type Part = vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart | { mimeType: string; data: Uint8Array } | { value: string };
interface Sent { messages: vscode.LanguageModelChatMessage[]; options: Record<string, unknown>; token: vscode.CancellationToken }

function fakeModel(reply: (token: vscode.CancellationToken) => AsyncIterable<Part>) {
  const sent: Sent[] = [];
  const model = {
    id: 'm', name: 'M', vendor: 'v', family: 'f', version: '1', maxInputTokens: 1000,
    countTokens: vi.fn(async (text: string) => text.length),
    sendRequest: vi.fn(async (messages: vscode.LanguageModelChatMessage[], options: Record<string, unknown>, token: vscode.CancellationToken) => {
      sent.push({ messages, options, token });
      return { stream: reply(token) };
    }),
  };
  return { model: model as unknown as vscode.LanguageModelChat, sent, raw: model };
}

const replying = (...parts: Part[]) => () => (async function* () { for (const part of parts) yield part; })();

function portOver(reply: (token: vscode.CancellationToken) => AsyncIterable<Part>, wires?: WireRecord[]) {
  const fake = fakeModel(reply);
  const port = new ProviderModelPort(createVscodeLmChat(fake.model), { budget: calibrateTurnBudget(0), ...(wires ? { wireLog: (record: WireRecord) => { wires.push(record); }, requestId: 'r' } : {}) });
  return { ...fake, port };
}

const text = (part: unknown) => (part as vscode.LanguageModelTextPart).value;

afterEach(() => {
  (vscode.lm as unknown as { reset(): void }).reset();
  delete (vscode.extensions as { all?: unknown }).all;
});

describe('VscodeLmChatModel message mapping', () => {
  it('sends the system prompt as the first User message and maps human, assistant call and tool result', async () => {
    const { port, sent } = portOver(replying(new vscode.LanguageModelTextPart('ok')));
    await port.generateToolTurn({
      system: 'SYS',
      messages: [
        new HumanMessage({ content: 'hi', name: 'u' }),
        new AIMessage({ content: 'looking', tool_calls: [{ id: 'c1', name: 'lineage_search', args: { q: 'x' }, type: 'tool_call' }] }),
        new ToolMessage({ tool_call_id: 'c1', content: 'found' }),
      ],
      tools,
      phase: 't',
    });
    const [first, human, assistant, result] = sent[0].messages;
    expect(first.role).toBe(vscode.LanguageModelChatMessageRole.User);
    expect(first.content.map(text)).toEqual(['SYS']);
    expect(human).toMatchObject({ role: vscode.LanguageModelChatMessageRole.User, name: 'u' });
    expect(human.content.map(text)).toEqual(['hi']);
    expect(assistant.role).toBe(vscode.LanguageModelChatMessageRole.Assistant);
    expect(assistant.content[0]).toBeInstanceOf(vscode.LanguageModelTextPart);
    expect(assistant.content[1]).toMatchObject({ callId: 'c1', name: 'lineage_search', input: { q: 'x' } });
    expect(result.role).toBe(vscode.LanguageModelChatMessageRole.User);
    expect(result.content[0]).toMatchObject({ callId: 'c1' });
    expect((result.content[0] as vscode.LanguageModelToolResultPart).content.map(text)).toEqual(['found']);
  });

  it('rejects an assistant call without an id and non-text content as invalid_request', async () => {
    const noId = portOver(replying());
    const missing = await noId.port.generateToolTurn({
      messages: [new AIMessage({ content: '', tool_calls: [{ name: 'lineage_search', args: {}, type: 'tool_call' }] })], tools, phase: 't',
    });
    expect(missing).toMatchObject({ status: 'error', turnStop: { code: 'invalid_request' } });
    expect(noId.raw.sendRequest).not.toHaveBeenCalled();
    const image = portOver(replying());
    const rejected = await image.port.generateToolTurn({
      messages: [new HumanMessage({ content: [{ type: 'image_url', image_url: { url: 'x' } }] })], tools, phase: 't',
    });
    expect(rejected).toMatchObject({ status: 'error', turnStop: { code: 'invalid_request' } });
    expect(image.raw.sendRequest).not.toHaveBeenCalled();
  });
});

describe('VscodeLmChatModel stream mapping', () => {
  it('turns text and tool call parts into chunks, the usage part into usage_metadata, and ends with a finish_reason', async () => {
    const usage = new TextEncoder().encode(JSON.stringify({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }));
    const wires: WireRecord[] = [];
    const { port } = portOver(
      replying(
        new vscode.LanguageModelTextPart('thin'), new vscode.LanguageModelTextPart('king'),
        new vscode.LanguageModelToolCallPart('c1', 'lineage_search', { q: 'x' }),
        { mimeType: 'usage', data: usage }, { value: 'reasoning' },
      ),
      wires,
    );
    const deltas: string[] = [];
    const result = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 't', onTextDelta: (delta) => deltas.push(delta) });
    if (result.status !== 'completed') throw new Error('turn failed');
    expect(deltas.join('')).toBe('thinking');
    expect(result.finishReason).toBe('tool-calls');
    expect(result.toolCalls).toEqual([{ valid: true, callId: 'c1', toolName: 'lineage_search', input: { q: 'x' } }]);
    const response = wires.find((record) => record.type === 'wire-response');
    expect(response).toMatchObject({ text: 'thinking', finishReason: 'tool_calls', toolCalls: [{ callId: 'c1', name: 'lineage_search', input: { q: 'x' } }], usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } });
    expect(wires.find((record) => record.type === 'generation')).toMatchObject({ finishReason: 'tool-calls', usage: { totalTokens: 10 } });
  });
});

describe('VscodeLmChatModel tool mode', () => {
  const modeOf = async (choice: Parameters<ProviderModelPort['generateToolTurn']>[0]['toolChoice'], offered = tools) => {
    const { port, sent } = portOver(replying(new vscode.LanguageModelTextPart('x')));
    await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: offered, toolChoice: choice, phase: 't' });
    return sent[0].options;
  };

  it('sends Auto for a named tool and for a required choice, whatever the model family', async () => {
    const two = [...tools, { name: 'other', description: 'd', inputSchema: z.object({}) }];
    expect(await modeOf({ type: 'tool', toolName: 'lineage_search' }, two)).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: [{ name: 'lineage_search' }] });
    expect(await modeOf('required', two)).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto });
    expect((await modeOf('required', two)).tools).toHaveLength(2);
    expect(await modeOf(undefined, two)).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto });

    const claude = fakeModel(replying(new vscode.LanguageModelTextPart('x')));
    claude.raw.family = 'claude-sonnet-4';
    const claudePort = new ProviderModelPort(createVscodeLmChat(claude.model), { budget: calibrateTurnBudget(0) });
    await claudePort.generateToolTurn({ messages: [new HumanMessage('go')], tools: two, toolChoice: 'required', phase: 't' });
    expect(claude.sent[0].options).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto });
    await claudePort.generateToolTurn({ messages: [new HumanMessage('go')], tools: two, toolChoice: { type: 'tool', toolName: 'lineage_search' }, phase: 't' });
    expect(claude.sent[1].options).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: [{ name: 'lineage_search' }] });
  });

  it('sends Auto and records toolMode 1 for a forced choice', async () => {
    const two = [...tools, { name: 'other', description: 'd', inputSchema: z.object({}) }];
    for (const choice of ['required', { type: 'tool', toolName: 'lineage_search' }] as const) {
      const wires: WireRecord[] = [];
      const { port, sent } = portOver(replying(new vscode.LanguageModelTextPart('x')), wires);
      await port.generateToolTurn({ messages: [new HumanMessage('go')], tools: two, toolChoice: choice, phase: 't' });
      expect(sent[0].options).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto });
      expect(wires.find((record) => record.type === 'wire-request')).toMatchObject({ toolMode: 1 });
    }
  });

  it('sends no tools and no toolMode when none are offered', async () => {
    const { port, sent } = portOver(replying(new vscode.LanguageModelTextPart('hello')));
    expect(await port.completeText({ messages: [new HumanMessage('go')], phase: 't' })).toBe('hello');
    expect(sent[0].options).not.toHaveProperty('tools');
    expect(sent[0].options).not.toHaveProperty('toolMode');
  });
});

describe('VscodeLmChatModel structured output', () => {
  const schema = z.object({ answer: z.string() });
  const structured = (...parts: Part[]) => portOver(replying(...parts)).port.generateStructured({ messages: [new HumanMessage('go')], schema, phase: 't' });

  it('round-trips through the synthetic tool offered with Auto', async () => {
    const { port, sent } = portOver(replying(new vscode.LanguageModelToolCallPart('s1', 'structured_output', { answer: 'yes' })));
    expect(await port.generateStructured({ messages: [new HumanMessage('go')], schema, phase: 't' })).toEqual({ answer: 'yes' });
    expect(sent[0].options).toMatchObject({ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: [{ name: 'structured_output' }] });
  });

  it('rejects an invalid and an empty payload with a located error', async () => {
    await expect(structured(new vscode.LanguageModelToolCallPart('s1', 'structured_output', { answer: 3 }))).rejects.toBeInstanceOf(StructuredOutputError);
    await expect(structured(new vscode.LanguageModelToolCallPart('s1', 'structured_output', {}))).rejects.toBeInstanceOf(StructuredOutputError);
  });
});

describe('VscodeLmChatModel request options', () => {
  it('sends no modelOptions key and states no request body', async () => {
    const wires: WireRecord[] = [];
    const { port, sent } = portOver(replying(new vscode.LanguageModelTextPart('x')), wires);
    await port.completeText({ messages: [new HumanMessage('go')], phase: 't' });
    expect(sent[0].options).not.toHaveProperty('modelOptions');
    expect(wires.find((record) => record.type === 'wire-request')).not.toHaveProperty('body');
  });
});

describe('VscodeLmChatModel identity and counting', () => {
  it('takes the identity from the model and counts with the one shared counter', async () => {
    const { port, raw } = portOver(replying());
    expect(port.identity).toEqual({ id: 'lm:v/m', name: 'M', vendor: 'v', family: 'f', version: '1' });
    expect(await port.getNumTokens('abcd')).toBe(2);
    expect(raw.countTokens).not.toHaveBeenCalled();
  });

  it('names Copilot Auto as routed by Copilot, never by the family its catalog entry advertises; any other entry keeps its own', async () => {
    const auto = fakeModel(replying());
    Object.assign(auto.raw, { id: 'auto', name: 'Auto', vendor: 'copilot', family: 'claude-fable-5.1', version: 'claude-fable-5.1' });
    expect(createVscodeLmChat(auto.model).identity).toEqual({ id: 'lm:copilot/auto', name: 'Auto', vendor: 'copilot', family: 'auto', version: 'routed by Copilot' });
    const named = fakeModel(replying());
    Object.assign(named.raw, { id: 'auto', vendor: 'other', family: 'f2', version: '2' });
    expect(createVscodeLmChat(named.model).identity).toMatchObject({ family: 'f2', version: '2' });
  });
});

describe('VscodeLmChatModel errors', () => {
  const failing = (error: unknown) => portOver(() => (async function* (): AsyncGenerator<Part> { throw error; })()).port;
  const codeOf = async (error: unknown) => {
    const result = await failing(error).generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 't' });
    if (result.status !== 'error') throw new Error(`expected an error, got ${result.status}`);
    return result.turnStop.code;
  };

  it('maps LanguageModelError codes to port codes, anything else to provider_error', async () => {
    expect(await codeOf(vscode.LanguageModelError.NoPermissions('no'))).toBe('no_permission');
    expect(await codeOf(vscode.LanguageModelError.Blocked('no'))).toBe('blocked');
    expect(await codeOf(vscode.LanguageModelError.NotFound('no'))).toBe('model_not_found');
    expect(await codeOf(new Error('boom'))).toBe('provider_error');
  });

  it.each([
    ['a NotFound error', vscode.LanguageModelError.NotFound('no')],
    ['a model_not_supported request failure', new Error('Request Failed: 400 {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}')],
  ])('stops with model_not_found for %s', async (_name, error) => {
    const result = await failing(error).generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 't' });
    if (result.status !== 'error') throw new Error(`expected an error, got ${result.status}`);
    expect(result.turnStop.code).toBe('model_not_found');
  });

  it('carries no secret sentinel in the message', async () => {
    const sentinel = 'sk-SENTINEL1234567890abcdefghijkl';
    const result = await failing(new Error(`bad Authorization: Bearer ${sentinel}`)).generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 't' });
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  it('rejects a failing sendRequest as a port error', async () => {
    const fake = fakeModel(replying());
    fake.raw.sendRequest.mockRejectedValueOnce(vscode.LanguageModelError.NoPermissions('consent refused'));
    await expect(new VscodeLmChatModel(fake.model).invoke([new HumanMessage('go')]))
      .rejects.toMatchObject({ name: 'ModelPortError', code: 'no_permission' });
  });
});

describe('VscodeLmChatModel cancellation', () => {
  it('cancels the host token on abort, ends the host stream and reports a cancelled turn', async () => {
    const ended = vi.fn();
    const controller = new AbortController();
    // A provider ends its stream when the token it was given is cancelled.
    const reply = (token: vscode.CancellationToken) => (async function* (): AsyncGenerator<Part> {
      try {
        yield new vscode.LanguageModelTextPart('first');
        if (!token.isCancellationRequested) await new Promise<void>((resolve) => { token.onCancellationRequested(resolve); });
      } finally { ended(); }
    })();
    const { port, sent } = portOver(reply);
    const turn = port.generateToolTurn({
      messages: [new HumanMessage('go')], tools, phase: 't', signal: controller.signal,
      onTextDelta: () => controller.abort(),
    });
    await expect(turn).resolves.toMatchObject({ status: 'cancelled' });
    expect(sent[0].token.isCancellationRequested).toBe(true);
    await vi.waitFor(() => expect(ended).toHaveBeenCalled());
  });

  it('does not send when the signal is already aborted', async () => {
    const fake = fakeModel(replying());
    const controller = new AbortController();
    controller.abort();
    await expect(new VscodeLmChatModel(fake.model).invoke([new HumanMessage('go')], { signal: controller.signal }))
      .rejects.toMatchObject({ code: 'cancelled' });
    expect(fake.raw.sendRequest).not.toHaveBeenCalled();
  });
});

describe('vscode-lm catalog', () => {
  const model = (over: Record<string, unknown>) => ({ id: 'a', name: 'A', vendor: 'other', family: 'fa', version: '1', maxInputTokens: 128_000, ...over });
  /** Declares one provider per vendor, as contributes.languageModelChatProviders does. */
  const declare = (...vendors: string[]) => {
    Object.defineProperty(vscode.extensions, 'all', { configurable: true, value: [{ packageJSON: { contributes: { languageModelChatProviders: vendors.map((vendor) => ({ vendor })) } } }, { packageJSON: {} }] });
  };

  it('lists the live models vendor by vendor in the declared order', async () => {
    declare('copilot', 'other');
    (vscode.lm as unknown as { models: unknown[] }).models = [
      model({ id: 'auto', name: 'Auto', vendor: 'copilot' }),
      model({ id: 'copilot-utility-small', name: 'Utility', vendor: 'copilot', family: 'copilot-utility-small' }),
      model({ id: 'copilot-dictation-cleanup-luna', name: 'GPT-5.6 Luna', vendor: 'copilot', family: 'copilot-dictation-cleanup-luna' }),
      model({ id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', vendor: 'copilot', family: 'gpt-5.6-luna' }),
      model({}),
      model({ id: 'c', name: 'C', vendor: 'copilot', family: 'fc', maxInputTokens: 200_000 }),
    ];
    const catalog = await loadLmCatalog();
    expect(catalog.map((info) => [info.selectionId, info.name, info.maxInputTokens])).toEqual([['lm:copilot/auto', 'Auto', 128_000], ['lm:copilot/c', 'C', 200_000], ['lm:other/a', 'A', 128_000]]);
    expect(preferredStartModel(catalog)?.selectionId).toBe('lm:copilot/c');
    expect(preferredStartModel(catalog.slice(0, 1))).toBeUndefined();
  });

  it('hides the Copilot utility and dictation aliases with or without a suffix and starts on the first chat model', async () => {
    declare('copilot', 'other', 'customendpoint');
    const byok = { id: 'customendpoint/my-model', name: 'My Model', vendor: 'customendpoint', family: 'my-model' };
    (vscode.lm as unknown as { models: unknown[] }).models = [
      model({ id: 'auto', name: 'Auto', vendor: 'copilot', family: 'auto' }),
      model({ id: 'copilot-utility', name: 'Utility', vendor: 'copilot', family: 'gpt-5.3-codex', version: 'gpt-5.3-codex' }),
      model({ id: 'copilot-utility-small', name: 'Utility Small', vendor: 'copilot', family: 'copilot-utility-small' }),
      model({ id: 'copilot-dictation', name: 'Dictation', vendor: 'copilot', family: 'copilot-dictation' }),
      model({ id: 'gpt-4o-mini', name: 'GPT-4o mini', vendor: 'copilot', family: 'gpt-4o-mini' }),
      model({ id: 'gpt-5.3-codex', name: 'GPT-5.3-Codex', vendor: 'copilot', family: 'gpt-5.3-codex' }),
      model({ id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'copilot', family: 'claude-sonnet-4.5' }),
      model(byok),
    ];
    const catalog = await loadLmCatalog();
    expect(catalog.map((info) => info.selectionId)).toEqual([
      'lm:copilot/auto', 'lm:copilot/gpt-4o-mini', 'lm:copilot/gpt-5.3-codex', 'lm:copilot/claude-sonnet-4.5', 'lm:customendpoint/customendpoint/my-model',
    ]);
    expect(preferredStartModel(catalog)?.selectionId).toBe('lm:copilot/gpt-4o-mini');
  });

  /** 32,000 is the lowest window a Copilot subscription model may report. */
  it('hides a Copilot model that reports a window below 32,000, and only a Copilot one', async () => {
    declare('copilot', 'other');
    (vscode.lm as unknown as { models: unknown[] }).models = [
      model({ id: 'gpt-4o-mini', name: 'Mini', vendor: 'copilot', family: 'gpt-4o-mini', maxInputTokens: 12_078 }),
      model({ id: 'edge-below', name: 'Below', vendor: 'copilot', family: 'fb', maxInputTokens: 31_999 }),
      model({ id: 'edge', name: 'Edge', vendor: 'copilot', family: 'fe', maxInputTokens: 32_000 }),
      model({ id: 'unknown', name: 'Unknown', vendor: 'copilot', family: 'fu', maxInputTokens: 0 }),
      model({ id: 'byok-small', name: 'Own', vendor: 'other', family: 'fo', maxInputTokens: 12_078 }),
    ];
    const catalog = await loadLmCatalog();
    expect(catalog.map((info) => [info.selectionId, info.maxInputTokens])).toEqual([
      ['lm:copilot/edge', 32_000], ['lm:copilot/unknown', 0], ['lm:other/byok-small', 12_078],
    ]);
  });

  it('logs one debug line per listed model with its window and whether it is offered or hidden', async () => {
    declare('copilot', 'other');
    (vscode.lm as unknown as { models: unknown[] }).models = [
      model({ id: 'gpt-4o-mini', vendor: 'copilot', family: 'gpt-4o-mini', maxInputTokens: 12_078 }),
      model({ id: 'copilot-utility', vendor: 'copilot', family: 'copilot-utility', maxInputTokens: 64_000 }),
      model({ id: 'auto', vendor: 'copilot', family: 'auto', maxInputTokens: 128_000 }),
      model({ id: 'byok', vendor: 'other', family: 'fo', maxInputTokens: 0 }),
    ];
    const debug = vi.fn();
    await loadLmCatalog(Logger.create({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() }, 'AI'));
    expect(debug.mock.calls.map(([line]) => line)).toEqual([
      '[AI] VS Code language model vendor=copilot id=gpt-4o-mini family=gpt-4o-mini maxInputTokens=12078 hidden (window below 32000)',
      '[AI] VS Code language model vendor=copilot id=copilot-utility family=copilot-utility maxInputTokens=64000 hidden (internal alias)',
      '[AI] VS Code language model vendor=copilot id=auto family=auto maxInputTokens=128000 offered',
      '[AI] VS Code language model vendor=other id=byok family=fo maxInputTokens=0 offered',
    ]);
  });

  it('forwards the change event of the model list', () => {
    const changed = vi.fn();
    const subscription = onLmModelsChanged(changed);
    for (const listener of (vscode.lm as unknown as { changeListeners: Set<() => void> }).changeListeners) listener();
    expect(changed).toHaveBeenCalledOnce();
    subscription.dispose();
  });
});

describe('VscodeLmChatModel as a chat model', () => {
  const usage = new TextEncoder().encode(JSON.stringify({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, completion_tokens_details: { reasoning_tokens: 2 }, prompt_tokens_details: { cached_tokens: 4 } }));

  it('invoke concatenates the stream: text, whole tool calls, usage_metadata and the finish', async () => {
    const { model } = fakeModel(replying(
      new vscode.LanguageModelTextPart('thin'), new vscode.LanguageModelTextPart('king'),
      new vscode.LanguageModelToolCallPart('c1', 'lineage_search', { q: 'x' }),
      new vscode.LanguageModelToolCallPart('c2', 'lineage_search', { q: 'y' }),
      { mimeType: 'usage', data: usage },
    ));
    const reply = await new VscodeLmChatModel(model).invoke([new HumanMessage('go')]);
    expect(reply.content).toBe('thinking');
    expect(reply.tool_calls).toMatchObject([{ id: 'c1', name: 'lineage_search', args: { q: 'x' } }, { id: 'c2', name: 'lineage_search', args: { q: 'y' } }]);
    expect(reply.usage_metadata).toEqual({ input_tokens: 7, output_tokens: 3, total_tokens: 10, input_token_details: { cache_read: 4 }, output_token_details: { reasoning: 2 } });
    expect(reply.response_metadata.finish_reason).toBe('tool_calls');
  });

  it('keeps the last readable usage part, not the sum of the parts', async () => {
    const part = (usage: object) => ({ mimeType: 'usage', data: new TextEncoder().encode(JSON.stringify(usage)) });
    const { model } = fakeModel(replying(
      part({ prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }),
      part({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }),
      { mimeType: 'usage', data: new TextEncoder().encode('not json') },
    ));
    const reply = await new VscodeLmChatModel(model).invoke([new HumanMessage('go')]);
    expect(reply.usage_metadata).toEqual({ input_tokens: 7, output_tokens: 3, total_tokens: 10 });
  });

  it('finishes with stop when no call streamed, and reports no usage when the part is unreadable', async () => {
    const { model } = fakeModel(replying(new vscode.LanguageModelTextPart('hi'), { mimeType: 'usage', data: new TextEncoder().encode('not json') }));
    const reply = await new VscodeLmChatModel(model).invoke([new HumanMessage('go')]);
    expect(reply.response_metadata.finish_reason).toBe('stop');
    expect(reply.usage_metadata).toBeUndefined();
  });

  it('bindTools carries the tools and the choice to the host as tools and toolMode', async () => {
    const { model, sent } = fakeModel(replying());
    const bound = new VscodeLmChatModel(model).bindTools(
      [{ type: 'function', function: { name: 'lineage_search', description: 'd', parameters: { type: 'object' } } }],
      { tool_choice: 'lineage_search' },
    );
    await bound.invoke([new HumanMessage('go')]);
    expect(sent[0].options).toEqual({ justification: expect.any(String), tools: [{ name: 'lineage_search', description: 'd', inputSchema: { type: 'object' } }], toolMode: vscode.LanguageModelChatToolMode.Auto });
  });

  it('sends a system message as a User message', async () => {
    const { model, sent } = fakeModel(replying());
    await new VscodeLmChatModel(model).invoke([new SystemMessage('SYS'), new HumanMessage('go')]);
    expect(sent[0].messages.map((message) => [message.role, message.content.map(text)])).toEqual([[vscode.LanguageModelChatMessageRole.User, ['SYS']], [vscode.LanguageModelChatMessageRole.User, ['go']]]);
  });
});
