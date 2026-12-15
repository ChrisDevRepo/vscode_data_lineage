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

type JsonSchemaNode = Record<string, unknown>;

/** The schema already carries the wording of its template revision. */
type SchemaCache = WeakMap<z.ZodType, JsonSchemaNode>;
const modelJsonSchemaCache: SchemaCache = new WeakMap();
const parseJsonSchemaCache: SchemaCache = new WeakMap();

/** Value bounds outside the strict subsets. */
const STRICT_UNSUPPORTED_BOUNDS = ['minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems'] as const;

function dropStrictUnsupportedBounds({ jsonSchema }: { jsonSchema: JsonSchemaNode }): void {
  for (const keyword of STRICT_UNSUPPORTED_BOUNDS) delete jsonSchema[keyword];
}

function convert(schema: z.ZodType, cache: typeof modelJsonSchemaCache, override?: typeof dropStrictUnsupportedBounds): JsonSchemaNode {
  const cached = cache.get(schema);
  if (cached) return cached;
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'throw',
    override,
  }) as JsonSchemaNode;
  const fragment = { ...raw };
  delete fragment.$schema;
  cache.set(schema, fragment);
  return fragment;
}

/**
 * Generates the served model-facing JSON Schema fragment (strict-subset keywords, no dialect
 * marker) for a tool's Zod input schema.
 */
export function toModelJsonSchema(schema: z.ZodType): JsonSchemaNode {
  return convert(schema, modelJsonSchemaCache, dropStrictUnsupportedBounds);
}

/**
 * The unprojected fragment: the served schema plus the value bounds the Zod parse enforces.
 *
 * @internal
 */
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

/** The branch of a node that is an object with properties; `undefined` for any other node. */
export const objectBranch = (node: JsonSchemaShape | undefined): JsonSchemaShape | undefined => schemaBranches(node).find(variant => variant.properties);

/** The branch of a node that is a list; `undefined` for any other node. */
export const listBranch = (node: JsonSchemaShape | undefined): JsonSchemaShape | undefined => schemaBranches(node).find(variant => variant.items);

/** The properties of a node's object branch; empty for a missing node or any other node. */
export const propertiesOf = (node: JsonSchemaShape | undefined): Record<string, JsonSchemaShape> => objectBranch(node)?.properties ?? {};

/** The JSON types a node and its branches declare. */
export const declaredTypes = (node: JsonSchemaShape | undefined): Set<string> =>
  new Set(schemaBranches(node).flatMap(variant => [variant.type ?? []].flat()));

/** Whether a node accepts `null`: its own type or one of its branches. */
export const acceptsNull = (node: JsonSchemaShape | undefined): boolean => declaredTypes(node).has('null');

/** Non-null branch of a nullable node (`anyOf: [X, {type: 'null'}]`); any other node unchanged. */
export function unwrapNullable(node: JsonSchemaShape): JsonSchemaShape {
  const branches = node.anyOf;
  if (!branches) return node;
  const nonNull = branches.filter((branch) => branch.type !== 'null');
  return nonNull.length === 1 && nonNull.length < branches.length ? nonNull[0]! : node;
}

/** The parse JSON Schema node (bounds kept) at `path` in `schema`; `undefined` off-schema. */
export function jsonSchemaNodeAt(schema: z.ZodType | undefined, path: readonly PropertyKey[]): JsonSchemaShape | undefined {
  if (!schema) return undefined;
  let node = toParseJsonSchema(schema) as JsonSchemaShape;
  for (const key of path) {
    const next = schemaBranches(node).map(variant => (typeof key === 'number' ? variant.items : variant.properties?.[String(key)])).find(candidate => candidate !== undefined);
    if (!next) return undefined;
    node = next;
  }
  return node;
}
