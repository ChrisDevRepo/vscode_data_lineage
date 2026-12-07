import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { assertToolPairingWellFormed } from '../../../src/ai/model/messageWellFormed';
import { transcriptTurn } from '../../../src/ai/model/modelPort';
import { STRUCTURED_OUTPUT_TOOL, StructuredOutputError } from '../../../src/ai/providers/structuredOutput';
import { ProviderModelPort } from '../../../src/ai/model/providerModelPort';
import { parseModelEntries, type OpenAiModelEntry } from '../../../src/ai/providers/modelEntries';
import { createProviderModelPort } from '../../../src/ai/providers/openAiTransport';
import { calibrateTurnBudget } from '../../../src/ai/support/tokenBudget';
import { scriptedChat } from './helpers/scriptedChat';
import { rejectionFromZodError } from '../../../src/ai/support/toolErrorEnvelope';
import { asksStream, replyTo } from '../../harness/providerReply';

/**
 * Pins the streamed tool-call decode of the provider port: a call whose arguments are not valid
 * JSON must not end the turn. It reaches the tool boundary with the text as streamed, and that
 * boundary rejects it by call id. A replayed turn goes out with empty JSON-object arguments for such
 * a call and for a duplicate call id (providers reject a history call whose arguments are no JSON),
 * on both API types.
 */
const schema = z.object({ sections: z.object({ technical: z.string() }) });

function portStreaming(argChunks: string[], toolName = 'lineage_present_result'): ProviderModelPort {
  return new ProviderModelPort(scriptedChat([
    ...argChunks.map((args, index) => new AIMessageChunk({
      content: '',
      tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id: index === 0 ? 'call_1' : undefined, name: index === 0 ? toolName : undefined, args }],
    })),
    new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
  ]), { budget: calibrateTurnBudget(0) });
}

const turn = (port: ProviderModelPort) => port.generateToolTurn({
  messages: [],
  tools: [{ name: 'lineage_present_result', description: 'd', inputSchema: schema }],
  phase: 'test',
});

describe('ProviderModelPort streamed tool-call arguments', () => {
  it('hands a call with arguments that are not valid JSON to the boundary, which rejects it by id', async () => {
    const result = await turn(portStreaming(['{"sections":{"technical":"cu']));
    expect(result.status).toBe('completed');
    const call = result.toolCalls[0];
    expect(call).toMatchObject({ valid: true, callId: 'call_1', toolName: 'lineage_present_result', input: '{"sections":{"technical":"cu' });
    const parsed = schema.safeParse((call as { input: unknown }).input);
    expect(parsed.success).toBe(false);
    const rejection = rejectionFromZodError(parsed.error!, { code: 'invalid_input', input: (call as { input: unknown }).input, schema });
    expect(rejection.errors).toEqual([{ path: '', code: 'json_text', types: ['object'], stated: true }]);
  });

  it('still decodes arguments that are valid JSON, across chunks', async () => {
    const result = await turn(portStreaming(['{"sections":{"tech', 'nical":"x"}}']));
    expect(result.toolCalls[0]).toMatchObject({ valid: true, callId: 'call_1', input: { sections: { technical: 'x' } } });
  });

  it('replays a malformed call with empty arguments, not as LangChain completes it, and a valid call unchanged', async () => {
    const cut = '{"sections":{"technical":"cu';
    const result = await turn(portStreaming([cut]));
    if (result.status !== 'completed') throw new Error('turn failed');
    // LangChain completes the cut text into an object; the replayed turn must not carry that.
    expect(result.message.tool_calls?.[0]?.args).toEqual({ sections: { technical: 'cu' } });
    const replayed = transcriptTurn(result.message, result.toolCalls);
    expect(replayed.tool_calls).toEqual([{ id: 'call_1', name: 'lineage_present_result', args: {}, type: 'tool_call' }]);

    const valid = await turn(portStreaming(['{"sections":{"technical":"x"}}']));
    if (valid.status !== 'completed') throw new Error('turn failed');
    expect(transcriptTurn(valid.message, valid.toolCalls)).toBe(valid.message);

    // A JSON string literal parses, but is no object: it replays as empty arguments too.
    const literal = await turn(portStreaming(['"abc"']));
    if (literal.status !== 'completed') throw new Error('turn failed');
    expect(transcriptTurn(literal.message, literal.toolCalls).tool_calls?.[0]?.args).toEqual({});
  });

  it('files a structured output with malformed arguments as a structured rejection, not a SyntaxError', async () => {
    const error = await portStreaming(['{"sections":{"technical":"cu'], STRUCTURED_OUTPUT_TOOL)
      .generateStructured({ messages: [], schema, phase: 'test' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StructuredOutputError);
    expect((error as StructuredOutputError).code).toBe('invalid_structured_output');
    expect((error as StructuredOutputError).reason).toContain('`"}}`');
  });

  it('disambiguates a repeated tool_call id so transcriptTurn and paired ToolMessages satisfy 1:1 pairing', async () => {
    const port = new ProviderModelPort(scriptedChat([
      new AIMessageChunk({
        content: '',
        tool_call_chunks: [
          { type: 'tool_call_chunk', index: 0, id: 'call_dup', name: 'lineage_present_result', args: '{"sections":{"technical":"first"}}' },
          { type: 'tool_call_chunk', index: 1, id: 'call_dup', name: 'lineage_present_result', args: '{"sections":{"technical":"second"}}' },
        ],
      }),
      new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
    ]), { budget: calibrateTurnBudget(0) });
    const result = await turn(port);
    if (result.status !== 'completed') throw new Error('turn failed');
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]).toMatchObject({
      valid: true,
      callId: 'call_dup',
      toolName: 'lineage_present_result',
      input: { sections: { technical: 'first' } },
    });
    expect(result.toolCalls[1]).toMatchObject({
      valid: false,
      code: 'duplicate_call_id',
      toolName: 'lineage_present_result',
    });
    const dupCallId = result.toolCalls[1].callId;
    expect(dupCallId).not.toBe('call_dup');

    const replayed = transcriptTurn(result.message, result.toolCalls);
    expect(replayed.tool_calls).toEqual([
      { id: 'call_dup', name: 'lineage_present_result', args: { sections: { technical: 'first' } }, type: 'tool_call' },
      { id: dupCallId, name: 'lineage_present_result', args: {}, type: 'tool_call' },
    ]);
    expect(() => assertToolPairingWellFormed([
      new HumanMessage('go'),
      replayed,
      new ToolMessage({ tool_call_id: 'call_dup', content: 'ok' }),
      new ToolMessage({ tool_call_id: dupCallId, content: 'duplicate', status: 'error' }),
    ])).not.toThrow();
  });

  it('avoids colliding with another emitted tool_call id when minting a duplicate id', async () => {
    const port = new ProviderModelPort(scriptedChat([
      new AIMessageChunk({
        content: '',
        tool_call_chunks: [
          { type: 'tool_call_chunk', index: 0, id: 'call_dup', name: 'lineage_present_result', args: '{"sections":{"technical":"a"}}' },
          { type: 'tool_call_chunk', index: 1, id: 'call_dup', name: 'lineage_present_result', args: '{"sections":{"technical":"b"}}' },
          { type: 'tool_call_chunk', index: 2, id: 'call_dup_dup_1', name: 'lineage_present_result', args: '{"sections":{"technical":"c"}}' },
        ],
      }),
      new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
    ]), { budget: calibrateTurnBudget(0) });
    const result = await turn(port);
    if (result.status !== 'completed') throw new Error('turn failed');
    const ids = result.toolCalls.map((call) => call.callId);
    expect(new Set(ids).size).toBe(3);
    expect(result.toolCalls[0]).toMatchObject({ valid: true, callId: 'call_dup' });
    expect(result.toolCalls[1]).toMatchObject({ valid: false, code: 'duplicate_call_id' });
    expect(result.toolCalls[2]).toMatchObject({ valid: true, callId: 'call_dup_dup_1' });
  });

  it('assertToolPairingWellFormed rejects an AIMessage with duplicate tool_calls[].id or duplicate ToolMessages', () => {
    const duplicateAssistant = new AIMessage({
      content: '',
      tool_calls: [
        { id: 'call_dup', name: 'lineage_present_result', args: { sections: { technical: 'a' } }, type: 'tool_call' },
        { id: 'call_dup', name: 'lineage_present_result', args: { sections: { technical: 'b' } }, type: 'tool_call' },
      ],
    });
    expect(() => assertToolPairingWellFormed([
      new HumanMessage('go'),
      duplicateAssistant,
      new ToolMessage({ tool_call_id: 'call_dup', content: 'ok' }),
    ])).toThrow(/duplicate/i);
    expect(() => assertToolPairingWellFormed([
      new HumanMessage('go'),
      duplicateAssistant,
      new ToolMessage({ tool_call_id: 'call_dup', content: 'ok' }),
      new ToolMessage({ tool_call_id: 'call_dup', content: 'dup', status: 'error' }),
    ])).toThrow(/duplicate/i);

    const singleAssistant = new AIMessage({
      content: '',
      tool_calls: [
        { id: 'call_1', name: 'lineage_present_result', args: { sections: { technical: 'a' } }, type: 'tool_call' },
      ],
    });
    expect(() => assertToolPairingWellFormed([
      new HumanMessage('go'),
      singleAssistant,
      new ToolMessage({ tool_call_id: 'call_1', content: 'ok' }),
      new ToolMessage({ tool_call_id: 'call_1', content: 'extra' }),
    ])).toThrow(/duplicate/i);
  });
});

const API_TYPES = ['chat-completions', 'responses'] as const;
type ApiType = (typeof API_TYPES)[number];
const CUT = '{"sections":{"technical":"cu';
const OK = '{"sections":{"technical":"x"}}';
const tools = [{ name: 'lineage_present_result', description: 'd', inputSchema: schema }];

afterEach(() => { vi.unstubAllGlobals(); });

function entryOf(apiType: ApiType): OpenAiModelEntry {
  return parseModelEntries([{
    id: 'e', name: 'e', url: 'http://localhost/v1', model: 'gpt-x', apiType, maxInputTokens: 1000, maxOutputTokens: 100,
    ...(apiType === 'responses' ? { requestBody: { store: false } } : {}),
  }]).entries[0] as OpenAiModelEntry;
}

/** The calls and tool results a request body replays: `{ id, name, arguments }` and the result ids. */
function replayedIn(apiType: ApiType, body: Record<string, unknown>) {
  if (apiType === 'chat-completions') {
    const messages = body.messages as Array<{ role: string; tool_call_id?: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }>;
    return {
      calls: messages.flatMap((message) => message.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments })),
      results: messages.filter((message) => message.role === 'tool').map((message) => message.tool_call_id),
    };
  }
  const input = body.input as Array<{ type: string; call_id?: string; name?: string; arguments?: string }>;
  return {
    calls: input.filter((item) => item.type === 'function_call').map((call) => ({ id: call.call_id, name: call.name, arguments: call.arguments })),
    results: input.filter((item) => item.type === 'function_call_output').map((item) => item.call_id),
  };
}

/** Streams `frames` for the first request, then refuses the second: the first turn's replay is the second body. */
function endpointReplying(frames: readonly (Record<string, unknown> | '[DONE]')[]): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return bodies.length === 1
      ? replyTo(asksStream(init), frames)
      : new Response('{"error":{"message":"stop"}}', { status: 400, headers: { 'content-type': 'application/json' } });
  }));
  return bodies;
}

const chatFrames = (calls: Array<[string, string]>) => [
  ...calls.map(([id, args], index) => ({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id, type: 'function', function: { name: 'lineage_present_result', arguments: args } }] }, finish_reason: null }] })),
  { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
].map((frame) => ({ id: 'c', object: 'chat.completion.chunk', model: 'gpt-x', ...frame }));

function responsesFrames(calls: Array<[string, string]>) {
  const items = calls.map(([id, args], index) => ({ id: `fc_${index}`, type: 'function_call', call_id: id, name: 'lineage_present_result', status: 'completed', arguments: args }));
  const reply = (status: string, output: unknown[] = []) => ({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status, output });
  return [
    { type: 'response.created', sequence_number: 0, response: reply('in_progress') },
    ...items.flatMap((item, index) => [
      { type: 'response.output_item.added', sequence_number: 1 + 3 * index, output_index: index, item: { ...item, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 2 + 3 * index, item_id: item.id, output_index: index, delta: item.arguments },
      { type: 'response.output_item.done', sequence_number: 3 + 3 * index, output_index: index, item },
    ]),
    { type: 'response.completed', sequence_number: 99, response: reply('completed', items) },
  ];
}

const framesOf = (apiType: ApiType, calls: Array<[string, string]>) =>
  (apiType === 'responses' ? responsesFrames(calls) : [...chatFrames(calls), '[DONE]' as const]);

/** The second request body: the first turn streamed `calls`, its tool results follow, `own` marks it as this entry's turn. */
async function replayOf(apiType: ApiType, calls: Array<[string, string]>, results: Array<[string, string, boolean]>, own: boolean) {
  const bodies = endpointReplying(framesOf(apiType, calls));
  const entry = entryOf(apiType);
  const port = createProviderModelPort(entry, 'key', { budget: calibrateTurnBudget(entry.maxInputTokens) });
  const first = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
  if (first.status !== 'completed') throw new Error('first turn failed');
  if (!own) delete first.message.response_metadata.entryId;
  const dupId = first.toolCalls[1].callId;
  const messages = [
    new HumanMessage('go'),
    transcriptTurn(first.message, first.toolCalls),
    ...results.map(([id, content, error]) => new ToolMessage({ tool_call_id: id === 'dup' ? dupId : id, content, ...(error ? { status: 'error' as const } : {}) })),
  ];
  assertToolPairingWellFormed(messages);
  await port.generateToolTurn({ messages, tools, phase: 'test' });
  return { first, dupId, sent: replayedIn(apiType, bodies[1]!) };
}

describe('OpenAI transport replay of a malformed or duplicate tool call', () => {
  it.each(API_TYPES.flatMap((apiType) => [[apiType, false], [apiType, true]] as const))(
    '%s replays a cut call with empty object arguments, beside the valid call (own turn: %s)',
    async (apiType, own) => {
      const { sent } = await replayOf(apiType, [['call_ok', OK], ['call_cut', CUT]], [['call_ok', 'ok', false], ['call_cut', 'rejected', true]], own);
      expect(sent.calls).toEqual([
        { id: 'call_ok', name: 'lineage_present_result', arguments: OK },
        { id: 'call_cut', name: 'lineage_present_result', arguments: '{}' },
      ]);
      expect(sent.results).toEqual(['call_ok', 'call_cut']);
    },
  );

  it.each(API_TYPES)('%s replays a duplicate provider call id with a distinct id and empty arguments on the duplicate', async (apiType) => {
    const { first, dupId, sent } = await replayOf(apiType, [['call_dup', OK], ['call_dup', '{"sections":{"technical":"y"}}']], [['call_dup', 'ok', false], ['dup', 'duplicate', true]], true);
    expect(first.toolCalls[0]).toMatchObject({ valid: true, callId: 'call_dup' });
    expect(first.toolCalls[1]).toMatchObject({ valid: false, code: 'duplicate_call_id' });
    expect(dupId).not.toBe('call_dup');
    expect(sent.calls).toEqual([
      { id: 'call_dup', name: 'lineage_present_result', arguments: OK },
      { id: dupId, name: 'lineage_present_result', arguments: '{}' },
    ]);
    expect(sent.results).toEqual(['call_dup', dupId]);
  });
});
