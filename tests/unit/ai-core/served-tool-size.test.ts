/**
 * The tool list a stage serves costs input tokens on every call of that stage. Each stage serves at
 * most the o200k tokens of the recorded baseline; the exploration proposal serves each explanation
 * once, so its two stages serve fewer.
 */
import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import type { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { TOOL_DEFS } from '../../../src/ai/tools/toolDefs';
import { ToolRegistry, filterRegistry, modelToolDefinitions, overrideRegistrySchemas, type RegisteredTool } from '../../../src/ai/tools/registry';
import { getAllowedLmToolNames, type LmStage } from '../../../src/ai/tools/toolPolicy';
import { toModelJsonSchema } from '../../../src/ai/tools/jsonSchema';
import { presentResultSchemaForPhase, StartExplorationFreshProviderInputSchema, StartExplorationHandoffProviderInputSchema, StartExplorationRefineProviderInputSchema } from '../../../src/ai/tools/toolSchemas';

const encoder = new Tiktoken(o200kBase);

const catalog = new ToolRegistry();
for (const def of TOOL_DEFS) {
  catalog.register({ name: def.name, modelDescription: def.modelDescription, inputSchema: def.inputSchema, effect: def.effect, execute: () => { throw new Error('size test'); } } as unknown as RegisteredTool);
}

/** The served tool list in the wire form the stage sends, as o200k tokens. */
function servedTokens(stage: LmStage, overrides?: Map<string, z.ZodType>): number {
  const allowed = filterRegistry(catalog, getAllowedLmToolNames(stage));
  const registry = overrides ? overrideRegistrySchemas(allowed, overrides) : allowed;
  return modelToolDefinitions(registry).reduce((sum, def) => {
    const served = { type: 'function', function: { name: def.name, description: def.description, parameters: toModelJsonSchema(def.inputSchema) } };
    return sum + encoder.encode(JSON.stringify(served)).length;
  }, 0);
}

const served = (name: string, schema: unknown) => new Map([[name, schema as z.ZodType]]);
const start = (schema: unknown) => served('lineage_start_exploration', schema);

describe('served tool list per stage', () => {
  it.each<[string, () => number, number, boolean]>([
    ['discovery with the preview tool', () => servedTokens({ kind: 'discover' }), 2052, false],
    ['discovery without the preview tool', () => servedTokens({ kind: 'discover', preview: false }), 1472, false],
    ['entry, fresh proposal', () => servedTokens({ kind: 'sm_entry' }, start(StartExplorationFreshProviderInputSchema)), 1322, true],
    ['entry, refine', () => servedTokens({ kind: 'sm_entry' }, start(StartExplorationRefineProviderInputSchema)), 1376, true],
    ['synthesis', () => servedTokens({ kind: 'synthesis' }, served('lineage_present_result', presentResultSchemaForPhase('synthesis'))), 690, false],
    ['completed', () => servedTokens({ kind: 'completed' }, start(StartExplorationHandoffProviderInputSchema)), 2342, false],
  ])('%s serves at most its baseline tokens', (_name, tokens, base, mustShrink) => {
    const size = tokens();
    expect(size).toBeLessThanOrEqual(base);
    if (mustShrink) expect(size).toBeLessThan(base);
  });
});
