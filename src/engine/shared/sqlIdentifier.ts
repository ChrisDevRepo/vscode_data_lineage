/** Source-policy SQL identifier normalization shared by model construction and its consumers. */
import { quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../utils/sql';

/** The decoded parts of a written SQL name; `[a.b].[c]]d]` gives `a.b` and `c]d`. */
export function nameParts(name: string): string[] {
  return splitSqlName(name).map(part => stripBrackets(part.trim()));
}

/** Canonical quoted identifier of decoded parts: the node id of an object. */
export function nodeId(parts: readonly string[], identifierCaseSensitive = false): string {
  if (parts.length === 0) return quoteIdentifier('');
  const key = (part: string): string => quoteIdentifier(schemaKey(part, identifierCaseSensitive));
  if (parts.length > 4) return `[__external__].${key(parts.at(-1)!)}`;
  return parts.map(part => part || parts.length === 1 ? key(part) : '').join('.');
}

/**
 * Normalizes a SQL name to a canonical quoted identifier under the source comparison policy.
 * `identifierCaseSensitive` is true only when checked catalog metadata requires exact casing; the
 * default lowercases identifiers.
 */
export function normalizeName(name: string, identifierCaseSensitive = false): string {
  return nodeId(nameParts(name), identifierCaseSensitive);
}
