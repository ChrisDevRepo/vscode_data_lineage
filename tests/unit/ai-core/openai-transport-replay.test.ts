import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { transcriptTurn } from '../../../src/ai/model/modelPort';
import { assertToolPairingWellFormed } from '../../../src/ai/model/messageWellFormed';
import { ProviderModelPort } from '../../../src/ai/model/providerModelPort';
import type { WireRecord } from '../../../src/ai/observability/wireLog';
import { parseModelEntries, type OpenAiModelEntry } from '../../../src/ai/providers/modelEntries';
import { createProviderModelPort } from '../../../src/ai/providers/openAiTransport';
import { calibrateTurnBudget } from '../../../src/ai/support/tokenBudget';
import { describeTurnStop } from '../../../src/ai/support/text';
import { scriptedChat } from './helpers/scriptedChat';
import { asksStream, replyTo } from '../../harness/providerReply';

/**
 * Pins the wire shape of a replayed assistant turn: a call whose streamed arguments are no JSON
 * object goes out with empty JSON-object arguments (`function.arguments` /
 * `function_call.arguments`), never the model's cut text (providers reject a history call whose
 * arguments are no JSON) and never LangChain's completed object; the rejection result carries the
 * fault to the model. Both API types, an own turn and another endpoint's turn. A streamed reply's
 * text, whatever its chunk shape (a Responses `response.output_text.delta` event), reaches
 * `onTextDelta` and the `wire-response` record the same as a Chat Completions text delta.
 */
const CUT = '{"sections":{"technical":"cu';
const schema = z.object({ sections: z.object({ technical: z.string() }) });
const tools = [{ name: 'lineage_present_result', description: 'd', inputSchema: schema }];

async function history(own = false) {
  const source = scriptedChat([
    new AIMessageChunk({
      content: '',
      tool_call_chunks: [
        { type: 'tool_call_chunk', index: 0, id: 'call_ok', name: 'lineage_present_result', args: '{"sections":{"technical":"x"}}' },
        { type: 'tool_call_chunk', index: 1, id: 'call_cut', name: 'lineage_present_result', args: CUT },
      ],
    }),
    new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
  ]);
  const result = await new ProviderModelPort(source, { budget: calibrateTurnBudget(0) }).generateToolTurn({ messages: [], tools, phase: 'test' });
  if (result.status !== 'completed') throw new Error('turn failed');
  if (own) result.message.response_metadata = { ...result.message.response_metadata, entryId: 'e' };
  return [
    new HumanMessage('go'),
    transcriptTurn(result.message, result.toolCalls),
    new ToolMessage({ tool_call_id: 'call_ok', content: 'ok' }),
    new ToolMessage({ tool_call_id: 'call_cut', content: 'not valid JSON', status: 'error' }),
  ];
}

async function sentBody(apiType: 'chat-completions' | 'responses', own = false): Promise<Record<string, unknown>> {
  const [entry] = parseModelEntries([{ id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType, maxInputTokens: 1000, maxOutputTokens: 100 }]).entries as OpenAiModelEntry[];
  let body: Record<string, unknown> = {};
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
    body = JSON.parse(init.body) as Record<string, unknown>;
    return new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
  }));
  await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) }).generateToolTurn({ messages: await history(own), tools, phase: 'test' });
  return body;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('OpenAI-compatible sampling settings', () => {
  it.each(['chat-completions', 'responses'] as const)('omits null sampling and preserves numeric overrides on %s', async (apiType) => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return Response.json({ error: { message: 'test request captured' } }, { status: 400 });
    }));
    for (const sampling of [{ temperature: null, top_p: null }, { temperature: 0.25, top_p: 0.8 }]) {
      const [entry] = parseModelEntries([{
        id: 'api', name: 'API', url: 'https://example.test/v1', model: 'test-model', apiType,
        maxInputTokens: 1000, maxOutputTokens: 100,
        requestBody: { ...sampling, metadata: null, parallel_tool_calls: false },
      }]).entries as OpenAiModelEntry[];
      await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) })
        .generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' });
    }

    expect(bodies[0]).toMatchObject({ metadata: null, parallel_tool_calls: false });
    expect(bodies[0]).not.toHaveProperty('temperature');
    expect(bodies[0]).not.toHaveProperty('top_p');
    expect(bodies[1]).toMatchObject({ temperature: 0.25, top_p: 0.8, metadata: null, parallel_tool_calls: false });
  });
});

describe('OpenAI transport replay of a malformed tool call', () => {
  it.each([false, true])('chat completions replays a cut call with empty object arguments, beside the valid call (own turn: %s)', async (own) => {
    const body = await sentBody('chat-completions', own);
    const assistant = (body.messages as Array<{ role: string; tool_calls?: unknown }>).find((message) => message.role === 'assistant');
    expect(assistant?.tool_calls).toEqual([
      { id: 'call_ok', type: 'function', function: { name: 'lineage_present_result', arguments: '{"sections":{"technical":"x"}}' } },
      { id: 'call_cut', type: 'function', function: { name: 'lineage_present_result', arguments: '{}' } },
    ]);
  });

  it.each([false, true])('responses replays a cut call with empty object arguments, beside the valid call (own turn: %s)', async (own) => {
    const body = await sentBody('responses', own);
    const calls = (body.input as Array<{ type: string; call_id?: string; arguments?: string }>).filter((item) => item.type === 'function_call');
    expect(calls.map((call) => [call.call_id, call.arguments])).toEqual([
      ['call_ok', '{"sections":{"technical":"x"}}'],
      ['call_cut', '{}'],
    ]);
  });

  it('an own chat completions turn with no malformed call is sent and traced from its tool_calls, as objects', async () => {
    const [entry] = parseModelEntries([{ id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100 }]).entries as OpenAiModelEntry[];
    // As streaming leaves it: the delta copy in additional_kwargs beside the parsed tool_calls.
    const own = new AIMessage({
      content: '',
      tool_calls: [{ id: 'call_ok', name: 'lineage_present_result', args: { sections: { technical: 'x' } }, type: 'tool_call' }],
      additional_kwargs: { tool_calls: [{ id: 'call_ok', type: 'function', function: { name: 'lineage_present_result', arguments: '{"sections":{"technical":"x"}}' } }] },
      response_metadata: { entryId: 'e' },
    });
    let body: { messages: Array<{ role: string; tool_calls?: unknown }> } = { messages: [] };
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
      body = JSON.parse(init.body) as typeof body;
      return new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    const records: WireRecord[] = [];
    await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens), wireLog: (record) => records.push(record) }).generateToolTurn({
      messages: [new HumanMessage('go'), own, new ToolMessage({ tool_call_id: 'call_ok', content: 'ok' })],
      tools,
      phase: 'test',
    });
    expect(body.messages.find((message) => message.role === 'assistant')?.tool_calls).toEqual([
      { id: 'call_ok', type: 'function', function: { name: 'lineage_present_result', arguments: '{"sections":{"technical":"x"}}' } },
    ]);
    const request = records.find((record) => record.type === 'wire-request');
    const traced = (request as unknown as { messages: Array<{ role: string; parts: Array<{ type: string; input?: unknown }> }> }).messages
      .find((message) => message.role === 'assistant')?.parts.find((part) => part.type === 'tool-call');
    expect(traced?.input).toEqual({ sections: { technical: 'x' } });
  });

  it.each([true, false])('the wire-response record carries the text of a cut call, not the completed object (streamed: %s)', async (streamed) => {
    const [entry] = parseModelEntries([{ id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100 }]).entries as OpenAiModelEntry[];
    const delta = (index: number, id: string, args: string) => ({
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id, type: 'function', function: { name: 'lineage_present_result', arguments: args } }] }, finish_reason: null }],
    });
    const frames = [
      delta(0, 'call_ok', '{"sections":{"technical":"x"}}'),
      delta(1, 'call_cut', CUT),
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ].map((frame) => ({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', ...frame }));
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => replyTo(asksStream(init), [...frames, '[DONE]'])));
    const records: WireRecord[] = [];
    await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens), wireLog: (record) => records.push(record) })
      .generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test', ...(streamed ? { onTextDelta: () => undefined } : {}) });
    const response = records.find((record) => record.type === 'wire-response');
    expect(response?.type === 'wire-response' ? response.toolCalls : []).toEqual([
      { callId: 'call_ok', name: 'lineage_present_result', input: { sections: { technical: 'x' } } },
      { callId: 'call_cut', name: 'lineage_present_result', input: CUT },
    ]);
  });

  it('a Responses output_text.delta streams to onTextDelta and is recorded in wire-response', async () => {
    const [entry] = parseModelEntries([{ id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType: 'responses', maxInputTokens: 1000, maxOutputTokens: 100 }]).entries as OpenAiModelEntry[];
    const reply = (status: string, output: unknown[] = []) => ({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status, output });
    const message = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello world', annotations: [] }] };
    const delta = (sequence: number, text: string) => ({ type: 'response.output_text.delta', sequence_number: sequence, item_id: 'msg_1', output_index: 0, content_index: 0, delta: text });
    const events = [
      { type: 'response.created', sequence_number: 0, response: reply('in_progress') },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      delta(2, 'hello '),
      delta(3, 'world'),
      { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: message },
      { type: 'response.completed', sequence_number: 5, response: reply('completed', [message]) },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )));
    const deltas: string[] = [];
    const records: WireRecord[] = [];
    await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens), wireLog: (record) => records.push(record) })
      .generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test', onTextDelta: (text) => deltas.push(text) });
    expect(deltas.join('')).toBe('hello world');
    const wire = records.find((record) => record.type === 'wire-response');
    expect(wire?.type === 'wire-response' ? wire.text : undefined).toBe('hello world');
  });

  it.each([
    ['chat-completions', true], ['chat-completions', false], ['responses', true], ['responses', false],
  ] as const)('%s (streamed: %s): a content_filter finish ends the generation as one blocked port error, recorded in wire-error and never as a stop', async (apiType, streamed) => {
    const [entry] = parseModelEntries([{ id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType, maxInputTokens: 1000, maxOutputTokens: 100 }]).entries as OpenAiModelEntry[];
    const chatFrames = [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }] }]
      .map((frame) => ({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', ...frame }));
    const response = { id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', output: [] };
    const responseEvents = [
      { type: 'response.created', sequence_number: 0, response: { ...response, status: 'in_progress' } },
      { type: 'response.incomplete', sequence_number: 1, response: { ...response, status: 'incomplete', incomplete_details: { reason: 'content_filter' } } },
    ];
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => replyTo(asksStream(init), apiType === 'responses' ? responseEvents : [...chatFrames, '[DONE]']));
    vi.stubGlobal('fetch', fetchMock);
    const records: WireRecord[] = [];
    const result = await createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens), wireLog: (record) => records.push(record) })
      .generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test', ...(streamed ? { onTextDelta: () => undefined } : {}) });
    expect(result.status).toBe('error');
    expect(result.status === 'error' ? result.turnStop : undefined).toMatchObject({ source: 'provider', code: 'blocked' });
    expect(result.status === 'error' ? describeTurnStop(result.turnStop, 'm') : '').toContain('Model declined to respond.');
    expect(records.some((record) => record.type === 'wire-error')).toBe(true);
    expect(records.some((record) => record.type === 'generation')).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('responses with store:false sanitizes cut function_call arguments inside response_metadata.output on replay', async () => {
    const [entry] = parseModelEntries([{
      id: 'e',
      name: 'e',
      url: 'http://localhost/v1',
      model: 'gpt-x',
      apiType: 'responses',
      maxInputTokens: 1000,
      maxOutputTokens: 100,
      requestBody: { store: false },
    }]).entries as OpenAiModelEntry[];
    const okItem = { id: 'fc_ok', type: 'function_call', call_id: 'call_ok', name: 'lineage_present_result', status: 'completed', arguments: '{"sections":{"technical":"x"}}' };
    const cutItem = { id: 'fc_cut', type: 'function_call', call_id: 'call_cut', name: 'lineage_present_result', status: 'completed', arguments: CUT };
    const reasoningItem = { id: 'rs_1', type: 'reasoning', summary: [] };
    const encryptedItem = { id: 'rs_2', type: 'reasoning', summary: [], encrypted_content: 'enc' };
    const messageItem = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hi', annotations: [] }] };
    const reply = (status: string, output: unknown[] = []) => ({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status, output });
    const streamEvents = [
      { type: 'response.created', sequence_number: 0, response: reply('in_progress') },
      ...[reasoningItem, encryptedItem, messageItem].flatMap((item, i) => ['added', 'done'].map((kind, k) => ({ type: `response.output_item.${kind}`, sequence_number: 10 + 2 * i + k, output_index: 0, item }))),
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...okItem, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'fc_ok', output_index: 0, delta: okItem.arguments },
      { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: okItem },
      { type: 'response.output_item.added', sequence_number: 4, output_index: 1, item: { ...cutItem, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 5, item_id: 'fc_cut', output_index: 1, delta: CUT },
      { type: 'response.output_item.done', sequence_number: 6, output_index: 1, item: cutItem },
      { type: 'response.completed', sequence_number: 7, response: reply('completed', [reasoningItem, encryptedItem, messageItem, okItem, cutItem]) },
    ];
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      callCount += 1;
      return callCount === 1
        ? replyTo(asksStream(init), streamEvents)
        : new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    const port = createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) });
    const first = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    if (first.status !== 'completed') throw new Error('first turn failed');
    await port.generateToolTurn({
      messages: [
        new HumanMessage('go'),
        transcriptTurn(first.message, first.toolCalls),
        new ToolMessage({ tool_call_id: 'call_ok', content: 'ok' }),
        new ToolMessage({ tool_call_id: 'call_cut', content: 'not valid JSON', status: 'error' }),
      ],
      tools,
      phase: 'test',
    });
    // The whole replayed input: the stored ids and the reasoning items stay as streamed.
    expect(bodies[1]?.input).toEqual([
      { type: 'message', role: 'user', content: 'go' }, reasoningItem, encryptedItem, messageItem, okItem, { ...cutItem, arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_ok', output: 'ok' }, { type: 'function_call_output', call_id: 'call_cut', output: 'not valid JSON' },
    ]);
    const replayedCalls = (bodies[1]?.input as Array<{ type: string; call_id?: string; arguments?: string }>)
      .filter((item) => item.type === 'function_call');
    expect(replayedCalls.map((call) => [call.call_id, call.arguments])).toEqual([
      ['call_ok', '{"sections":{"technical":"x"}}'],
      ['call_cut', '{}'],
    ]);
  });

  it('isolates third-party endpoints from ambient OPENAI_ORGANIZATION / OPENAI_ORG_ID / OPENAI_PROJECT_ID env vars unless set in requestHeaders', async () => {
    vi.stubEnv('OPENAI_ORGANIZATION', 'org-ambient');
    vi.stubEnv('OPENAI_ORG_ID', 'org-ambient-id');
    vi.stubEnv('OPENAI_PROJECT_ID', 'proj-ambient');
    const [plain, explicit] = parseModelEntries([
      { id: 'p', name: 'p', url: 'http://localhost/v1', model: 'gpt-x', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100 },
      { id: 'x', name: 'x', url: 'http://localhost/v1', model: 'gpt-x', apiType: 'chat-completions', maxInputTokens: 1000, maxOutputTokens: 100, requestHeaders: { 'OpenAI-Organization': 'org-explicit' } },
    ]).entries as OpenAiModelEntry[];
    const seenHeaders: Headers[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { headers?: HeadersInit }) => {
      seenHeaders.push(new Headers(init.headers));
      return new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    await createProviderModelPort(plain, 'key', { budget: calibrateTurnBudget(plain.maxInputTokens) }).generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' });
    await createProviderModelPort(explicit, 'key', { budget: calibrateTurnBudget(explicit.maxInputTokens) }).generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' });
    expect(seenHeaders[0]?.get('openai-organization')).toBeNull();
    expect(seenHeaders[0]?.get('openai-project')).toBeNull();
    expect(seenHeaders[1]?.get('openai-organization')).toBe('org-explicit');
    expect(seenHeaders[1]?.get('openai-project')).toBeNull();
  });

  it('chat completions replays duplicate provider tool_call ids with distinct ids and empty arguments on the duplicate', async () => {
    const [entry] = parseModelEntries([{
      id: 'e',
      name: 'e',
      url: 'http://localhost/v1',
      model: 'gpt-x',
      apiType: 'chat-completions',
      maxInputTokens: 1000,
      maxOutputTokens: 100,
    }]).entries as OpenAiModelEntry[];
    const delta = (index: number, id: string, args: string) => ({
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id, type: 'function', function: { name: 'lineage_present_result', arguments: args } }] }, finish_reason: null }],
    });
    const duplicateFrames = [
      delta(0, 'call_dup', '{"sections":{"technical":"x"}}'),
      delta(1, 'call_dup', '{"sections":{"technical":"y"}}'),
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ].map((frame) => ({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', ...frame }));
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      callCount += 1;
      return callCount === 1
        ? replyTo(asksStream(init), [...duplicateFrames, '[DONE]'])
        : new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    const port = createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) });
    const first = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    if (first.status !== 'completed') throw new Error('first turn failed');
    const dupId = first.toolCalls[1].callId;
    expect(first.toolCalls[0]).toMatchObject({ valid: true, callId: 'call_dup' });
    expect(first.toolCalls[1]).toMatchObject({ valid: false, code: 'duplicate_call_id' });
    expect(dupId).not.toBe('call_dup');
    const historyMessages = [
      new HumanMessage('go'),
      transcriptTurn(first.message, first.toolCalls),
      new ToolMessage({ tool_call_id: 'call_dup', content: 'ok' }),
      new ToolMessage({ tool_call_id: dupId, content: 'duplicate', status: 'error' }),
    ];
    assertToolPairingWellFormed(historyMessages);
    await port.generateToolTurn({ messages: historyMessages, tools, phase: 'test' });
    const replayedMessages = bodies[1]?.messages as Array<{ role: string; tool_calls?: unknown; tool_call_id?: string }>;
    const assistant = replayedMessages.find((message) => message.role === 'assistant');
    expect(assistant?.tool_calls).toEqual([
      { id: 'call_dup', type: 'function', function: { name: 'lineage_present_result', arguments: '{"sections":{"technical":"x"}}' } },
      { id: dupId, type: 'function', function: { name: 'lineage_present_result', arguments: '{}' } },
    ]);
    expect(replayedMessages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual([
      'call_dup',
      dupId,
    ]);
  });

  it('responses with store:false replays duplicate provider call_ids with distinct call_ids and empty arguments on the duplicate', async () => {
    const [entry] = parseModelEntries([{
      id: 'e',
      name: 'e',
      url: 'http://localhost/v1',
      model: 'gpt-x',
      apiType: 'responses',
      maxInputTokens: 1000,
      maxOutputTokens: 100,
      requestBody: { store: false },
    }]).entries as OpenAiModelEntry[];
    const firstItem = { id: 'fc_1', type: 'function_call', call_id: 'call_dup', name: 'lineage_present_result', status: 'completed', arguments: '{"sections":{"technical":"x"}}' };
    const dupItem = { id: 'fc_2', type: 'function_call', call_id: 'call_dup', name: 'lineage_present_result', status: 'completed', arguments: '{"sections":{"technical":"y"}}' };
    const reply = (status: string, output: unknown[] = []) => ({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status, output });
    const streamEvents = [
      { type: 'response.created', sequence_number: 0, response: reply('in_progress') },
      { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: { ...firstItem, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'fc_1', output_index: 0, delta: firstItem.arguments },
      { type: 'response.output_item.done', sequence_number: 3, output_index: 0, item: firstItem },
      { type: 'response.output_item.added', sequence_number: 4, output_index: 1, item: { ...dupItem, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 5, item_id: 'fc_2', output_index: 1, delta: dupItem.arguments },
      { type: 'response.output_item.done', sequence_number: 6, output_index: 1, item: dupItem },
      { type: 'response.completed', sequence_number: 7, response: reply('completed', [firstItem, dupItem]) },
    ];
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      callCount += 1;
      return callCount === 1
        ? replyTo(asksStream(init), streamEvents)
        : new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    }));
    const port = createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) });
    const first = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    if (first.status !== 'completed') throw new Error('first turn failed');
    const dupId = first.toolCalls[1].callId;
    expect(first.toolCalls[0]).toMatchObject({ valid: true, callId: 'call_dup' });
    expect(first.toolCalls[1]).toMatchObject({ valid: false, code: 'duplicate_call_id' });
    expect(dupId).not.toBe('call_dup');
    const historyMessages = [
      new HumanMessage('go'),
      transcriptTurn(first.message, first.toolCalls),
      new ToolMessage({ tool_call_id: 'call_dup', content: 'ok' }),
      new ToolMessage({ tool_call_id: dupId, content: 'duplicate', status: 'error' }),
    ];
    assertToolPairingWellFormed(historyMessages);
    await port.generateToolTurn({ messages: historyMessages, tools, phase: 'test' });
    const inputItems = bodies[1]?.input as Array<{ type: string; call_id?: string; arguments?: string }>;
    expect(inputItems).toEqual([
      { type: 'message', role: 'user', content: 'go' }, firstItem, { ...dupItem, call_id: dupId, arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_dup', output: 'ok' }, { type: 'function_call_output', call_id: dupId, output: 'duplicate' },
    ]);
    const replayedCalls = inputItems.filter((item) => item.type === 'function_call');
    expect(replayedCalls.map((call) => [call.call_id, call.arguments])).toEqual([
      ['call_dup', '{"sections":{"technical":"x"}}'],
      [dupId, '{}'],
    ]);
    const replayedOutputs = inputItems.filter((item) => item.type === 'function_call_output');
    expect(replayedOutputs.map((item) => item.call_id)).toEqual(['call_dup', dupId]);
  });
});
