import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { StructuredOutputError } from '../../../src/ai/providers/structuredOutput';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { toModelJsonSchema } from '../../../src/ai/tools/jsonSchema';
import { buildAiToolRegistry } from '../../../src/ai/tools/toolProvider';
import { compileInstructionPlan, explorationFacts } from '../../../src/ai/agent/instructionPlan';
import { executeToolAttempt, initialToolPhaseAttemptState } from '../../../src/ai/agent/toolAttempt';
import type { AiSession } from '../../../src/ai/session/session';
import { TurnEventSink } from '../../../src/ai/runtime/turnEventSink';
import type { LmStage } from '../../../src/ai/tools/toolPolicy';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import { modelUserMessage } from '../../../src/ai/model/modelPort';
import { StartExplorationHandoffProviderInputSchema } from '../../../src/ai/tools/toolSchemas';
import { shippedTurnBudget } from '../../harness/turnBudget';
import type { WireRecord } from '../../../src/ai/observability/wireLog';
import { asksStream, replyTo } from '../../harness/providerReply';

/**
 * Pins the strict JSON the named providers request through their LangChain class: every tool goes
 * out with `strict: true` (Anthropic through the same `callOptions` form, on every tool of every
 * stage), and a structured result is the output format's JSON text
 * (`text.format` json_schema on OpenAI and Azure, `output_config.format` on Anthropic), never a
 * forced synthetic tool call. The wire capture records both. Offline: a stubbed `fetch` answers.
 */
const ENTRIES = {
  azure: { id: 'az', name: 'Az', provider: 'azure', model: 'gpt-x', url: 'https://example.openai.azure.com', maxOutputTokens: 100 },
  openai: { id: 'oa', name: 'Oa', provider: 'openai', model: 'gpt-x', maxOutputTokens: 100 },
  anthropic: { id: 'an', name: 'An', provider: 'anthropic', model: 'claude-haiku-4-5', maxOutputTokens: 100 },
} as unknown as Record<'azure' | 'openai' | 'anthropic', NamedModelEntry>;
type Provider = keyof typeof ENTRIES;
const PROVIDERS = Object.keys(ENTRIES) as Provider[];

const schema = z.object({ a: z.string() });
const tools = [
  { name: 'lineage_present_result', description: 'Present.', inputSchema: z.object({ sections: z.array(z.string()).optional() }) },
  { name: 'lineage_get_trace', description: 'Read.', inputSchema: z.object({ id: z.string() }) },
];

type Body = Record<string, any>;
type Reply = { text?: string; stop?: 'cut' | 'refusal'; call?: string };

function responsesReply({ text, stop, call }: Reply, streamed: boolean): Response {
  const response = (status: string, output: unknown[] = [], extra: Body = {}) => ({ id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-x', status, output, ...extra });
  const message = (content: unknown[]) => ({ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content });
  const frames: Body[] = [{ type: 'response.created', response: response('in_progress') }];
  const output: unknown[] = [];
  if (stop === 'refusal') {
    const part = { type: 'refusal', refusal: 'No.' };
    frames.push(
      { type: 'response.output_item.added', output_index: 0, item: message([]) },
      { type: 'response.content_part.added', output_index: 0, item_id: 'msg_1', content_index: 0, part },
      { type: 'response.refusal.done', output_index: 0, item_id: 'msg_1', content_index: 0, refusal: 'No.' },
      { type: 'response.output_item.done', output_index: 0, item: message([part]) },
    );
    output.push(message([part]));
  } else if (text !== undefined) {
    const part = { type: 'output_text', text, annotations: [] };
    frames.push(
      { type: 'response.output_item.added', output_index: 0, item: message([]) },
      { type: 'response.content_part.added', output_index: 0, item_id: 'msg_1', content_index: 0, part: { ...part, text: '' } },
      { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: text },
      { type: 'response.output_text.done', output_index: 0, item_id: 'msg_1', content_index: 0, text },
      { type: 'response.content_part.done', output_index: 0, item_id: 'msg_1', content_index: 0, part },
      { type: 'response.output_item.done', output_index: 0, item: message([part]) },
    );
    output.push(message([part]));
  } else if (call !== undefined) {
    const item = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lineage_present_result', status: 'completed', arguments: call };
    frames.push(
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: call },
      { type: 'response.output_item.done', output_index: 0, item },
    );
    output.push(item);
  }
  frames.push(stop === 'cut'
    ? { type: 'response.incomplete', response: response('incomplete', output, { incomplete_details: { reason: 'max_output_tokens' } }) }
    : { type: 'response.completed', response: response('completed', output, { usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } }) });
  return replyTo(streamed, frames);
}

function anthropicReply({ text, stop, call }: Reply, streamed: boolean): Response {
  const block = call !== undefined
    ? { start: { type: 'tool_use', id: 'toolu_1', name: 'lineage_present_result', input: {} }, delta: { type: 'input_json_delta', partial_json: call } }
    : { start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: text ?? '' } };
  const reason = stop === 'cut' ? 'max_tokens' : stop === 'refusal' ? 'refusal' : call !== undefined ? 'tool_use' : 'end_turn';
  const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_sequence: null };
  // A tool or structured call is one plain request: its reply is the one message body.
  if (!streamed) {
    const content = call !== undefined ? [{ type: 'tool_use', id: 'toolu_1', name: 'lineage_present_result', input: JSON.parse(call) }] : [{ type: 'text', text: text ?? '' }];
    return Response.json({ ...message, content, stop_reason: reason, usage: { input_tokens: 5, output_tokens: 3 } });
  }
  return replyTo(true, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block.start },
    { type: 'content_block_delta', index: 0, delta: block.delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ]);
}

/** The port over `provider`'s row and the request bodies its stubbed endpoint received. */
function portFor(provider: Provider, reply: Reply, wire?: WireRecord[]) {
  const bodies: Body[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? '{}'));
    return provider === 'anthropic' ? anthropicReply(reply, asksStream(init)) : responsesReply(reply, asksStream(init));
  }));
  const port = createNamedModelPort(ENTRIES[provider], { kind: 'api-key', apiKey: 'test-key' }, {
    budget: shippedTurnBudget(0),
    ...(wire ? { wireLog: (record: WireRecord) => wire.push(record) } : {}),
  }, { environment: 'node' });
  return { port, bodies };
}

const structured = (port: ReturnType<typeof portFor>['port']) => port.generateStructured({ messages: [new HumanMessage('go')], schema, phase: 'test' });
const failureOf = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);

afterEach(() => vi.unstubAllGlobals());

describe.each(PROVIDERS)('named %s strict JSON', (provider) => {
  it('sends strict: true on every tool of a tool turn', async () => {
    const { port, bodies } = portFor(provider, { text: 'ok' });
    await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    const sent = bodies[0]!.tools as Body[];
    expect(sent).toHaveLength(2);
    expect(sent.map((tool) => tool.strict)).toEqual([true, true]);
  });

  it('requests a structured result as the output format, with no synthetic tool and no tool choice', async () => {
    const { port, bodies } = portFor(provider, { text: '{"a":"x"}' });
    await expect(structured(port)).resolves.toEqual({ a: 'x' });
    const body = bodies[0]!;
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    const format = provider === 'anthropic' ? body.output_config.format : body.text.format;
    expect(format.schema).toMatchObject(toModelJsonSchema(schema));
    if (provider === 'anthropic') {
      expect(format.type).toBe('json_schema');
      expect(format.strict).toBeUndefined();
    } else {
      expect(format).toMatchObject({ type: 'json_schema', name: 'structured_output', strict: true });
    }
  });

  it.each([
    ['empty', '{}', 'empty_structured_output'],
    ['cut JSON', '{"a":', 'invalid_structured_output'],
    ['schema-invalid', '{"a":1}', 'invalid_structured_output'],
  ])('reads a %s structured reply as a structured-output rejection', async (_name, text, code) => {
    const error = await failureOf(structured(portFor(provider, { text }).port));
    expect(error).toBeInstanceOf(StructuredOutputError);
    expect((error as StructuredOutputError).code).toBe(code);
  });

  // langchainjs#11924: on Responses `withStructuredOutput` returns the model's JSON without running
  // a Zod schema, so the port's own parse must run it.
  it('runs the contract Zod parse on a structured reply: a refine rejects a schema-valid reply, a default and a transform shape the result', async () => {
    const contract = z.object({ a: z.string().transform((value) => value.toUpperCase()), n: z.number().default(7) }).refine((value) => value.a !== 'BAD', { message: 'a must not be bad' });
    const run = (text: string) => portFor(provider, { text }).port.generateStructured({ messages: [new HumanMessage('go')], schema: contract, phase: 'test' });
    await expect(run('{"a":"x"}')).resolves.toEqual({ a: 'X', n: 7 });
    const error = await failureOf(run('{"a":"bad","n":1}'));
    expect(error).toBeInstanceOf(StructuredOutputError);
    expect((error as StructuredOutputError).code).toBe('invalid_structured_output');
  });

  it('ends a structured call cut at the output limit as output_limit', async () => {
    const error = await failureOf(structured(portFor(provider, { text: '{"a":', stop: 'cut' }).port));
    expect(error).toMatchObject({ code: 'output_limit' });
  });

  it('ends a refused structured call as blocked after one model call', async () => {
    const { port, bodies } = portFor(provider, { stop: 'refusal', text: provider === 'anthropic' ? '' : undefined });
    const error = await failureOf(structured(port));
    expect(error).toMatchObject({ code: 'blocked' });
    expect(bodies).toHaveLength(1);
  });

  it('records the requested enforcement in the wire capture', async () => {
    const wire: WireRecord[] = [];
    const tool = portFor(provider, { text: 'ok' }, wire);
    await tool.port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    const toolRequest = wire.find((record) => record.type === 'wire-request') as Extract<WireRecord, { type: 'wire-request' }>;
    expect(toolRequest.tools.map((entry) => entry.strict)).toEqual([true, true]);

    wire.length = 0;
    await structured(portFor(provider, { text: '{"a":"x"}' }, wire).port);
    const request = wire.find((record) => record.type === 'wire-request') as Extract<WireRecord, { type: 'wire-request' }>;
    expect(request.tools).toEqual([]);
    const format = provider === 'anthropic' ? (request.body?.output_config as Body).format : (request.body?.text as Body).format;
    expect(format.type).toBe('json_schema');
    if (provider !== 'anthropic') expect(format.strict).toBe(true);
  });
});

const STAGES: Array<[string, LmStage]> = [
  ['discover', { kind: 'discover' }],
  ['sm_entry', { kind: 'sm_entry' }],
  ['active', { kind: 'active', mode: 'sm_bb' }],
  ['synthesis', { kind: 'synthesis' }],
  ['completed', { kind: 'completed' }],
];

/** The first Anthropic request body of the real tool attempt of `stage`. */
async function stageBody(stage: LmStage): Promise<Body> {
  const { port, bodies } = portFor('anthropic', { text: 'ok' });
  const budget = shippedTurnBudget(0);
  const registry = buildAiToolRegistry(() => ({}) as AiSession, {} as never, () => undefined, { budget, analysisConfig: () => DEFAULT_CONFIG, authorName: 'An' });
  const forced = stage.kind === 'active' || stage.kind === 'synthesis';
  const plan = compileInstructionPlan({
    kind: 'converse', stage, registry, messages: [modelUserMessage('go')], sink: new TurnEventSink(() => undefined),
    ...(forced ? { facts: explorationFacts('bb', undefined, { classification: 'both' }), toolChoice: 'required' as const } : {}),
    ...(stage.kind === 'completed' ? { toolSchemaOverrides: new Map([['lineage_start_exploration', StartExplorationHandoffProviderInputSchema]]) } : {}),
  });
  await executeToolAttempt(port, plan, { priorState: initialToolPhaseAttemptState(plan.frame.phase) });
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

describe('named Anthropic tool bodies per stage', () => {
  it.each(STAGES)('%s sends strict: true on every tool it serves', async (_name, stage) => {
    const body = await stageBody(stage);
    const sent = body.tools as Body[];
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((tool) => tool.strict !== true).map((tool) => tool.name)).toEqual([]);
    expect(body.tool_choice).toEqual({ type: 'auto' });
  });
});

describe('strict-tool grammar refusal fallback', () => {
  it('answers an over-large strict-tool grammar 400 with one lenient resend that drops strict and completes', async () => {
    const bodies: Body[] = [];
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
      call += 1;
      if (call === 1) {
        return Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'The compiled grammar is too large, which would cause performance issues. Simplify your tool schemas or reduce the number of strict tools.' } },
          { status: 400 },
        );
      }
      return anthropicReply({ call: '{}' }, asksStream(init));
    }));
    const port = createNamedModelPort(ENTRIES.anthropic, { kind: 'api-key', apiKey: 'test-key' }, { budget: shippedTurnBudget(0) }, { environment: 'node' });
    const result = await port.generateToolTurn({ messages: [new HumanMessage('go')], tools, phase: 'test' });
    expect(result.status).toBe('completed');
    expect(bodies).toHaveLength(2);
    expect((bodies[0]!.tools as Body[]).map((tool) => tool.strict)).toEqual([true, true]);
    expect((bodies[1]!.tools as Body[]).map((tool) => tool.strict)).toEqual([undefined, undefined]);
    expect(result.toolCalls).toHaveLength(1);
  });
});
