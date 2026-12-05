/**
 * Zod → model-facing JSON Schema conversion. Zod 4's `z.toJSONSchema` is the single projection
 * source: runtime declarations keep descriptions, strict-object `additionalProperties:false`,
 * integer semantics, enums, patterns and supported bounds, so providers see the constraints the
 * dispatcher validates. Only the top-level dialect marker is removed, because VS Code expects a
 * schema fragment, not a standalone document. No VS Code imports; unit-testable in the `ai`
 * project.
 */
import { z } from 'zod';
import { outputDefinitionEpoch } from '../prompting/outputDefinitions';

type JsonSchemaNode = Record<string, unknown>;

/**
 * Per-schema-object memo for {@link toModelJsonSchema}. Tool input schemas are module-level
 * `z.object(...)` constants (`toolSchemas.ts`), passed on every provider attempt of a self-looping
 * phase (up to `MAX_TOOL_PROVIDER_CALLS` per hop). Keying on schema identity (never a derived
 * string) lets an unrelated schema be collected normally, and the pure, options-invariant
 * conversion runs at most once per distinct schema until output definitions change.
 */
const modelJsonSchemaCache = new WeakMap<z.ZodType, { epoch: number; node: JsonSchemaNode }>();

/**
 * Generates a fidelity-preserving model-facing JSON Schema fragment (runtime constraints intact, no
 * dialect marker) for a tool's Zod input schema.
 */
export function toModelJsonSchema(schema: z.ZodType): JsonSchemaNode {
  const cached = modelJsonSchemaCache.get(schema);
  if (cached && cached.epoch === outputDefinitionEpoch) return cached.node;
  const raw = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'throw' }) as JsonSchemaNode;
  const fragment = { ...raw };
  delete fragment.$schema;
  modelJsonSchemaCache.set(schema, { epoch: outputDefinitionEpoch, node: fragment });
  return fragment;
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
