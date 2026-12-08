import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { buildAiToolRegistry } from '../../../src/ai/tools/toolProvider';
import { compileInstructionPlan, explorationFacts } from '../../../src/ai/agent/instructionPlan';
import { executeToolAttempt, initialToolPhaseAttemptState } from '../../../src/ai/agent/toolAttempt';
import type { AiSession } from '../../../src/ai/session/session';
import { TurnEventSink } from '../../../src/ai/runtime/turnEventSink';
import type { LmStage } from '../../../src/ai/tools/toolPolicy';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import { modelUserMessage } from '../../../src/ai/model/modelPort';
import { StartExplorationFreshProviderInputSchema } from '../../../src/ai/tools/toolSchemas';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { asksStream, replyTo } from '../../harness/providerReply';

type Body = Record<string, any>;
const entry = { id: 'an', name: 'An', provider: 'anthropic', model: 'claude-sonnet-4-5', maxOutputTokens: 100 } as NamedModelEntry;
afterEach(() => vi.unstubAllGlobals());

const reply = (streamed: boolean) => replyTo(streamed, [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: entry.model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
  { type: 'message_stop' },
]);

const STAGES: Array<[string, LmStage]> = [
  ['discover', { kind: 'discover' }],
  ['sm_entry', { kind: 'sm_entry' }],
  ['active', { kind: 'active', mode: 'sm_bb' }],
  ['synthesis', { kind: 'synthesis' }],
  ['completed', { kind: 'completed' }],
];

async function firstBody(stage: LmStage): Promise<Body> {
  const bodies: Body[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? '{}'));
    return reply(asksStream(init));
  }));
  const budget = shippedTurnBudget(0);
  const model = createNamedModelPort(entry, { kind: 'api-key', apiKey: 'test-key' }, undefined, { budget });
  const registry = buildAiToolRegistry(() => ({}) as AiSession, {} as never, () => undefined, { budget, analysisConfig: () => DEFAULT_CONFIG, authorName: 'An' });
  const forced = stage.kind === 'active' || stage.kind === 'synthesis';
  const plan = compileInstructionPlan({
    kind: 'converse', stage, registry, messages: [modelUserMessage('go')], sink: new TurnEventSink(() => undefined),
    ...(forced ? { facts: explorationFacts('bb', undefined, { classification: 'both' }) } : {}),
    ...(stage.kind === 'sm_entry' || stage.kind === 'completed'
      ? { toolSchemaOverrides: new Map([['lineage_start_exploration', StartExplorationFreshProviderInputSchema]]) }
      : {}),
    ...(forced ? { toolChoice: 'required' as const } : {}),
  });
  await executeToolAttempt(model, plan, { priorState: initialToolPhaseAttemptState(plan.frame.phase) });
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

function walk(node: unknown, visit: (node: Body) => void): void {
  if (Array.isArray(node)) node.forEach((item) => walk(item, visit));
  else if (node && typeof node === 'object') {
    visit(node as Body);
    Object.values(node).forEach((value) => walk(value, visit));
  }
}

/** Keywords the strict grammar refuses or limits: `docs/build-with-claude/structured-outputs`. */
const UNSUPPORTED = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'oneOf', 'not'];

/** What each stage serves, in the registry's order, and which of those tools end its step. */
const READS = ['lineage_get_context', 'lineage_get_screen_state', 'lineage_search_objects', 'lineage_get_scope_bundle', 'lineage_search_ddl', 'lineage_get_object_detail', 'lineage_detect_graph_patterns', 'lineage_get_trace', 'lineage_get_path'];
const EXPECTED: Record<string, { tools: string[]; strict: string[] }> = {
  discover: { tools: [...READS, 'lineage_create_graph_preview'], strict: [] },
  sm_entry: { tools: ['lineage_get_screen_state', 'lineage_search_objects', 'lineage_get_object_detail', 'lineage_start_exploration'], strict: ['lineage_start_exploration'] },
  active: { tools: ['lineage_submit_findings', 'lineage_get_neighbor_columns'], strict: ['lineage_submit_findings'] },
  synthesis: { tools: ['lineage_present_result'], strict: ['lineage_present_result'] },
  completed: { tools: [...READS, 'lineage_present_result', 'lineage_start_exploration'], strict: ['lineage_present_result', 'lineage_start_exploration'] },
};
const sorted = (names: string[]) => [...names].sort();

/**
 * Pins the Anthropic tool request of every stage. Anthropic compiles each strict tool schema into a
 * grammar and answers 400 "The compiled grammar is too large" when a request's grammars are too
 * large (an internal limit; the documented explicit limits are asserted below). Its advice is to
 * mark only the critical tools strict: here the tools that end the stage's step. A forced tool
 * choice goes as `auto`, and no served schema holds a keyword the strict grammar refuses.
 */
describe('named Anthropic tool bodies per stage', () => {
  it.each(STAGES)('%s sends strict only on the step-ending tools', async (name, stage) => {
    const body = await firstBody(stage);
    const tools = body.tools as Body[];
    const expected = EXPECTED[name]!;
    expect(sorted(tools.map((tool) => tool.name))).toEqual(sorted(expected.tools));
    expect(sorted(tools.filter((tool) => tool.strict === true).map((tool) => tool.name))).toEqual(sorted(expected.strict));
    expect(tools.filter((tool) => tool.strict !== undefined && tool.strict !== true)).toEqual([]);
    expect(body.tool_choice).toEqual({ type: 'auto' });
  });

  it.each(STAGES)('%s serves no keyword the strict grammar refuses and stays inside the documented limits', async (_name, stage) => {
    const tools = (await firstBody(stage)).tools as Body[];
    const refused: string[] = [];
    let optional = 0;
    let unions = 0;
    for (const tool of tools) {
      walk(tool.input_schema, (node) => {
        refused.push(...UNSUPPORTED.filter((keyword) => keyword in node).map((keyword) => `${tool.name}.${keyword}`));
        if (typeof node.minItems === 'number' && node.minItems > 1) refused.push(`${tool.name}.minItems`);
        if (node.type === 'object' && node.additionalProperties !== false) refused.push(`${tool.name}.additionalProperties`);
        if (tool.strict !== true) return;
        const required = new Set<string>(node.required ?? []);
        optional += Object.keys(node.properties ?? {}).filter((key) => !required.has(key)).length;
        if (node.anyOf || Array.isArray(node.type)) unions += 1;
      });
    }
    expect(refused).toEqual([]);
    expect(tools.filter((tool) => tool.strict === true).length).toBeLessThanOrEqual(20);
    expect(optional).toBeLessThanOrEqual(24);
    expect(unions).toBeLessThanOrEqual(16);
  });
});
