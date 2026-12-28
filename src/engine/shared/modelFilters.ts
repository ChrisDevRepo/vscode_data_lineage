/**
 * Isolated-node filtering and user-filter visibility rules for the engine, AI tools and webview.
 */
import { EXTERNAL_KINDS, OBJECT_TYPES, type DatabaseModel, type LineageNode, type ObjectType } from '../types';
import { computeSchemas, hasLocalSchema } from './modelSchemas';
import type { SerializedFilterState } from './bridgeContract';
import { compileExclusionMatcher, schemaKey } from '../../utils/sql';

/** Local schemas adjacent to the selection. filterBySchemas retains virtual nodes separately. */
export function computeNeighborSchemas(model: DatabaseModel, schema: string): Set<string> {
  const localSchemas = new Map(model.nodes.filter(hasLocalSchema).map(node => [node.id, node.schema]));
  const neighbors = new Set([schema]);
  for (const edge of model.edges) {
    const source = localSchemas.get(edge.source);
    const target = localSchemas.get(edge.target);
    if (source === schema && target) neighbors.add(target);
    if (target === schema && source) neighbors.add(source);
  }
  return neighbors;
}

/** Receives each exclusion pattern that does not compile, with its error. */
export type InvalidPatternHandler = (pattern: string, err: unknown) => void;

/** Keeps the nodes whose id is in `keep` and the edges with both endpoints kept. */
export function restrictToNodes(model: DatabaseModel, keep: ReadonlySet<string>): DatabaseModel {
  const nodes = model.nodes.filter((n) => keep.has(n.id));
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = model.edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target));
  return { ...model, nodes, edges };
}

/** Removes isolated nodes (total degree zero) when `hideIsolated` is true. */
export function applyIsolationFilter(model: DatabaseModel, hideIsolated: boolean): DatabaseModel {
  if (!hideIsolated) return model;

  const connectedIds = new Set<string>();
  for (const e of model.edges) {
    connectedIds.add(e.source);
    connectedIds.add(e.target);
  }

  return restrictToNodes(model, connectedIds);
}

/**
 * Filters the model to the nodes explicitly present in the allowlist; an empty allowlist keeps no
 * node. @internal
 */
export function applyAllowlistFilter(model: DatabaseModel, allowlist: Set<string> | undefined): DatabaseModel {
  return allowlist ? restrictToNodes(model, allowlist) : model;
}

/**
 * Filters an existing DatabaseModel in memory to objects from specific schemas. Retains every
 * matching object and every external reference it touches; it never truncates. Callers that must
 * honor the object limit (`maxNodes`) check the result with {@link checkObjectLimit} before loading
 * or rendering it.
 */
export function filterBySchemas(
  model: DatabaseModel,
  selectedSchemas: Set<string>,
): DatabaseModel {
  const lowerSelected = new Set(Array.from(selectedSchemas).map(s => schemaKey(s, model.identifierCaseSensitive)));
  const schemaNodes = model.nodes.filter((n) => hasLocalSchema(n) && lowerSelected.has(schemaKey(n.schema, model.identifierCaseSensitive)));
  const schemaNodeIds = new Set(schemaNodes.map(n => n.id));

  const connectedVirtualIds = new Set<string>();
  for (const e of model.edges) {
    if (schemaNodeIds.has(e.target)) connectedVirtualIds.add(e.source);
    if (schemaNodeIds.has(e.source)) connectedVirtualIds.add(e.target);
  }
  const virtualNodes = model.nodes.filter((n) =>
    n.type === 'external' && connectedVirtualIds.has(n.id) && !schemaNodeIds.has(n.id)
  );
  const filtered = [...schemaNodes, ...virtualNodes];
  const nodeIds = new Set(filtered.map((n) => n.id));

  const edges = model.edges.filter(
    (e) => nodeIds.has(e.source) && nodeIds.has(e.target)
  );

  return {
    ...model,
    nodes: filtered,
    edges,
    schemas: model.schemas.filter((s) => lowerSelected.has(schemaKey(s.name, model.identifierCaseSensitive))),
  };
}

/**
 * Whether a node survives the External References filter: a real object always, a virtual `file`
 * or `db` reference only when external refs are shown and its kind is selected.
 */
function externalRefAdmits(showExternalRefs: boolean, externalRefTypes: ReadonlySet<string>): (n: LineageNode) => boolean {
  return n => !n.externalType || !EXTERNAL_KINDS[n.externalType].ref || (showExternalRefs && externalRefTypes.has(n.externalType));
}

/**
 * The type, External References and name-exclusion parts of the user filter as one node
 * predicate; the schema part is {@link filterBySchemas} (edge-aware). An empty `types` selects no
 * type, as the toolbar's type filter does when every type is unchecked.
 */
function attributeAdmits(activeFilter: SerializedFilterState, onInvalidPattern?: InvalidPatternHandler): (n: LineageNode) => boolean {
  const types = new Set<string>(activeFilter.types);
  const isExcluded = compileExclusionMatcher(activeFilter.exclusionPatterns ?? [], onInvalidPattern);
  const externalAdmits = externalRefAdmits(activeFilter.showExternalRefs, new Set(activeFilter.externalRefTypes));
  return n => types.has(n.type) && externalAdmits(n) && !isExcluded?.(n);
}

/**
 * The schemas the model lists and the object types the user's selection leaves out. An empty
 * selection leaves out all of them, as the toolbar then shows nothing.
 */
export function filterExclusions(model: DatabaseModel, activeFilter: SerializedFilterState): { schemas: string[]; types: ObjectType[] } {
  const selectedSchemas = new Set(activeFilter.schemas.map(s => schemaKey(s, model.identifierCaseSensitive)));
  return {
    schemas: computeSchemas(model.nodes, model.identifierCaseSensitive).map(s => s.name).filter(s => !selectedSchemas.has(schemaKey(s, model.identifierCaseSensitive))),
    types: OBJECT_TYPES.filter(t => !activeFilter.types.includes(t)),
  };
}

/**
 * The graph view's user filter as one per-node predicate over the scope {@link countVisibleNodes}
 * counts: the schema scope ({@link filterBySchemas}, with the external references it touches),
 * the object-type filter, the External References filter and the name-exclusion patterns. Hide
 * Isolated is a view-layout rule and stays out, and so is a bookmark's allowlist: it is what the
 * view shows ({@link visibleModel}), not part of the user's filter.
 */
export function userFilterAdmits(model: DatabaseModel, activeFilter: SerializedFilterState): (n: LineageNode) => boolean {
  const inSchemaScope = new Set(filterBySchemas(model, new Set(activeFilter.schemas)).nodes.map(n => n.id));
  const attributes = attributeAdmits(activeFilter);
  return n => inSchemaScope.has(n.id) && attributes(n);
}

/**
 * The objects and edges the graph view shows, and the one composition of the user filter: the
 * toolbar view (`useGraphology.buildFromModel`) and the AI's visible count and graphs read it. The
 * schema scope ({@link filterBySchemas}), the type, External References and name-exclusion
 * attributes, Hide Isolated, then the allowlist; an empty schema or type selection shows nothing.
 * The whole model when no filter is active. The render limit changes how the view presents this
 * set, not which objects it holds.
 *
 * @param onInvalidPattern - Called per unparseable exclusion pattern; invalid patterns are skipped.
 */
export function visibleModel(model: DatabaseModel, activeFilter?: SerializedFilterState | null, onInvalidPattern?: InvalidPatternHandler): DatabaseModel {
  if (!activeFilter) return model;
  const bySchema = filterBySchemas(model, new Set(activeFilter.schemas));
  const scoped = bySchema.nodes.filter(attributeAdmits(activeFilter, onInvalidPattern));
  const scopedIds = new Set(scoped.map(n => n.id));
  const scopedModel = {
    ...bySchema,
    nodes: scoped,
    edges: bySchema.edges.filter(e => scopedIds.has(e.source) && scopedIds.has(e.target)),
  };
  const allowlist = activeFilter.allowlistNodeIds && new Set(activeFilter.allowlistNodeIds);
  return applyAllowlistFilter(applyIsolationFilter(scopedModel, activeFilter.hideIsolated), allowlist);
}

/** Number of objects {@link visibleModel} shows. */
export function countVisibleNodes(model: DatabaseModel, activeFilter?: SerializedFilterState | null): number {
  return visibleModel(model, activeFilter).nodes.length;
}

/**
 * Number of objects the screen shows: the applied bookmark's objects in the model, else
 * {@link countVisibleNodes} of the user filter. A bookmark is what the user sees, not a limit, so
 * the user filter still limits what the AI walks.
 */
export function countShownNodes(model: DatabaseModel, activeFilter: SerializedFilterState | null, bookmark?: ReadonlySet<string>): number {
  return bookmark ? model.nodes.filter(n => bookmark.has(n.id)).length : countVisibleNodes(model, activeFilter);
}
