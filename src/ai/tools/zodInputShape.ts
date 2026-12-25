import { z } from 'zod';

/** Visits input alternatives in order, yielding each wrapper before its inner schema. */
export function* inputBranches(schema: z.core.$ZodType | undefined): Generator<z.ZodType> {
  if (!(schema instanceof z.ZodType)) return;
  yield schema;
  if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) yield* inputBranches(option);
  } else if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional
    || schema instanceof z.ZodExactOptional || schema instanceof z.ZodDefault
    || schema instanceof z.ZodPrefault || schema instanceof z.ZodReadonly
    || schema instanceof z.ZodNonOptional || schema instanceof z.ZodCatch) {
    yield* inputBranches(schema.unwrap());
  } else if (schema instanceof z.ZodPipe) {
    yield* inputBranches(schema.in instanceof z.ZodTransform ? schema.out : schema.in);
  }
}

/** Fields of the first object alternative. */
export function propertiesOf(schema: z.ZodType | undefined): Record<string, z.ZodType> {
  return objectBranch(schema)?.shape ?? {};
}

/** The first object alternative, if any. */
export function objectBranch(schema: z.ZodType | undefined, key?: PropertyKey): z.ZodObject<Record<string, z.ZodType>> | undefined {
  for (const branch of inputBranches(schema)) {
    if (branch instanceof z.ZodObject && (key === undefined || Object.hasOwn(branch.shape, key))) {
      return branch;
    }
  }
}

/** The first array alternative, if any. */
export function listBranch(schema: z.ZodType | undefined): z.ZodArray<z.ZodType> | undefined {
  for (const branch of inputBranches(schema)) {
    if (branch instanceof z.ZodArray) return branch as z.ZodArray<z.ZodType>;
  }
}

/** Finds a field or array entry in the first alternative declaring it at each step. */
export function schemaAt(schema: z.ZodType | undefined, path: readonly PropertyKey[]): z.ZodType | undefined {
  for (const key of path) {
    schema = typeof key === 'number'
      ? listBranch(schema)?.element
      : objectBranch(schema, key)?.shape[String(key)];
  }
  return schema;
}

const INPUT_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'array', 'object', 'boolean', 'null']);

/** JSON type declared by one input alternative. */
export function inputType(schema: z.ZodType): string | undefined {
  if (schema instanceof z.ZodNumber && schema.format?.includes('int')) return 'integer';
  if (INPUT_TYPES.has(schema.type)) return schema.type;
  if (schema.type === 'record') return 'object';
  if (schema.type === 'tuple') return 'array';
  if (schema.type === 'nullable') return 'null';
  const values = enumValues(schema) ?? (schema instanceof z.ZodLiteral ? [...schema.values] : []);
  const types = new Set(values.map(value => value === null ? 'null' : typeof value));
  return types.size === 1 ? types.values().next().value : undefined;
}

/** Enum values in declaration order, including multi-value literals. */
export function enumValues(schema: z.ZodType): readonly unknown[] | undefined {
  if (schema instanceof z.ZodEnum) return schema.options;
  if (schema instanceof z.ZodLiteral && schema.values.size > 1) return [...schema.values];
}

/** Whether any input alternative declares null. */
export function acceptsNull(schema: z.ZodType | undefined): boolean {
  for (const branch of inputBranches(schema)) if (inputType(branch) === 'null') return true;
  return false;
}

/** Required properties in schema order. */
export function requiredFields(schema: z.ZodType | undefined): string[] {
  return Object.entries(propertiesOf(schema)).flatMap(([key, field]) =>
    field._zod.optin === undefined ? [key] : []);
}

/** Length bounds and the single pattern exposed for a string or array. */
export function inputConstraints(schema: z.ZodType): [string, string | number][] {
  const constraints: [string, string | number][] = [];
  if (schema instanceof z.ZodString) {
    const patterns = new Set((schema.def.checks ?? []).flatMap(check =>
      check instanceof z.core.$ZodCheckStringFormat && check._zod.def.pattern
        ? [check._zod.def.pattern] : []));
    const pattern = patterns.size === 1 ? patterns.values().next().value?.source : undefined;
    if (pattern) constraints.push(['pattern', pattern]);
    if (schema.minLength !== null) constraints.push(['minLength', schema.minLength]);
    if (schema.maxLength !== null) constraints.push(['maxLength', schema.maxLength]);
  } else if (schema instanceof z.ZodArray) {
    const [min, max] = itemBounds(schema);
    if (min !== undefined) constraints.push(['minItems', min]);
    if (max !== undefined) constraints.push(['maxItems', max]);
  }
  return constraints;
}

function itemBounds(schema: z.ZodArray): [number | undefined, number | undefined] {
  let min: number | undefined;
  let max: number | undefined;
  for (const check of schema.def.checks ?? []) {
    if (check instanceof z.core.$ZodCheckMinLength) min = Math.max(min ?? 0, check._zod.def.minimum);
    if (check instanceof z.core.$ZodCheckMaxLength) max = Math.min(max ?? Infinity, check._zod.def.maximum);
    if (check instanceof z.core.$ZodCheckLengthEquals) {
      min = Math.max(min ?? 0, check._zod.def.length);
      max = Math.min(max ?? Infinity, check._zod.def.length);
    }
  }
  return [min, max];
}

/** Minimum number of elements in the first array alternative. */
export function minimumItems(schema: z.ZodType | undefined): number | undefined {
  const list = listBranch(schema);
  return list && (itemBounds(list)[0] ?? 0);
}
