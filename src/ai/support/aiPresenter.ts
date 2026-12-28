/** Projects lineage models into compact model-facing payloads with consistent field names. */
import { columnFacts } from '../../engine/shared/columnFacts';
import { keyEnforcement, type LineageEdge, type LineageNode, type ColumnDef, type SchemaInfo, type NeighborIndex, type ForeignKeyInfo } from '../../engine/types';
import type { SerializedFilterState } from '../../engine/projectStore';
import type { HopKeys, KeySuffix } from '../sm/smTypes';


/** Prunes null, undefined, false, empty strings and empty arrays from a record (shallow copy). */
export function strip<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) =>
      v !== null && v !== undefined && v !== false && v !== '' &&
      !(Array.isArray(v) && v.length === 0)
    )
  ) as Partial<T>;
}

const EDGE_TYPE_MAP: Record<string, string> = { body: 'read', exec: 'exec' };
const NULLABLE_VALUES = new Set(['true', 'True', 'NULL']);

/**
 * Maps internal edge types to the AI-facing 'read', 'write', 'delete' or 'exec'. `LineageEdge.type`
 * is provenance, not direction: only a procedure's outbound `body` edge is a mutation, and a
 * `deleteOnly` write supplies no data.
 */
export function edgeApiType(edge: Pick<LineageEdge, 'type' | 'deleteOnly'>, sourceNodeType: string): string {
  if (edge.type === 'body' && sourceNodeType === 'procedure') return edge.deleteOnly ? 'delete' : 'write';
  return EDGE_TYPE_MAP[edge.type] ?? 'read';
}


/** A delete removes rows and an EXEC is a call: neither passes data between its two ends. */
export function carriesData(kind: string | undefined): boolean {
  return kind !== 'delete' && kind !== 'exec';
}

/** A minimal database node for cross-layer presentation. */
type PresentableNode = Pick<LineageNode, 'id' | 'schema' | 'name' | 'type'> & {
  /** Optional metadata for external/linked resources. */
  externalType?: string
};

/**
 * Optional context that lets {@link presentNode} serve a node's `in`/`out` neighbor split instead
 * of only the scalar `deg`.
 */
export type NodeNeighborSplitContext = {
  /** Full node lookup, needed to resolve each neighbor id to its schema/name/type. */
  nodeMap: Map<string, LineageNode>;
  /** `"source→target"` to API edge type, as built by `buildEdgeTypeMap`. */
  edgeTypeMap: Map<string, string>;
};

/**
 * Compact node record with abbreviated keys (`s`, `n`, `t`, `deg`). `in`/`out` arrays appear only
 * when `splitContext` and a `neighborIndex` entry are given, since `deg` cannot say which side.
 */
export function presentNode(
  node: PresentableNode,
  neighborIndex?: NeighborIndex,
  splitContext?: NodeNeighborSplitContext,
): Record<string, unknown> {
  const entry = neighborIndex?.[node.id];
  const deg = entry !== undefined
    ? entry.in.length + entry.out.length
    : undefined;
  const inSplit = entry && splitContext
    ? entry.in.map(nid => presentNeighbor(nid, node.id, splitContext.nodeMap, splitContext.edgeTypeMap, true))
    : undefined;
  const outSplit = entry && splitContext
    ? entry.out.map(nid => presentNeighbor(nid, node.id, splitContext.nodeMap, splitContext.edgeTypeMap, false))
    : undefined;
  return strip({
    id:  node.id,
    s:   node.schema,
    n:   node.name,
    t:   node.type,
    deg,
    in:  inSplit,
    out: outSplit,
    ext: node.externalType || undefined,
  });
}

/**
 * Abbreviated {@link columnFacts} for `getObjectDetail`. A fact the model does not declare is
 * omitted, never invented.
 */
export function presentColumn(col: ColumnDef): Record<string, unknown> {
  const f = columnFacts(col);
  return {
    ...strip({ n: f.name, t: f.type }),
    ...(f.nullable !== undefined && { nl: f.nullable }),
    ...strip({ pk: f.pk, uq: f.unique, ck: f.check, ex: f.extra, computed_as: f.computedExpression, default: f.defaultExpression }),
  };
}

/**
 * One-line column summary for "Hop Context"; models read prose lists better than dense JSON. Keys
 * are absent: a mark per column cannot express a composite key ({@link presentKeys}).
 */
export function presentColumnCompact(col: ColumnDef): string {
  const parts = [col.name];
  if (col.extra === 'COMPUTED') {
    parts.push('COMPUTED');
    return parts.join(' ');
  }
  if (columnFacts(col).type) parts.push(col.type);
  const nullable = NULLABLE_VALUES.has(col.nullable ?? '');
  if (col.nullable) parts.push(nullable ? 'nullable' : 'not null');
  if (col.check) parts.push('CK');
  if (col.extra === 'IDENTITY') parts.push(col.extra);
  if (col.defaultExpression) parts.push(`DEFAULT ${col.defaultExpression}`);
  else if (nullable && col.defaultExpression === undefined) parts.push('no DEFAULT');
  return parts.join(', ');
}

/** Summarizes a Foreign Key in a compact "pointer" format, `ColumnA, ColumnB → Schema.Table`. */
export function presentFkCompact(fk: { columns: string[]; refSchema: string; refTable: string }): string {
  return `${fk.columns.join(', ')} → ${fk.refSchema}.${fk.refTable}`;
}

const KEY_SUFFIX = {
  enforced: '', not_enforced: '_not_enforced', unknown: '_enforcement_unknown',
} as const satisfies Record<ReturnType<typeof keyEnforcement>, KeySuffix>;

/**
 * A table's declared keys as complete column lists: `primary_key` in key order, one `unique` list
 * per constraint or index (a filtered index ends with its `WHERE …`), `foreign_keys` compact. An
 * absent key has no field; a key not known to be enforced says so in its name.
 *
 * @param fks - The foreign keys to serve; the caller keeps those whose tables the hop shows.
 * @param dbPlatform - The model's platform label.
 */
export function presentKeys(
  columns: readonly ColumnDef[] | undefined, uniqueKeys: string[][] | undefined, fks: readonly ForeignKeyInfo[],
  dbPlatform: string | undefined,
): HopKeys {
  const suffix = KEY_SUFFIX[keyEnforcement(dbPlatform)];
  const primaryKey = columns?.filter(col => col.pkOrdinal)
    .sort((a, b) => a.pkOrdinal! - b.pkOrdinal!).map(col => col.name);
  return {
    ...(primaryKey?.length && { [`primary_key${suffix}`]: primaryKey }),
    ...(uniqueKeys?.length && { [`unique${suffix}`]: uniqueKeys }),
    ...(fks.length > 0 && { [`foreign_keys${suffix}`]: fks.map(presentFkCompact) }),
  };
}

/** Maps a node's foreign keys to the snake_case model-facing shape; `undefined` without `fks`. */
export function presentForeignKeys(
  fks: ForeignKeyInfo[] | undefined,
): Array<Record<string, unknown>> | undefined {
  return fks?.map(fk => ({
    name: fk.name,
    columns: fk.columns,
    ref_schema: fk.refSchema,
    ref_table: fk.refTable,
    ref_columns: fk.refColumns,
    on_delete: fk.onDelete,
  }));
}

/** Compact schema statistics (node and type counts) for `getContext`. */
export function presentSchema(schema: SchemaInfo): Record<string, unknown> {
  return strip({
    name: schema.name,
    n:    schema.nodeCount,
    t:    schema.types['table']     || undefined,
    v:    schema.types['view']      || undefined,
    p:    schema.types['procedure'] || undefined,
    f:    schema.types['function']  || undefined,
    ext:  schema.types['external']  || undefined,
  });
}

/**
 * A neighbor and its edge type for `getObjectDetail`'s upstream/downstream arrays. The edge type
 * separates data flow from execution flow.
 */
export function presentNeighbor(
  nid: string,
  originId: string,
  nodeMap: Map<string, LineageNode>,
  edgeMap: Map<string, string>,
  isUpstream: boolean,
): Record<string, unknown> {
  const n = nodeMap.get(nid);
  const edgeKey = isUpstream ? `${nid}→${originId}` : `${originId}→${nid}`;
  return strip({
    id: nid,
    s:  n?.schema || undefined,
    n:  n?.name   ?? nid,
    t:  n?.type   || undefined,
    // No model edge: the object is not loaded and the kind of its link is not known.
    e:  edgeMap.get(edgeKey),
  });
}

/**
 * Compact UI filter state. The applied bookmark is not a filter member; its object count rides
 * here as `bookmark_nodes`, for awareness only.
 */
export function presentFilter(filter: SerializedFilterState, bookmarkCount?: number): Record<string, unknown> {
  return {
    schemas:           filter.schemas,
    types:             filter.types,
    ...strip({
      searchTerm:        filter.searchTerm        || undefined,
      hideIsolated:      filter.hideIsolated       || undefined,
      focusSchemas:      filter.focusSchemas?.length > 0 ? filter.focusSchemas : undefined,
      showExternalRefs:  filter.showExternalRefs   || undefined,
      externalRefTypes:  filter.externalRefTypes?.length > 0 ? filter.externalRefTypes : undefined,
      exclusionPatterns: filter.exclusionPatterns?.length ? filter.exclusionPatterns : undefined,
      bookmark_nodes:    bookmarkCount && bookmarkCount > 0 ? bookmarkCount : undefined,
    }),
  };
}
