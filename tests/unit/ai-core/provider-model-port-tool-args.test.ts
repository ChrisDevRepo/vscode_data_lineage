import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { assertToolPairingWellFormed } from '../../../src/ai/model/messageWellFormed';
import { STRUCTURED_OUTPUT_TOOL, StructuredOutputError } from '../../../src/ai/providers/structuredOutput';
import { ProviderModelPort } from '../../../src/ai/model/providerModelPort';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { scriptedChat } from './helpers/scriptedChat';
import { rejectionFromZodError } from '../../../src/ai/support/toolErrorEnvelope';

/**
 * Pins the streamed tool-call decode of the provider port: a call whose arguments are not valid
 * JSON must not end the turn. It reaches the tool boundary with the text as streamed, and that
 * boundary rejects it by call id.
 */
const schema = z.object({ sections: z.object({ technical: z.string() }) });

function portStreaming(argChunks: string[], toolName = 'lineage_present_result'): ProviderModelPort {
  return new ProviderModelPort(scriptedChat([
    ...argChunks.map((args, index) => new AIMessageChunk({
      content: '',
      tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, id: index === 0 ? 'call_1' : undefined, name: index === 0 ? toolName : undefined, args }],
    })),
    new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
  ]), { budget: shippedTurnBudget(0) });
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

  it('gives a call with no id one, in the message and the call, not a provider error', async () => {
    const port = new ProviderModelPort(scriptedChat([
      new AIMessageChunk({ content: '', tool_call_chunks: [{ type: 'tool_call_chunk', index: 0, name: 'lineage_present_result', args: '{"sections":{"technical":"x"}}' }] }),
      new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'tool_calls' } }),
    ]), { budget: shippedTurnBudget(0) });
    const result = await turn(port);
    if (result.status !== 'completed') throw new Error(result.status);
    expect(result.toolCalls[0]).toMatchObject({ valid: true, callId: expect.stringMatching(/./), toolName: 'lineage_present_result' });
    expect(result.message.tool_calls?.map((call) => call.id)).toEqual(result.toolCalls.map((call) => call.callId));
  });

  it('files a structured output with malformed arguments as a structured rejection, not a SyntaxError', async () => {
    const error = await portStreaming(['{"sections":{"technical":"cu'], STRUCTURED_OUTPUT_TOOL)
      .generateStructured({ messages: [], schema, phase: 'test' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StructuredOutputError);
    expect((error as StructuredOutputError).code).toBe('invalid_structured_output');
    expect((error as StructuredOutputError).rejection.reason).toContain('`"}}`');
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

  it('passes the untruncated error message to strictSchemaRefused', async () => {
    const seen: string[] = [];
    const tail = 'strict-schema-refusal-marker';
    const longMsg = `${'x'.repeat(2_500)} ${tail}`;
    const chat = {
      id: 'test',
      identity: { id: 'm', name: 'm', vendor: 'v', family: 'f', version: '1' },
      strictSchemaRefused: (message: string) => { seen.push(message); return message.includes(tail); },
      request: (messages: readonly unknown[]) => ({
        model: {
          bindTools: () => ({
            invoke: async () => {
              throw Object.assign(new Error(longMsg), { status: 400 });
            },
          }),
        },
        messages: [...messages],
        options: { strict: true },
      }),
    };
    const port = new ProviderModelPort(chat as never, { budget: shippedTurnBudget(0) });
    await turn(port).catch(() => undefined);
    expect(seen.some((m) => m.includes(tail))).toBe(true);
  });
});
