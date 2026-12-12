/**
 * Content definitions served from `assets/aiOutputTemplates.yaml` (`definitions`). The report
 * instruction keys stay separate. Routing, tool choice, the JSON message, rejection and repair
 * stay in code. Each key is marked `shared`, `bb` or `ct` in the file.
 *
 * Each turn reads its own immutable definitions. Shared schema nodes store only definition keys.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ZodType } from 'zod';
import type { AiOutputTemplateSet } from '../session/types';

export const OUTPUT_DEFINITION_KEYS = [
  'evidence_grounding',
  'calculation_grounding',
  'column_trace_details',
  'column_transform_classes',
  'upstream_column_kinds',
] as const;

export type OutputDefinitionKey = typeof OUTPUT_DEFINITION_KEYS[number];

/** Complete wording for one resolved template set. */
export type OutputDefinitions = Readonly<Record<OutputDefinitionKey, string>>;

/** Defaults for hosts starting without a template file. */
export const DEFAULT_OUTPUT_DEFINITIONS: OutputDefinitions = Object.freeze({
  evidence_grounding: 'Ground claims in supplied evidence: do not infer execution counts, uniqueness, validity policy or business obligations without evidence.',
  calculation_grounding: 'Ground claims in supplied evidence; explain a calculation only from its supplied defining expression.',
  column_trace_details: 'explain bindings, each captured calculation and intermediate result, predicates and relevant conversions in detailed Steps instead.',
  column_transform_classes: 'Classify this source column\u2019s own role for out_col, end to end; send [] when SQL does not determine it. '
    + 'pass_through: out_col takes this column\u2019s value unchanged. compute: input of the expression that yields out_col, including a CASE condition operand. aggregate: argument of the aggregate that yields out_col. '
    + 'combine: join, grouping, partition or ordering key. filter: predicate '
    + 'selecting contributing rows. Grouping, partition and ordering keys are not aggregate value inputs; '
    + 'display-only sorting contributes no role. '
    + 'A column that is no input of the expression or aggregate that yields out_col takes only combine or filter, even when an expression or aggregate changes it first.',
  upstream_column_kinds: 'List each source column that determines out_col, of two kinds. '
    + 'Direct: its value flows into out_col (operands of its expression, an aggregate\u2019s argument, caller-bound value inputs). '
    + 'Indirect: it only joins, filters, groups, partitions or orders rows; list it with transforms combine or filter. '
    + 'Exclude unused expressions. The entry\u2019s own writes_to column is never a source, even when a predicate compares incoming rows with its existing values; state that comparison in the section fields. Every other join or filter column stays listed. Resolve parameters and computed aliases to their source columns. '
    + '[] only when out_col has no in-scope source: no column computes it, or its source lies outside the approved scope.',
});

interface TemplateOwner {
  readonly templateSet: AiOutputTemplateSet;
}

const active = new AsyncLocalStorage<{ owner: TemplateOwner; snapshot: AiOutputTemplateSet }>();
const described = new WeakMap<object, OutputDefinitionKey>();

/** Snapshot the session's templates for one turn, including asynchronous continuations. */
export function withOutputTemplates<T>(owner: TemplateOwner, run: () => T): T {
  return active.run({ owner, snapshot: owner.templateSet }, run);
}

/** Read the turn's revision only for its owner. A reload applies to subsequent turns. */
export function currentOutputTemplates(owner: TemplateOwner): AiOutputTemplateSet {
  const turn = active.getStore();
  return turn?.owner === owner ? turn.snapshot : owner.templateSet;
}

/** The immutable key for the current turn's schema caches. */
export function currentOutputDefinitions(): OutputDefinitions {
  return active.getStore()?.snapshot.definitions ?? DEFAULT_OUTPUT_DEFINITIONS;
}

/** The sentence a prompt or description slot serves for `definitions.<key>`. */
export function definitionText(key: OutputDefinitionKey): string {
  return currentOutputDefinitions()[key];
}

/** Associates a shared Zod node with its YAML key without storing viewer text on the node. */
export function registerDefinitionSchema(key: OutputDefinitionKey, schema: ZodType): void {
  described.set(schema, key);
}

/** The YAML key supplying this node's description, if any. */
export function schemaDefinitionKey(schema: object): OutputDefinitionKey | undefined {
  return described.get(schema);
}
