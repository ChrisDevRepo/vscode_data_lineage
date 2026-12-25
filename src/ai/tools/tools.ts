/**
 * Pure retrieval functions behind the AI read tools. CT and BB lifecycle tools are handled by
 * `NavigationEngine` through `handlers/`. Payload formatting is in `support/aiPresenter.ts`; input
 * normalization in `support/inputNormalization.ts`.
 */
import type Graph from 'graphology';
import { z } from 'zod';
import {
  type DatabaseModel,
  type LineageNode,
  type AnalysisType,
  type AnalysisConfig,
  SCRIPT_TYPES,
} from '../../engine/types';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { schemaKey } from '../../utils/sql';
import { localNameKey } from '../../engine/shared/modelSchemas';
import { runAnalysis as runGraphAnalysis } from '../../engine/graphAnalysis';
import { ColumnStore } from '../../engine/columnStore';
import { countShownNodes, countVisibleNodes, userFilterAdmits, visibleModel } from '../../engine/shared/modelFilters';
import { computeShortestPath, resolveBfsGraph, traceNodeWithLevels } from '../../engine/shared/lineageTrace';
import { TRACE_ALL_LEVELS } from '../../engine/shared/bridgeContract';
import { searchCatalog, searchColumns, compileSearchRegex, regexRejectHint, SEARCH_LINE_MAX_CHARS, type SearchableNode } from '../../utils/modelSearch';
import { executeIsolatedRegexSearch, RegexSearchExecutionError } from '../support/isolatedRegexSearch';
import { logNormalizations, normalizeNodeIds, normalizeSearchQueryInput } from '../support/inputNormalization';
import type { SerializedFilterState } from '../../engine/projectStore';
import {
  strip, edgeApiType,
  presentNode, presentColumn, presentColumnCompact, presentFkCompact,
  presentSchema, presentNeighbor, presentFilter, presentForeignKeys,
} from '../support/aiPresenter';
import { conflictingNoteIndexes, type CreateGraphPreviewInput, type GetPathInput, type GetScopeBundleInput, WHOLE_CHAIN_DEPTH } from './toolSchemas';


import {
  checkScopeTokens,
  REGEX_MAX_LENGTH,
  type TurnTokenBudget,
} from '../support/tokenBudget';
import { countTokens } from '../support/tokenCount';
import { makeRejection, rejectionFromZodError, type ToolRejection } from '../support/toolErrorEnvelope';
import { buildBareGraph, getNodeColumns, getNodeDdl } from '../support/graphUtils';
import { projectObject } from '../../engine/shared/objectDetail';
import { getModelNodeMap } from './handlers/toolServices';
import { REJECTION_CODES } from '../support/rejectionCodes';

/**
 * Builds a lookup map for edges between nodes.
 *
 * @param model - The full database model.
 * @returns A map where the key is "sourceId→targetId" and the value is the API-compatible edge
 *   type.
 */
function buildEdgeTypeMap(model: DatabaseModel): Map<string, string> {
  const nodeMap = getModelNodeMap(model);
  const m = new Map<string, string>();
  for (const e of model.edges) {
    m.set(`${e.source}→${e.target}`, edgeApiType(e, nodeMap.get(e.source)?.type ?? ''));
  }
  return m;
}

/** {@link buildEdgeTypeMap} per loaded model instance; a newly loaded model is a new key. */
const edgeTypeMapCache = new WeakMap<DatabaseModel, Map<string, string>>();

function getModelEdgeTypeMap(model: DatabaseModel): Map<string, string> {
  let map = edgeTypeMapCache.get(model);
  if (!map) {
    map = buildEdgeTypeMap(model);
    edgeTypeMapCache.set(model, map);
  }
  return map;
}


/**
 * Map of `Schema.Name` to unresolved DDL references (identifiers absent from the model), so the
 * AI can see external dependencies or missing objects.
 */
export function buildUnrelatedMap(model: DatabaseModel): Map<string, string[]> {
  const m = new Map<string, string[]>();
  if (!model.parseStats?.spDetails) return m;
  for (const d of model.parseStats.spDetails) {
    if (d.unrelated?.length) {
      m.set(schemaKey(d.name, model.identifierCaseSensitive), d.unrelated.map(r => r.replace(/ \(exec\)$/, '')));
    }
  }
  return m;
}




/**
 * The focus node of an exploration hop: DDL, columns, foreign keys and unresolved references.
 *
 * @param identifierCaseSensitive - Source policy shared with the unresolved-reference map.
 */
export function buildHopFocusNode(
  node: LineageNode,
  nodeMap: Map<string, LineageNode>,
  unrelatedMap: Map<string, string[]>,
  store?: ColumnStore,
  identifierCaseSensitive = false,
): Record<string, unknown> {
  const focusNode: Record<string, unknown> = {
    id: node.id, s: node.schema, n: node.name, t: node.type,
  };
  const ddl = getNodeDdl(node.id, nodeMap, store);
  const cols = getNodeColumns(node.id, nodeMap, store);
  if (SCRIPT_TYPES.has(node.type) && ddl) {
    focusNode.bb_ddl = ddl;
  } else if (cols?.length) {
    focusNode.cols = cols.map(c => presentColumnCompact(c));
  }
  if (node.fks?.length) {
    focusNode.fks = node.fks.map(fk => presentFkCompact(fk));
  }
  const unrelKey = localNameKey(node, identifierCaseSensitive);
  const unrel = unrelKey ? unrelatedMap.get(unrelKey) : undefined;
  if (unrel?.length) focusNode.unresolved_refs = unrel;

  return strip(focusNode);
}

/**
 * Project orientation for the AI: schema list, node/edge stats and the active filter. The object
 * catalog belongs to `lineage_search_objects` and `lineage_get_scope_bundle`, so no per-node list
 * is returned.
 *
 * @param bookmark - The objects of the bookmark applied on screen; its count is carried in the
 *   filter block as `filter.bookmark_nodes`, not as a filter member.
 */
export function getContext(
  model: DatabaseModel,
  activeFilter: SerializedFilterState | null,
  projectName: string | null,
  bookmark?: ReadonlySet<string>,
) {
  const visibleNodes = countShownNodes(model, activeFilter, bookmark);

  return {
    project_name:  projectName,
    source_type:   model.source ?? 'dacpac',
    db_platform:   model.dbPlatform ?? null,
    ...(model.identifierCaseSensitive && { identifierCaseSensitive: true }),
    model_stats:   { nodes: model.nodes.length, edges: model.edges.length },
    schemas:       model.schemas.map(s => presentSchema(s)),
    visible_nodes: visibleNodes,
    filter:        activeFilter ? presentFilter(activeFilter, bookmark?.size) : null,
  };
}


/** The bound of the normalized `lineage_search_objects` query; its fault is the size fault. */
const SEARCH_QUERY_BOUND = z.object({ query: z.string().max(REGEX_MAX_LENGTH) });

/**
 * The `invalid_regex` rejection of the DDL regex search; `hint` is the repair of a pattern that
 * does not compile.
 */
const invalidQuery = (variant: 'too_long' | 'deadline' | 'not_compiled', hint?: string): ToolRejection => makeRejection({
  fault: { code: REJECTION_CODES.invalidRegex, variant, path: ['query'], facts: { limit: REGEX_MAX_LENGTH, ...(hint ? { hint } : {}) }, typed: false },
  reasonGroup: 'plain',
});

/**
 * Wildcard tokens meaning "match everything". Honoured only with an explicit `schemas[]` scope,
 * where "list everything in this schema" is the one meaning; without one, `query_not_a_name`.
 */
const WILDCARD_ALL_TOKENS = new Set(['*', '.*', '%']);

/**
 * Validates a search query. It is matched literally as a substring, so punctuation-only input
 * matches nothing and is rejected. No length limit: a one-character substring is servable.
 *
 * @returns `null` for a usable query; otherwise the rejection naming the fix.
 */
function validateQuery(query: string): ToolRejection | null {
  const trimmed = query.trim();
  if (trimmed.length < 1) {
    return makeRejection({ fault: { code: REJECTION_CODES.queryTooShort, path: ['query'], typed: false }, reasonGroup: 'plain' });
  }
  if (/^["'`.*?+^$]+$/.test(trimmed)) {
    return makeRejection({ fault: { code: REJECTION_CODES.queryNotAName, path: ['query'], typed: false }, reasonGroup: 'plain' });
  }
  return null;
}


/**
 * Searches objects by name or column name. `by_type` is tallied on the same pass that tags the
 * rows, so it cannot drift from the list it summarizes. `name_match` is `unique` or `ambiguous`
 * with ids for an exact name (narrowed to the user's filtered scope when possible). A
 * schema-restricted search with no results names matches found in other schemas in its hint.
 *
 * @param offeredTools - Hints may name only the tools available in this host and chat stage.
 * @param activeFilter - Current UI filter state to tag results.
 * @param onDebug - Optional debug sink; logs a `[Normalize]` line when the query is rewritten
 *   (e.g. `[dbo].[FactSales]` into schema `dbo` and name `FactSales`).
 */
export function searchObjects(
  model: DatabaseModel,
  offeredTools: Pick<ReadonlySet<string>, 'has'>,
  query: string,
  schemas?: string[],
  activeFilter?: SerializedFilterState | null,
  onDebug?: (msg: string) => void,
) {
  const allSchemas = [...new Set(model.nodes.map(n => n.schema).filter(Boolean))];
  const normalizedQuery = normalizeSearchQueryInput(query, { nodeMap: getModelNodeMap(model), schemas: allSchemas, identifierCaseSensitive: model.identifierCaseSensitive });
  if (normalizedQuery.schemaHint || normalizedQuery.query !== query.trim()) {
    onDebug?.(`[Normalize] tool=search_objects field=query from=${JSON.stringify(query)} to=${JSON.stringify(normalizedQuery.query)}${normalizedQuery.schemaHint ? ` schema_hint=${JSON.stringify(normalizedQuery.schemaHint)}` : ''}`);
  }
  const normalizedSchemas =
    schemas && schemas.length > 0
      ? schemas
      : (normalizedQuery.schemaHint ? [normalizedQuery.schemaHint] : undefined);
  const appliedSchemaFilter: string[] | null = normalizedSchemas && normalizedSchemas.length > 0 ? [...normalizedSchemas] : null;
  const isWildcardAllQuery = (appliedSchemaFilter?.length ?? 0) > 0 && WILDCARD_ALL_TOKENS.has(normalizedQuery.query.trim());

  // The length is a shape check of the schema's kind, on the normalized name: a bracketed
  // multi-part reference is longer than the name it searches. A wildcard token is far below it.
  const bound = SEARCH_QUERY_BOUND.safeParse({ query: normalizedQuery.query });
  if (!bound.success) return rejectionFromZodError(bound.error, { code: REJECTION_CODES.invalidInput, input: { query: normalizedQuery.query } });

  const effectiveQuery = isWildcardAllQuery ? '' : normalizedQuery.query.trim();
  const listAllInSchemas = effectiveQuery.length === 0 && (appliedSchemaFilter?.length ?? 0) > 0;

  if (!listAllInSchemas) {
    const rejection = validateQuery(normalizedQuery.query);
    if (rejection) return rejection;
  }

  const requestedSchemaKeys = appliedSchemaFilter ? new Set(appliedSchemaFilter.map(s => schemaKey(s, model.identifierCaseSensitive))) : undefined;
  const schemaSet = requestedSchemaKeys ? new Set(model.nodes.map(n => n.schema).filter(s => requestedSchemaKeys.has(schemaKey(s, model.identifierCaseSensitive)))) : undefined;
  const catalogNodes = schemaSet ? model.nodes.filter(n => schemaSet.has(n.schema)) : model.nodes;

  const nameHits = listAllInSchemas
    ? (catalogNodes as SearchableNode[])
    : searchCatalog(catalogNodes, effectiveQuery, Number.MAX_SAFE_INTEGER);

  let columnNodes = model.nodes as SearchableNode[];
  if (schemaSet) columnNodes = columnNodes.filter(n => schemaSet.has(n.schema));
  const columnHits = !listAllInSchemas
    ? searchColumns(columnNodes, effectiveQuery, Number.MAX_SAFE_INTEGER)
    : [];
  const seenIds = new Set(nameHits.map(n => n.id));
  const matchedColumns = new Map(columnHits.map(h => [h.node.id, h.snippet]));

  const nameMatchLabel: 'name' | 'schema' = listAllInSchemas ? 'schema' : 'name';
  const results = [
    ...nameHits.map(n => ({
      ...presentNode(n, model.neighborIndex),
      match: nameMatchLabel,
      ...(matchedColumns.has(n.id) ? { matched_columns: matchedColumns.get(n.id) } : {}),
    })),
    ...columnHits
      .filter(h => !seenIds.has(h.node.id))
      .map(h => ({
        ...presentNode(h.node, model.neighborIndex),
        match: 'column' as const,
        matched_columns: h.snippet,
      })),
  ];

  const admits = activeFilter ? userFilterAdmits(model, activeFilter) : null;
  const hitIds = new Set([...nameHits, ...columnHits.map(h => h.node)].map(n => n.id));
  const hitNodes = new Map(admits ? model.nodes.filter(n => hitIds.has(n.id)).map(n => [n.id, n]) : []);
  const typeCounts = new Map<string, number>();
  const taggedResults = results.map(r => {
    const row = r as Record<string, unknown>;
    const type = String(row.t);
    typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
    const node = hitNodes.get(String(row.id));
    return {
      ...r,
      in_user_filter: admits && node ? admits(node) : true,
    };
  });
  const byType = Object.fromEntries(
    [...typeCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );

  const exactNameRows = listAllInSchemas
    ? []
    : taggedResults.filter(r => r.match === 'name' && schemaKey(String((r as Record<string, unknown>).n), model.identifierCaseSensitive) === schemaKey(effectiveQuery, model.identifierCaseSensitive));
  const inScopeRows = exactNameRows.filter(r => r.in_user_filter);
  const resolvedIds = (inScopeRows.length > 0 ? inScopeRows : exactNameRows).map(r => String((r as Record<string, unknown>).id));

  const visibleNodeCount = countVisibleNodes(model, activeFilter);
  const filterContext = activeFilter && visibleNodeCount < model.nodes.length ? {
    active_schemas: activeFilter.schemas,
    active_types: activeFilter.types,
    focus_schemas: activeFilter.focusSchemas?.length ? activeFilter.focusSchemas : null,
    hide_isolated: activeFilter.hideIsolated ?? false,
    visible_node_count: visibleNodeCount,
    total_node_count: model.nodes.length,
    all_schemas: allSchemas,
  } : null;

  const base = {
    results: taggedResults,
    total: taggedResults.length,
    by_type: byType,
    ...(filterContext ? { filter_context: filterContext } : {}),
    ...(resolvedIds.length > 0 ? { name_match: { status: resolvedIds.length === 1 ? 'unique' : 'ambiguous', ids: resolvedIds } } : {}),
  };

  if (taggedResults.length === 0) {
    if (appliedSchemaFilter) {
      const crossHits = searchCatalog(model.nodes, effectiveQuery, 10);
      const foundSchemas = crossHits.length > 0
        ? [...new Set(crossHits.map(n => n.schema).filter(Boolean))]
        : [];
      const schemaHint = foundSchemas.length > 0
        ? ` Matches in [${foundSchemas.join(', ')}] without the schema filter.${offeredTools.has('lineage_search_ddl') ? ' For DDL, use search_ddl.' : ''}`
        : ' Search without the schema filter, then shorter parts of the name.';
      return {
        ...base,
        ai_hint: `0 results in schemas [${appliedSchemaFilter.join(', ')}].${schemaHint}`,
      };
    }
    return {
      ...base,
      ai_hint: `No results for "${effectiveQuery}". The name may be misspelled, shortened or paraphrased: search shorter parts of it before answering that it does not exist.${offeredTools.has('lineage_search_ddl') ? ' search_ddl finds DDL body matches.' : ''}`,
    };
  }
  return base;
}


/**
 * Full metadata for one object (DDL, columns, neighbors): the primary drill-down tool. Every
 * upstream and downstream neighbor, the DDL and the column list arrive in one reply.
 *
 * @param onDebug - Optional debug sink; logs a `[Normalize]` line when `id` resolves to a different
 *   canonical spelling.
 * @returns The object representation or a "not_found" error.
 */
export function getObjectDetail(
  model: DatabaseModel,
  id: string,
  store?: ColumnStore,
  onDebug?: (msg: string) => void,
): object {
  const nodeMap = getModelNodeMap(model);
  const { input: { id: normalizedId }, normalizations } = normalizeNodeIds({ id }, ['id'], nodeMap, model.identifierCaseSensitive);
  if (onDebug) logNormalizations({ debug: onDebug }, 'get_object_detail', normalizations);
  const node      = nodeMap.get(normalizedId);
  if (!node) {
    return makeRejection({ fault: { code: REJECTION_CODES.notFound, path: ['id'], typed: false } });
  }

  const neighbors = model.neighborIndex[normalizedId] ?? { in: [], out: [] };
  const edgeMap   = getModelEdgeTypeMap(model);

  const up = neighbors.in.map(nid => presentNeighbor(nid, normalizedId, nodeMap, edgeMap, true));
  const dn = neighbors.out.map(nid => presentNeighbor(nid, normalizedId, nodeMap, edgeMap, false));

  const detail = projectObject(node, store);
  const columns    = detail.columns?.map(c => presentColumn(c)) ?? undefined;
  const foreignKeys = presentForeignKeys(detail.foreignKeys) ?? null;

  const base: Record<string, unknown> = strip({
    id:           node.id,
    schema:       node.schema,
    name:         node.name,
    type:         node.type,
    external_type: node.externalType || undefined,
    external_url:  node.externalUrl  || undefined,
    columns,
    foreign_keys:  foreignKeys || undefined,
    up:            up.length > 0 ? up : undefined,
    dn:            dn.length > 0 ? dn : undefined,
  });

  const ddl = getNodeDdl(node.id, nodeMap, store) ?? null;

  const unrelMap = buildUnrelatedMap(model);
  const unrelKey = localNameKey(node, model.identifierCaseSensitive);
  const unresolved_refs = unrelKey ? unrelMap.get(unrelKey) : undefined;

  return { ...base, ddl, unresolved_refs };
}

/**
 * The graph view's trace by level (`traceNodeWithLevels`) in one call, so multi-object lineage
 * asks need no per-node detail calls. The scope must fit the discovery node cap; with
 * `include_ddl` the DDL budget is enforced before the payload is built. The walk stays within the
 * user filter, or runs on the whole model when the origin is outside it. With `include_dml`
 * false, write, delete and exec edges are dropped first.
 *
 * @param graph - The whole model's graph.
 * @param activeFilter - The user's filter, or null when none is set.
 * @param budget - The calling turn's budget the discovery guard is measured against.
 * @param answerOnly - The caller can open no exploration (a follow-up on a presented result, or a
 *   turn with the approval card held): an over-budget scope is refused with that variant's hint
 *   and no `scope_proposal`.
 * @param onDebug - Optional debug sink; logs a `[Normalize]` line when `origin` resolves to a
 *   different canonical spelling.
 */
export function getScopeBundle(
  model: DatabaseModel,
  graph: Graph,
  activeFilter: SerializedFilterState | null,
  input: GetScopeBundleInput,
  budget: TurnTokenBudget,
  answerOnly: 'follow_up' | 'card_open' | false,
  store?: ColumnStore,
  onDebug?: (msg: string) => void,
) {
  const nodeMap = getModelNodeMap(model);
  const { input: { origin }, normalizations } = normalizeNodeIds({ origin: input.origin }, ['origin'], nodeMap, model.identifierCaseSensitive);
  if (onDebug) logNormalizations({ debug: onDebug }, 'get_scope_bundle', normalizations);
  const originNode = nodeMap.get(origin);
  if (!originNode) {
    return makeRejection({ fault: { code: REJECTION_CODES.notFound, variant: 'origin', path: ['origin'], typed: false } });
  }

  const includeDdl = input.include_ddl;
  const { upstream_depth: upstreamDepth, downstream_depth: downstreamDepth } = input;

  if (upstreamDepth === 0 && downstreamDepth === 0) {
    const code = REJECTION_CODES.asymmetricDepthBothZero;
    return makeRejection({ code, faults: ['upstream_depth', 'downstream_depth'].map(field => ({ code, variant: 'scope' as const, path: [field], typed: false })) });
  }

  const full = input.include_dml ? graph : buildBareGraph(walkedModel(model, false));
  const walkGraph = activeFilter
    ? resolveBfsGraph(origin, false, buildBareGraph(walkedModel(visibleModel(model, activeFilter), input.include_dml)), full).bfsGraph!
    : full;
  const levels = (depth: number) => (depth === WHOLE_CHAIN_DEPTH ? TRACE_ALL_LEVELS : depth);
  const upstreamDistance = new Map<string, number>();
  const downstreamDistance = new Map<string, number>();
  const { nodeIds, edgeIds } = traceNodeWithLevels(walkGraph, origin, levels(upstreamDepth), levels(downstreamDepth),
    (id, side, level) => (side === 'upstream' ? upstreamDistance : downstreamDistance).set(id, level));

  // An answer-only turn gets a correction; a first trace is offered the scope as a proposal.
  const overBudgetScope = (nodes: number, tokens: number, bytes: number) => (answerOnly
    ? checkScopeTokens(budget, nodes, tokens, bytes, { variant: answerOnly })
    : checkScopeTokens(budget, nodes, tokens, bytes, {}, {
      scope_proposal: { origin: originNode.id, upstream_depth: upstreamDepth, downstream_depth: downstreamDepth },
    }));

  const overCap = overBudgetScope(nodeIds.size, 0, 0);
  if (overCap) return overCap;

  let ddlChars = 0;
  let ddlTokens = 0;
  for (const id of nodeIds) {
    const ddl = getNodeDdl(id, nodeMap, store);
    if (!ddl) continue;
    ddlChars += ddl.length;
    ddlTokens += countTokens(ddl, budget.tokenMargin.value);
  }
  if (includeDdl) {
    const admission = overBudgetScope(nodeIds.size, ddlTokens, ddlChars);
    if (admission) return admission;
  }

  const edges = edgeRows(model, walkGraph, edgeIds);

  const edgeTypeMap = getModelEdgeTypeMap(model);
  const admits = activeFilter ? userFilterAdmits(model, activeFilter) : null;
  const nodes = [...nodeIds]
    .map(id => nodeMap.get(id))
    .filter((n): n is LineageNode => !!n)
    .map(n => {
      const base = presentNode(
        n,
        model.neighborIndex,
        n.id === origin ? { nodeMap, edgeTypeMap } : undefined,
      );
      const payload: Record<string, unknown> = {
        ...base,
        uh: upstreamDistance.get(n.id),
        dh: downstreamDistance.get(n.id),
      };
      if (includeDdl && SCRIPT_TYPES.has(n.type)) {
        payload.ddl = getNodeDdl(n.id, nodeMap, store) ?? null;
      } else if (includeDdl) {
        const cols = getNodeColumns(n.id, nodeMap, store);
        if (cols?.length) payload.cols = cols.map(c => presentColumn(c));
      }
      return { id: n.id, ...strip(payload), in_user_filter: admits ? admits(n) : true };
    });

  return {
    origin: originNode.id,
    direction: 'bidirectional',
    upstream_depth: upstreamDepth,
    downstream_depth: downstreamDepth,
    include_ddl: includeDdl,
    scope: {
      nodes: nodes.length,
      edges: edges.length,
      estimated_ddl_chars: ddlChars,
      estimated_ddl_tokens: ddlTokens,
    },
    nodes,
    edges,
  };
}


/** `[source, target, type]` of each graph edge, typed as the other tools type them. */
function edgeRows(model: DatabaseModel, graph: Graph, edgeIds: Iterable<string>): Array<[string, string, string]> {
  const types = getModelEdgeTypeMap(model);
  return [...edgeIds].map(edge => {
    const [source, target] = [graph.source(edge), graph.target(edge)];
    return [source, target, types.get(`${source}→${target}`)!];
  });
}

/** `[source, target, type]` of every model edge, of any type, with both ends in `ids`. */
export function edgesAmong(model: DatabaseModel, ids: ReadonlySet<string>): Array<[string, string, string]> {
  const types = getModelEdgeTypeMap(model);
  return model.edges
    .filter(e => ids.has(e.source) && ids.has(e.target))
    .map(e => [e.source, e.target, types.get(`${e.source}→${e.target}`)!]);
}

/** The model a trace or path walks: every edge, or without the write, delete and exec edges. */
function walkedModel(model: DatabaseModel, includeDml: boolean): DatabaseModel {
  if (includeDml) return model;
  const types = getModelEdgeTypeMap(model);
  return { ...model, edges: model.edges.filter(e => types.get(`${e.source}→${e.target}`) === 'read') };
}

/** One object row of the graph tools, marked in or out of the user filter. */
function graphNodeRows(model: DatabaseModel, activeFilter: SerializedFilterState | null, ids: Iterable<string>, levels?: (id: string) => object) {
  const nodeMap = getModelNodeMap(model);
  const admits = activeFilter ? userFilterAdmits(model, activeFilter) : null;
  return [...ids].map(id => {
    const node = nodeMap.get(id)!;
    return { id: node.id, ...presentNode(node, model.neighborIndex), ...levels?.(id), in_user_filter: admits ? admits(node) : true };
  });
}

/**
 * Canonical ids of `raw` (`pointers[i]` locates `raw[i]` in the call), or the `not_found`
 * rejection naming the fields whose id the model does not hold.
 */
function resolveGraphIds(model: DatabaseModel, raw: readonly string[], pointers: readonly string[]): string[] | ToolRejection {
  const nodeMap = getModelNodeMap(model);
  const resolved = raw.map(id => resolveModelNodeId(id, nodeMap, model.identifierCaseSensitive));
  const unknown = pointers.filter((_, index) => !resolved[index]);
  if (unknown.length > 0) return makeRejection({ code: REJECTION_CODES.notFound, faults: unknown.map(pointer => ({ code: REJECTION_CODES.notFound, path: pointer.slice(1).split('/'), typed: false })) });
  return resolved as string[];
}

/**
 * The graph view's Find Path (`computeShortestPath`) on the full model, as the view runs it: nodes
 * in path order, `found: false` with no nodes when neither direction connects them.
 */
export function getPath(model: DatabaseModel, activeFilter: SerializedFilterState | null, input: GetPathInput): object {
  const ids = resolveGraphIds(model, [input.start, input.end], ['/start', '/end']);
  if (!Array.isArray(ids)) return ids;
  const [start, end] = ids;
  const graph = buildBareGraph(walkedModel(model, input.include_dml));
  const path = computeShortestPath(graph, start, end);
  return {
    start,
    end,
    found: path !== null,
    nodes: graphNodeRows(model, activeFilter, path?.nodeIds ?? []),
    edges: edgeRows(model, graph, path?.edgeIds ?? []),
  };
}

/**
 * Resolves a graph preview's node ids to canonical ids and collects the edges among `ids`. Styling
 * applies only to shown objects, and a node carries one section badge, so a node outside `ids` or
 * in two sections is rejected with one fault per path.
 */
export function getGraphPreviewScope(model: DatabaseModel, activeFilter: SerializedFilterState | null, input: CreateGraphPreviewInput) {
  const { highlight_groups: highlights, sections, notes } = input;
  const located = [
    ...input.ids.map((id, i) => [id, `/ids/${i}`] as const),
    ...highlights.flatMap((group, g) => group.node_ids.map((id, i) => [id, `/highlight_groups/${g}/node_ids/${i}`] as const)),
    ...sections.flatMap((section, s) => section.node_ids.map((id, i) => [id, `/sections/${s}/node_ids/${i}`] as const)),
    ...notes.map((note, n) => [note.node_id, `/notes/${n}/node_id`] as const),
  ];
  const raw = located.map(([id]) => id);
  const resolved = resolveGraphIds(model, raw, located.map(([, pointer]) => pointer));
  if (!Array.isArray(resolved)) return resolved;
  const canonical = new Map(raw.map((id, index) => [id, resolved[index]]));
  const canon = (id: string) => canonical.get(id)!;
  const inScope = new Set(input.ids.map(canon));

  const faults: Array<{ path: string; id: string; section?: number; repeatedNote?: true }> = [];
  const checkInScope = (path: string, rawId: string): boolean => {
    const id = canon(rawId);
    if (inScope.has(id)) return true;
    faults.push({ path, id });
    return false;
  };
  highlights.forEach((group, g) => group.node_ids.forEach((id, n) => checkInScope(`/highlight_groups/${g}/node_ids/${n}`, id)));
  const sectionOf = new Map<string, number>();
  sections.forEach((section, s) => section.node_ids.forEach((rawId, n) => {
    const path = `/sections/${s}/node_ids/${n}`;
    if (!checkInScope(path, rawId)) return;
    const id = canon(rawId);
    const first = sectionOf.get(id);
    if (first === undefined) sectionOf.set(id, s);
    else if (first !== s) faults.push({ path, id, section: first });
  }));
  notes.forEach((note, n) => checkInScope(`/notes/${n}/node_id`, note.node_id));
  for (const n of conflictingNoteIndexes(notes, note => canon(note.node_id))) {
    faults.push({ path: `/notes/${n}/node_id`, id: canon(notes[n]!.node_id), repeatedNote: true });
  }
  if (faults.length > 0) {
    return makeRejection({
      code: REJECTION_CODES.validation,
      faults: faults.map(({ path, id, section, repeatedNote }) => (repeatedNote
        ? { code: 'repeated_node_id' as const, variant: 'notes' as const, path: path.slice(1).split('/'), facts: {}, typed: false as const }
        : {
          code: REJECTION_CODES.validation,
          variant: section === undefined ? 'not_in_ids' : 'two_sections',
          path: path.slice(1).split('/'),
          facts: { section, id },
          typed: false as const,
        })),
      detail: { ids: [...new Set(faults.map(fault => fault.id))] },
    });
  }

  return {
    nodeIds: [...inScope],
    nodes: graphNodeRows(model, activeFilter, inScope),
    edges: edgesAmong(model, inScope),
    view: {
      highlight_groups: highlights.map(group => ({ ...group, node_ids: group.node_ids.map(canon) })),
      sections: sections.map(section => ({ ...section, node_ids: section.node_ids.map(canon) })),
      notes: notes.map(note => ({ ...note, node_id: canon(note.node_id) })),
    },
  };
}

/**
 * Columns (with type and nullability) and foreign keys of neighbor nodes, for pruning decisions
 * when the focus SQL hides them, e.g. `SELECT * FROM dbo.FactSales`. No DDL bodies: DDL is for
 * discovery and synthesis (`get_object_detail`). Callers validate ids with
 * `NavigationEngine.validateNeighborIds`.
 *
 * @param ids - Canonical node ids that passed `NavigationEngine.validateNeighborIds`.
 * @returns `{ results: [...], total }`, one row per id. `columns` is always present, `[]` for an
 *   object with none (a procedure), so an empty answer reads as an answer.
 * @throws When an id is not a model node (a caller that skipped engine validation).
 */
export function getNeighborColumns(
  model: DatabaseModel,
  ids: string[],
  store?: ColumnStore,
): object {
  const nodeMap = getModelNodeMap(model);
  const results = ids.map(id => {
    const node = nodeMap.get(id);
    if (!node) throw new Error('get_neighbor_columns received an id outside the model; validate ids with NavigationEngine.validateNeighborIds first');
    const cols = getNodeColumns(id, nodeMap, store);
    const foreignKeys = presentForeignKeys(node.fks);
    return {
      ...strip({
        id:           node.id,
        schema:       node.schema,
        name:         node.name,
        type:         node.type,
        foreign_keys: foreignKeys?.length ? foreignKeys : undefined,
      }),
      columns: (cols ?? []).map(c => presentColumn(c)),
    };
  });
  return { results, total: results.length };
}




/**
 * Structural graph analysis (hubs, islands, longest paths, cycles) on the user's filtered graph,
 * with the sidebar's config so both report the same groups.
 *
 * @param filter - The mirrored user filter; null analyzes the whole model.
 */
export function runAnalysis(
  model: DatabaseModel,
  filter: SerializedFilterState | null,
  type: AnalysisType,
  analysis: AnalysisConfig,
  maxNodes: number,
): object {
  // The sidebar lists orphans with Hide Isolated off.
  const scope = type === 'orphans' && filter ? { ...filter, hideIsolated: false } : filter;
  const result = runGraphAnalysis(buildBareGraph(visibleModel(model, scope)), type, analysis, maxNodes);

  return {
    type:         result.type,
    summary:      result.summary,
    groups:       result.groups,
    total_groups: result.groups.length,
  };
}

/**
 * Collapses line numbers to a compact ascending range list, e.g. `[4,5,6,9]` → `"4-6, 9"`.
 *
 * @param lines - The line numbers, in any order, duplicates allowed.
 * @returns The ranges as one string; only genuinely consecutive numbers are joined.
 */
function toLineRanges(lines: number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    const n = sorted[i];
    if (n === prev + 1) { prev = n; continue; }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    start = n;
    prev = n;
  }
  return parts.join(', ');
}

/** Hint on a located long line: the row is not served as text; the DDL read shows it whole. */
const LONG_LINE_HINT = `These lines match but are longer than ${SEARCH_LINE_MAX_CHARS} characters, so no row shows them. Read the object's DDL with lineage_get_object_detail and go to the line number; match_offset is where the match starts within the line.`;

/**
 * Grep-style regex search over scriptable DDL: every match under its object with its 1-based line
 * and context, nothing sliced. An empty result is stated as a fact; an unusable pattern is an
 * error naming the regex problem.
 *
 * Hits inside a SQL comment carry `commented: true`, and hits inside an `IF`/`WHILE` block carry
 * `enclosing_predicate`. Both are marked, never filtered: a comment can hold the answer. Matching
 * is per whole line; a match on a line longer than `SEARCH_LINE_MAX_CHARS` is located in
 * `searched.long_lines` instead of served as a row.
 *
 * @param onDebug - Optional sink for a debug line when `query` is rewritten or a line is located.
 * @returns Matches grouped per object in `by_object`, or the empty/invalid fact.
 */
export async function searchDdl(
  model: DatabaseModel,
  query: string,
  store?: ColumnStore,
  onDebug?: (msg: string) => void,
  signal?: AbortSignal,
  workerUrl?: URL,
): Promise<object> {
  if (query.length > REGEX_MAX_LENGTH) {
    return invalidQuery('too_long');
  }

  const compiled = compileSearchRegex(query, onDebug);
  if (!compiled.ok) {
    return invalidQuery('not_compiled', regexRejectHint(query, compiled));
  }

  const searchableNodes: SearchableNode[] = [];
  for (const n of model.nodes) {
    if (!SCRIPT_TYPES.has(n.type)) continue;
    const bodyScript = store?.getDdl(n.id) ?? n.bodyScript;
    if (!bodyScript) continue;
    searchableNodes.push({ id: n.id, name: n.name, schema: n.schema, type: n.type, bodyScript });
  }
  let scanned: import('../../utils/modelSearch').BodyScanResult;
  try {
    const reply = await executeIsolatedRegexSearch({
      pattern: query, nodes: searchableNodes, types: [...SCRIPT_TYPES],
    }, signal, workerUrl);
    if (!reply.ok) throw new Error('Search worker did not return a DDL result.');
    const nodesById = new Map(searchableNodes.map(node => [node.id, node]));
    scanned = {
      ...reply.scan,
      matches: reply.scan.matches.map(({ nodeId, ...match }) => ({ ...match, node: nodesById.get(nodeId)! })),
      oversized: reply.scan.oversized.map(({ nodeId, ...hit }) => ({ ...hit, node: nodesById.get(nodeId)! })),
    };
  } catch (error: unknown) {
    if (error instanceof RegexSearchExecutionError && error.reason === 'deadline') {
      return invalidQuery('deadline');
    }
    throw error;
  }

  const bodies = searchableNodes.length;
  const cutLineCount = scanned.oversized.reduce((sum, t) => sum + t.lines.length, 0);
  if (cutLineCount > 0) {
    onDebug?.(`searchDdl: ${cutLineCount} matching lines in ${scanned.oversized.length} objects exceed ${SEARCH_LINE_MAX_CHARS} characters — located in searched.long_lines, pattern="${query}"`);
  }
  const searched = {
    bodies,
    types: [...SCRIPT_TYPES],
    ...(cutLineCount > 0
      ? {
        long_lines: {
          max_chars: SEARCH_LINE_MAX_CHARS,
          objects:   scanned.oversized.map(t => ({ id: t.node.id, lines: t.lines })),
          hint:      LONG_LINE_HINT,
        },
      }
      : {}),
  };
  const matches = scanned.matches;

  if (matches.length === 0) return { total: 0, objects: 0, searched };

  type Hit = { line: number; context: string; commented?: true; enclosing_predicate?: string };
  const hitsByObject = new Map<string, { id: string; name: string; type: string; commentedLines: number[]; matches: Hit[] }>();
  for (const m of matches) {
    let group = hitsByObject.get(m.node.id);
    if (!group) {
      group = { id: m.node.id, name: m.node.name, type: m.node.type, commentedLines: [], matches: [] };
      hitsByObject.set(m.node.id, group);
    }
    group.matches.push({
      line:    m.line,
      context: m.snippet,
      ...(m.commented ? { commented: true as const } : {}),
      ...(m.enclosingPredicate ? { enclosing_predicate: m.enclosingPredicate } : {}),
    });
    if (m.commented) group.commentedLines.push(m.line);
  }
  const byObject = [...hitsByObject.values()].map(g => ({
    id: g.id, name: g.name, type: g.type, hits: g.matches.length,
    ...(g.commentedLines.length
      ? { commented_hits: g.commentedLines.length, commented_lines: toLineRanges(g.commentedLines) }
      : {}),
    matches: g.matches,
  }));
  return {
    total: matches.length,
    objects: byObject.length,
    by_object: byObject,
    searched,
  };
}
