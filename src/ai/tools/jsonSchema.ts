/**
 * Zod → model-facing JSON Schema. `z.toJSONSchema` is the single projection source; the served
 * view drops the value bounds that the OpenAI, Azure and Anthropic strict subsets reject. The Zod
 * parse still enforces them, and rejection text reads them from the input schema.
 */
import { z } from 'zod';

type JsonSchemaNode = Record<string, unknown>;

/** Keyed by schema instance: the wording is fixed by the schema's template revision. */
const modelJsonSchemaCache = new WeakMap<z.ZodType, JsonSchemaNode>();

/** Value bounds outside the strict subsets. */
const STRICT_UNSUPPORTED_BOUNDS = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems'] as const;

function dropStrictUnsupportedBounds({ jsonSchema }: { jsonSchema: JsonSchemaNode }): void {
  for (const keyword of STRICT_UNSUPPORTED_BOUNDS) delete jsonSchema[keyword];
}

/**
 * Generates the served model-facing JSON Schema fragment (strict-subset keywords, no dialect
 * marker) for a tool's Zod input schema.
 */
export function toModelJsonSchema(schema: z.ZodType): JsonSchemaNode {
  const cached = modelJsonSchemaCache.get(schema);
  if (cached) return cached;
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'throw',
    override: dropStrictUnsupportedBounds,
  }) as JsonSchemaNode;
  const fragment = { ...raw };
  delete fragment.$schema;
  modelJsonSchemaCache.set(schema, fragment);
  return fragment;
}
