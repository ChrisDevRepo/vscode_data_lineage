/**
 * Content definitions served from `assets/aiOutputTemplates.yaml` (`definitions`). The report
 * instruction keys stay separate. Routing, tool choice, the JSON message, rejection and repair
 * stay in code. Each key is marked `shared`, `bb` or `ct` in the file.
 *
 * The fallback text is the built-in wording. Activation and an overlay call
 * {@link applyOutputDefinitions}; a prompt or schema slot reads {@link definitionText} when it
 * serves, so the overlay replaces the built-in sentence.
 */
import { globalRegistry, type ZodType } from 'zod';
import { applyColumnTransformSides, COLUMN_TRANSFORM_CLASSES, type ColumnTransformClass } from '../../engine/shared/bridgeContract';

export const OUTPUT_DEFINITION_KEYS = [
  'evidence_grounding',
  'calculation_grounding',
  'column_trace_details',
  'column_transform_classes',
  'upstream_column_kinds',
] as const;

export type OutputDefinitionKey = typeof OUTPUT_DEFINITION_KEYS[number];

export interface OutputDefinitionPatch {
  readonly text?: string;
  readonly sides?: Readonly<Partial<Record<string, 'DIRECT' | 'INDIRECT'>>>;
}

const FALLBACK_TEXT: Readonly<Record<OutputDefinitionKey, string>> = {
  evidence_grounding: 'Ground claims in supplied evidence: do not infer execution counts, uniqueness, validity policy or business obligations without evidence.',
  calculation_grounding: 'Ground claims in supplied evidence; explain a calculation only from its supplied defining expression.',
  column_trace_details: 'explain bindings, each captured calculation and intermediate result, predicates and relevant conversions in detailed Steps instead.',
  column_transform_classes: 'Classify this source column\u2019s own role for out_col, end to end; omit when SQL does not determine it. '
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
};

/** Built-in sides: pass_through, compute and aggregate direct; combine and filter indirect. */
const FALLBACK_SIDES: Readonly<Record<ColumnTransformClass, 'DIRECT' | 'INDIRECT'>> = {
  pass_through: 'DIRECT',
  compute: 'DIRECT',
  aggregate: 'DIRECT',
  combine: 'INDIRECT',
  filter: 'INDIRECT',
};

const text: Record<OutputDefinitionKey, string> = { ...FALLBACK_TEXT };
const sides: Record<ColumnTransformClass, 'DIRECT' | 'INDIRECT'> = { ...FALLBACK_SIDES };
const described = new Map<OutputDefinitionKey, ZodType>();

/** Bumped when served definition text changes, so a cached JSON Schema is rebuilt. */
export let outputDefinitionEpoch = 0;

function isKey(key: string): key is OutputDefinitionKey {
  return (OUTPUT_DEFINITION_KEYS as readonly string[]).includes(key);
}

function publish(): void {
  for (const [key, schema] of described) globalRegistry.add(schema, { description: text[key] });
  applyColumnTransformSides(sides);
  outputDefinitionEpoch += 1;
}

/** The sentence a prompt or `.describe()` slot serves for `definitions.<key>`. */
export function definitionText(key: OutputDefinitionKey): string {
  return text[key];
}

/**
 * Remembers the schema node whose description is `definitions.<key>`, so a later overlay updates
 * the sentence `toJSONSchema` serves without rebuilding the tool schema.
 */
export function registerDefinitionSchema(key: OutputDefinitionKey, schema: ZodType): void {
  described.set(key, schema);
  globalRegistry.add(schema, { description: text[key] });
}

/**
 * Applies definition `text` and column-class `sides` from a parsed template file. Unknown keys are
 * returned and not applied. A missing patch leaves the current sentence and side.
 */
export function applyOutputDefinitions(defs: Readonly<Record<string, OutputDefinitionPatch>> | undefined): string[] {
  if (!defs) return [];
  const unknown: string[] = [];
  for (const [key, patch] of Object.entries(defs)) {
    if (!isKey(key)) {
      unknown.push(key);
      continue;
    }
    if (typeof patch.text === 'string') text[key] = patch.text.trim();
    if (key === 'column_transform_classes' && patch.sides) {
      for (const name of COLUMN_TRANSFORM_CLASSES) {
        const side = patch.sides[name];
        if (side === 'DIRECT' || side === 'INDIRECT') sides[name] = side;
      }
    }
  }
  publish();
  return unknown;
}

/** Restores the built-in sentences and the column-transform sides. */
export function resetOutputDefinitions(): void {
  for (const key of OUTPUT_DEFINITION_KEYS) text[key] = FALLBACK_TEXT[key];
  for (const name of COLUMN_TRANSFORM_CLASSES) sides[name] = FALLBACK_SIDES[name];
  publish();
}
