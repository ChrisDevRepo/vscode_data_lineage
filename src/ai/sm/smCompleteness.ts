/**
 * CT column completeness: informational only. `required − accounted` over `normalizeColName`, the
 * normalizer `ColumnTracer.validateColumnFlow` accepts `out_col` under, so an admitted value is
 * never reported unaccounted here. An unaccounted column is never a rejection: the engine checks
 * only that column_flow links join real columns, and completeness is the AI's decision. The set is
 * a logged diagnostic.
 */

import { normalizeColName } from '../../utils/sql';

/**
 * Items in `required` absent from `accounted`, compared under SQL delimiter stripping and the
 * source case policy. Order is preserved and the original `required` casing is returned.
 */
export function computeUnaccounted(required: readonly string[], accounted: Iterable<string>, identifierCaseSensitive = false): string[] {
  const acc = new Set<string>();
  for (const a of accounted) acc.add(normalizeColName(a, identifierCaseSensitive));
  return required.filter(r => !acc.has(normalizeColName(r, identifierCaseSensitive)));
}
