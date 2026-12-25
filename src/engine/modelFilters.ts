/** Filters a `DatabaseModel` for the visual graph: regex exclusions, schema scoping, allowlists. */

import { DatabaseModel } from './types';
import { compileExclusionMatcher, schemaKey } from '../utils/sql';
import { computeSchemas, localNameKey } from './shared/modelSchemas';
import { filterBySchemas } from './shared/modelFilters';

export { applyIsolationFilter, filterBySchemas } from './shared/modelFilters';
/** Test seams of the shared filter composition. @internal */
export { applyAllowlistFilter } from './shared/modelFilters';

/** Admit/refuse comparison behind {@link checkObjectLimit}, for surfaces that have only a count. */
export function exceedsObjectLimit(count: number, limit: number): boolean {
  return count > limit;
}

/** Result of {@link checkObjectLimit}: the model admitted, or the count that refused it. */
export type ObjectLimitCheck =
  | { ok: true; model: DatabaseModel }
  | { ok: false; count: number; limit: number };

/**
 * Checks a model's object count against `dataLineageViz.maxNodes`. The single owner of the
 * admit/refuse decision; every surface that can exceed the limit calls it.
 */
export function checkObjectLimit(model: DatabaseModel, limit: number): ObjectLimitCheck {
  const count = model.nodes.length;
  if (exceedsObjectLimit(count, limit)) return { ok: false, count, limit };
  return { ok: true, model };
}

/**
 * The one user-facing object-count refusal message, shared by every surface that reports it.
 *
 * @param settingName - Host's name for a setting key, e.g. `dataLineageViz.${key}`.
 */
export function formatObjectLimitMessage(count: number, limit: number, settingName: (key: string) => string = key => key): string {
  return `${count.toLocaleString()} objects selected (limit ${limit.toLocaleString()}, set by ${settingName('maxNodes')}). Select fewer schemas or raise the setting.`;
}

/**
 * Removes nodes (and their edges) matching any regex exclusion pattern, tested against both the
 * `schema.name` format and the `fullName`.
 *
 * @param onInvalidPattern - Optional callback per unparseable pattern so the caller can surface it
 *   via its own logger or UI; invalid patterns are skipped.
 */
export function applyExclusionFilter(
  model: DatabaseModel,
  patterns: string[],
  onInvalidPattern?: (pattern: string, err: unknown) => void,
): DatabaseModel {
  if (!patterns || patterns.length === 0) return model;

  const isExcluded = compileExclusionMatcher(patterns, onInvalidPattern);
  if (!isExcluded) return model;

  const nodes = model.nodes.filter((n) => !isExcluded(n));
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = model.edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target));
  return { ...model, nodes, edges };
}

/**
 * Excludes matching nodes and records the lost objects on the parse statistics of surviving
 * objects that referenced them. Node and edge removal is delegated to {@link applyExclusionFilter}
 * so load-time and graph-time paths cannot diverge.
 */
export function applyExclusionPatterns(model: DatabaseModel, patterns: string[], onWarning?: (msg: string) => void): DatabaseModel {
  const filtered = applyExclusionFilter(model, patterns, (pattern, err) => {
    onWarning?.(`Invalid exclude pattern "${pattern}": ${err instanceof Error ? err.message : err}`);
  });
  if (filtered === model) return model;

  const { nodes } = filtered;
  const nodeIds = new Set(nodes.map((n) => n.id));
  const excludedNodes = model.nodes.filter((n) => !nodeIds.has(n.id));

  const excludedIds = new Set(excludedNodes.map((n) => n.id));
  // An object of another database is named with it, or it reads as the local one.
  const excludedNameById = new Map(excludedNodes.map((n) =>
    [n.id, [n.externalDatabase, n.schema, n.name].filter(Boolean).join('.')]));
  let parseStats = model.parseStats;
  if (parseStats && excludedIds.size > 0) {
    const allEdges = model.edges;

    const nameToIdMap = new Map<string, string>();
    for (const n of nodes) {
      const key = localNameKey(n, model.identifierCaseSensitive);
      if (key) nameToIdMap.set(key, n.id);
    }
    for (const n of excludedNodes) {
      const key = localNameKey(n, model.identifierCaseSensitive);
      if (key && !nameToIdMap.has(key)) nameToIdMap.set(key, n.id);
    }

    const adjacency = new Map<string, string[]>();
    for (const e of allEdges) {
      if (excludedIds.has(e.target)) {
        let arr = adjacency.get(e.source);
        if (!arr) { arr = []; adjacency.set(e.source, arr); }
        arr.push(e.target);
      }
      if (excludedIds.has(e.source)) {
        let arr = adjacency.get(e.target);
        if (!arr) { arr = []; adjacency.set(e.target, arr); }
        arr.push(e.source);
      }
    }

    parseStats = {
      ...parseStats,
      spDetails: parseStats.spDetails.map((sp) => {
        const spId = nameToIdMap.get(schemaKey(sp.name, model.identifierCaseSensitive));
        if (!spId) return sp;
        const neighbors = adjacency.get(spId);
        if (!neighbors) return sp;
        const lost = neighbors.map(id => excludedNameById.get(id)!).filter(Boolean);
        return lost.length > 0 ? { ...sp, excluded: lost } : sp;
      }),
    };
  }

  return { ...filtered, parseStats };
}

/**
 * Scopes a loaded model to the schemas chosen for Visualize, removes excluded objects, and
 * recounts the schema list from the surviving nodes.
 */
export function scopeModelForVisualize(
  model: DatabaseModel,
  selectedSchemas: Set<string>,
  patterns: string[],
  onWarning?: (msg: string) => void,
): DatabaseModel {
  const scoped = applyExclusionPatterns(filterBySchemas(model, selectedSchemas), patterns, onWarning);
  return { ...scoped, schemas: computeSchemas(scoped.nodes, scoped.identifierCaseSensitive) };
}
