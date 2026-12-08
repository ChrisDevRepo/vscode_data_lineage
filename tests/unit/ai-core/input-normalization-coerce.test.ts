import { describe, expect, it } from 'vitest';
import { closeUnclosedFences, coerceStringifiedArguments } from '../../../src/ai/support/inputNormalization';

/**
 * Pins the schema-driven JSON-string decode at the model boundary: a string is decoded only where
 * the declared types accept the decoded kind, and a `null` decode needs a declared `null` type.
 */
const nullableArray = { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] };

describe('coerceStringifiedArguments', () => {
  it('decodes a JSON-string null where the schema declares null', () => {
    const schema = { type: 'object', properties: { entry: { type: 'string' }, targetColumns: nullableArray } };
    const result = coerceStringifiedArguments({ entry: 'discovery', targetColumns: 'null' }, schema);
    expect(result.value).toEqual({ entry: 'discovery', targetColumns: null });
    expect(result.paths).toEqual(['targetColumns']);
  });

  it('decodes a JSON-string array where the schema declares a nullable array', () => {
    const schema = { type: 'object', properties: { targetColumns: nullableArray } };
    const result = coerceStringifiedArguments({ targetColumns: '["A","B"]' }, schema);
    expect(result.value).toEqual({ targetColumns: ['A', 'B'] });
    expect(result.paths).toEqual(['targetColumns']);
  });

  it('keeps the string "null" on a field that declares string', () => {
    const schema = { type: 'object', properties: { name: { anyOf: [{ type: 'string' }, { type: 'null' }] } } };
    const input = { name: 'null' };
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toBe(input);
    expect(result.paths).toEqual([]);
  });

  it('keeps the string "null" on a non-nullable array field so schema validation rejects it', () => {
    const schema = { type: 'object', properties: { targetColumns: { type: 'array', items: { type: 'string' } } } };
    const input = { targetColumns: 'null' };
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toBe(input);
    expect(result.paths).toEqual([]);
  });

  it('keeps a stringified object whose strings carry raw newlines so schema validation rejects it', () => {
    const schema = { type: 'object', properties: { sections: { type: 'object', properties: { business: { type: 'string' } } } } };
    const raw = '{"business": "Purpose: import orders.\n\n- Rules: filter regions."}';
    expect(() => JSON.parse(raw)).toThrow();
    const input = { sections: raw };
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toBe(input);
    expect(result.paths).toEqual([]);
  });

  it.each([
    '{"technical":"text cut',
    '{"technical":"text"',
    '["A","B"',
    '{"technical":"text"} trailing',
  ])('never completes or trims a text that is not valid JSON: %s', raw => {
    const schema = { type: 'object', properties: { sections: { anyOf: [{ type: 'object' }, { type: 'array' }] } } };
    const input = { sections: raw };
    const result = coerceStringifiedArguments(input, schema);
    expect(result.value).toBe(input);
    expect(result.paths).toEqual([]);
  });

  it('keeps a string that is not JSON of the declared kind', () => {
    const schema = { type: 'object', properties: { sections: { type: 'object' }, targetColumns: nullableArray } };
    const input = { sections: 'Purpose: import orders', targetColumns: 'nul' };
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
