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
import { outputDefinitionEpoch } from '../prompting/outputDefinitions';

type JsonSchemaNode = Record<string, unknown>;

/**
 * Per-schema-object memos for {@link toModelJsonSchema} and {@link toParseJsonSchema}. Tool input
 * schemas are module-level `z.object(...)` constants (`toolSchemas.ts`), passed on every provider
 * attempt of a self-looping phase (up to `MAX_TOOL_PROVIDER_CALLS` per hop). Keying on schema
 * identity (never a derived string) lets an unrelated schema be collected normally, and each pure,
 * options-invariant conversion runs at most once per distinct schema until output definitions change.
 */
const modelJsonSchemaCache = new WeakMap<z.ZodType, { epoch: number; node: JsonSchemaNode }>();
const parseJsonSchemaCache = new WeakMap<z.ZodType, { epoch: number; node: JsonSchemaNode }>();

/**
 * Value bounds outside the strict subsets. `maxItems: 0` stays: it is the "only `[]`" exit, a
 * shape rather than a bound, with no strict equivalent yet.
 */
const STRICT_UNSUPPORTED_BOUNDS = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems'] as const;

function dropStrictUnsupportedBounds({ jsonSchema }: { jsonSchema: JsonSchemaNode }): void {
  for (const keyword of STRICT_UNSUPPORTED_BOUNDS) if (keyword !== 'maxItems' || jsonSchema.maxItems !== 0) delete jsonSchema[keyword];
}

function convert(schema: z.ZodType, cache: typeof modelJsonSchemaCache, override?: typeof dropStrictUnsupportedBounds): JsonSchemaNode {
  const cached = cache.get(schema);
  if (cached && cached.epoch === outputDefinitionEpoch) return cached.node;
  const raw = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'throw', override }) as JsonSchemaNode;
  const fragment = { ...raw };
  delete fragment.$schema;
  cache.set(schema, { epoch: outputDefinitionEpoch, node: fragment });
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

/** A node followed by its `anyOf` and `oneOf` branches, nested unions flattened; empty for a missing node. */
export function schemaBranches(node: JsonSchemaShape | undefined): JsonSchemaShape[] {
  if (!node) return [];
  return [node, ...(node.anyOf ?? []).flatMap(schemaBranches), ...(node.oneOf ?? []).flatMap(schemaBranches)];
}
