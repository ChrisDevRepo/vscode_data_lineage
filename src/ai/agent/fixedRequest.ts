/**
 * The fixed part of one hop request: the stage's served system prompt and tool schemas, the part no
 * block budget can shrink. A model whose input window is below it cannot run a hop or the synthesis
 * at all, so the model picker leaves it out (`vscodeLmTransport.ts`). Counted as the port counts a
 * request (`providerModelPort.ts`): the text plus the tools as served, at the session start margin.
 * YAML templates, the hop's own DDL and the memory blocks ride on top and are not counted.
 */
import { toChatTools } from '../model/providerModelPort';
import { buildHostStageSystemPrompt, deriveStagePromptContext } from '../prompting/hostPrompts';
import { START_TOKEN_MARGIN } from '../support/tokenBudget';
import { countTokens } from '../support/tokenCount';
import { modelToolDefinitions, ToolRegistry } from '../tools/registry';
import { TOOL_DEFS } from '../tools/toolDefs';
import type { LmStage } from '../tools/toolPolicy';
import { servedStageRegistry } from './instructionPlan';

/** The two stages whose requests carry the most fixed text: a column-trace hop and the synthesis. */
const FIXED_STAGES: readonly { readonly stage: LmStage; readonly prompt: 'active' | 'synthesis' }[] = [
  { stage: { kind: 'active', mode: 'sm_ct' }, prompt: 'active' },
  { stage: { kind: 'synthesis' }, prompt: 'synthesis' },
];

/** The tool catalog as a registry to be counted, never called. */
function catalogRegistry(): ToolRegistry<string> {
  const registry = new ToolRegistry<string>();
  for (const def of TOOL_DEFS) {
    registry.register({ ...def, execute: () => { throw new Error('fixedRequest: the catalog is counted, not run'); } });
  }
  return registry;
}

/**
 * Tokens the largest fixed part of a hop-stage request takes at {@link START_TOKEN_MARGIN}: the
 * smallest input window that can hold one hop or synthesis request with no history.
 */
export function fixedRequestTokens(): number {
  const context = deriveStagePromptContext(null, null);
  const catalog = catalogRegistry();
  /** Classification `both` keeps every angle in the served submission schema: the widest a hop is served. */
  const facts = { classification: 'both' } as const;
  return Math.max(...FIXED_STAGES.map(({ stage, prompt }) => {
    const served = toChatTools(modelToolDefinitions(servedStageRegistry({ stage, registry: catalog, facts })));
    return countTokens(`${buildHostStageSystemPrompt(prompt, context, 'ct')}\n${JSON.stringify(served)}`, START_TOKEN_MARGIN);
  }));
}
