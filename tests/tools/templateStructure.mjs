import { load } from 'js-yaml';

/** Top-level scalar that is the contract version itself, never part of the structure. */
const VERSION_KEY = 'schemaVersion';

/** Produces the no-file fallback from the definitions text that the overlay loader reads. */
export function outputDefinitionsJson(text) {
  const { definitions } = load(text);
  const wording = Object.fromEntries(Object.entries(definitions).map(([key, { text: value }]) => {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`The built-in definition ${key} needs non-blank text.`);
    }
    return [key, value.trim()];
  }));
  return `${JSON.stringify(wording, null, 2)}\n`;
}

/** Value type as the structure sees it — collections by kind, scalars by primitive. */
function valueType(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Structure of a templates document: `{ templateKey: { field: valueType } }` with keys sorted,
 * `schemaVersion` excluded, prose ignored.
 *
 * @param {string} text - Raw YAML.
 * @returns {Record<string, Record<string, string>>}
 */
export function templateStructure(text) {
  const doc = load(text);
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('templates document must be a YAML mapping');
  }
  const structure = {};
  for (const key of Object.keys(doc).sort()) {
    if (key === VERSION_KEY) continue;
    const template = doc[key];
    if (template === null || typeof template !== 'object' || Array.isArray(template)) {
      structure[key] = { '': valueType(template) };
      continue;
    }
    const fields = {};
    for (const field of Object.keys(template).sort()) fields[field] = valueType(template[field]);
    structure[key] = fields;
  }
  return structure;
}

/**
 * Structural differences that break a custom overlay and so need a `schemaVersion` bump, one line
 * per removed template and per removed or retyped field. A `definitions` key counts as a field of
 * `definitions`. An added template or field is not listed: the runtime reads it from the built-in.
 *
 * @param {Record<string, Record<string, string>>} before
 * @param {Record<string, Record<string, string>>} after
 * @returns {string[]} Empty when no template or field was removed or retyped.
 */
export function structureDiff(before, after) {
  const lines = [];
  for (const key of Object.keys(before).sort()) {
    if (!(key in after)) {
      lines.push(`- ${key}`);
      continue;
    }
    const b = before[key];
    const a = after[key];
    for (const field of Object.keys(b).sort()) {
      if (!(field in a)) lines.push(`- ${key}.${field}: ${b[field]}`);
      else if (b[field] !== a[field]) lines.push(`~ ${key}.${field}: ${b[field]} → ${a[field]}`);
    }
  }
  return lines;
}
