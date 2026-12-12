/**
 * Zod → model-facing JSON Schema conversion. Zod 4's `z.toJSONSchema` is the single projection
 * source: runtime declarations keep descriptions, strict-object `additionalProperties:false`,
 * integer semantics and enums. The served view drops the value bounds the OpenAI, Azure and
 * Anthropic strict subsets reject, through the documented `override` hook; the Zod parse keeps
 * enforcing them and the rejection text reads them from {@link toParseJsonSchema}. Only the
 * top-level dialect marker is removed, because VS Code expects a schema fragment, not a standalone
 * document. No VS Code imports; unit-testable in the `ai` project.
 */
import { z } from 'zod';
import { currentOutputDefinitions, schemaDefinitionKey, type OutputDefinitions } from '../prompting/outputDefinitions';

type JsonSchemaNode = Record<string, unknown>;

/** Both keys are weak so an overlay or temporary tool schema can be collected after use. */
type SchemaCache = WeakMap<OutputDefinitions, WeakMap<z.ZodType, JsonSchemaNode>>;
const modelJsonSchemaCache: SchemaCache = new WeakMap();
const parseJsonSchemaCache: SchemaCache = new WeakMap();

/** Value bounds outside the strict subsets. */
const STRICT_UNSUPPORTED_BOUNDS = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems'] as const;

function dropStrictUnsupportedBounds({ jsonSchema }: { jsonSchema: JsonSchemaNode }): void {
  for (const keyword of STRICT_UNSUPPORTED_BOUNDS) delete jsonSchema[keyword];
}

function convert(schema: z.ZodType, cache: typeof modelJsonSchemaCache, override?: typeof dropStrictUnsupportedBounds): JsonSchemaNode {
  const definitions = currentOutputDefinitions();
  let schemas = cache.get(definitions);
  if (!schemas) {
    schemas = new WeakMap();
    cache.set(definitions, schemas);
  }
  const cached = schemas.get(schema);
  if (cached) return cached;
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'throw',
    override(ctx) {
      const key = schemaDefinitionKey(ctx.zodSchema);
      if (key) ctx.jsonSchema.description = definitions[key];
      override?.(ctx);
    },
  }) as JsonSchemaNode;
  const fragment = { ...raw };
  delete fragment.$schema;
  schemas.set(schema, fragment);
  return fragment;
}

/**
 * Generates the served model-facing JSON Schema fragment (strict-subset keywords, no dialect
 * marker) for a tool's Zod input schema.
 */
export function toModelJsonSchema(schema: z.ZodType): JsonSchemaNode {
  return convert(schema, modelJsonSchemaCache, dropStrictUnsupportedBounds);
}

/** The unprojected fragment: the served schema plus the value bounds the Zod parse enforces. */
export function toParseJsonSchema(schema: z.ZodType): JsonSchemaNode {
  return convert(schema, parseJsonSchemaCache);
}

/** The slice of a JSON Schema node the repair hints and argument coercion read. */
export interface JsonSchemaShape {
  type?: string | string[];
  anyOf?: JsonSchemaShape[];
  oneOf?: JsonSchemaShape[];
  items?: JsonSchemaShape;
  properties?: Record<string, JsonSchemaShape>;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  description?: string;
}

/**
 * A node followed by its `anyOf` and `oneOf` branches, nested unions flattened; empty for a missing
 * node.
 */
export function schemaBranches(node: JsonSchemaShape | undefined): JsonSchemaShape[] {
  if (!node) return [];
  return [node, ...(node.anyOf ?? []).flatMap(schemaBranches), ...(node.oneOf ?? []).flatMap(schemaBranches)];
}
