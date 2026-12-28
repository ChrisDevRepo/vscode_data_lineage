import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { closeUnclosedFences, coerceStringifiedArguments } from '../../../src/ai/support/inputNormalization';

/**
 * Pins the schema-driven JSON-string decode at the model boundary: a string is decoded only where
 * the declared types accept the decoded kind, and a `null` decode needs a declared `null` type.
 */
const nullableArray = z.array(z.string()).nullable();

describe('coerceStringifiedArguments', () => {
  it.each<[string, z.ZodType, object, object]>([
    ['null where the schema declares null', z.object({ entry: z.string(), targetColumns: nullableArray }),
      { entry: 'discovery', targetColumns: 'null' }, { entry: 'discovery', targetColumns: null }],
    ['an array where the schema declares a nullable array', z.object({ targetColumns: nullableArray }),
      { targetColumns: '["A","B"]' }, { targetColumns: ['A', 'B'] }],
  ])('decodes a JSON-string %s', (_name, schema, input, value) => {
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toEqual(value);
    expect(result.paths).toEqual(['targetColumns']);
  });

  const textOrList = z.object({ sections: z.union([z.object({}), z.array(z.string())]) });

  it.each<[string, z.ZodType, object]>([
    ['the string "null" on a field that declares string', z.object({ name: z.string().nullable() }), { name: 'null' }],
    ['the string "null" on a non-nullable array field, so schema validation rejects it',
      z.object({ targetColumns: z.array(z.string()) }), { targetColumns: 'null' }],
    ['a stringified object whose strings carry raw newlines, so schema validation rejects it',
      z.object({ sections: z.object({ business: z.string() }) }), { sections: '{"business": "Purpose: import orders.\n\n- Rules: filter regions."}' }],
    ['a string that is not JSON of the declared kind', z.object({ sections: z.object({}), targetColumns: nullableArray }),
      { sections: 'Purpose: import orders', targetColumns: 'nul' }],
    // A text that is not valid JSON is never completed or trimmed.
    ['a JSON text cut off inside a string', textOrList, { sections: '{"technical":"text cut' }],
    ['a JSON object text without its closer', textOrList, { sections: '{"technical":"text"' }],
    ['a JSON array text without its closer', textOrList, { sections: '["A","B"' }],
    ['a JSON text with trailing words', textOrList, { sections: '{"technical":"text"} trailing' }],
  ])('keeps %s', (_name, schema, input) => {
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toBe(input);
    expect(result.paths).toEqual([]);
  });
});

/**
 * Pins the boundary close of an unclosed final code fence in the authored texts of a
 * `present_result` call: one closing marker line, the text otherwise unchanged, input unmutated.
 */
describe('closeUnclosedFences', () => {
  it.each([
    ['a section text', { sections: [{ label: 'A', text: 'Code:\n```sql\nSELECT 1' }] }, { sections: [{ label: 'A', text: 'Code:\n```sql\nSELECT 1\n```' }] }, ['sections.0.text']],
    ['a text ending in a line break', { closing: 'Tail\n```sql\nSELECT 1\n' }, { closing: 'Tail\n```sql\nSELECT 1\n```' }, ['closing']],
    ['an opener of another language', { intro: '```python\nx' }, { intro: '```python\nx\n```' }, ['intro']],
    ['a longer opener, closed by a marker of its length', { title: '````sql\nSELECT 1' }, { title: '````sql\nSELECT 1\n````' }, ['title']],
    ['a fence after a closed one', { closing: '```\ny\n```\n```sql\nz' }, { closing: '```\ny\n```\n```sql\nz\n```' }, ['closing']],
  ])('closes %s', (_name, input, expected, closed) => {
    const original = structuredClone(input);
    const result = closeUnclosedFences(input);
    expect(result.input).toEqual(expected);
    expect(result.closed).toEqual(closed);
    expect(input).toEqual(original);
  });

  it.each([
    ['closed fences', { sections: [{ text: '```sql\nSELECT 1\n```\nDone.' }, { text: '```sql S1\n```' }] }],
    ['no fence', { title: 'T', sections: [{ text: 'Plain.' }] }],
    ['a non-string text', { intro: 7, sections: 'x' }],
    ['a non-object input', 'text'],
  ])('returns the same input for %s', (_name, input) => {
    const result = closeUnclosedFences(input);
    expect(result.input).toBe(input);
    expect(result.closed).toEqual([]);
  });
});
