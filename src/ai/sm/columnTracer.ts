import { resolveScalarReturnTarget, resolveFunctionCallerTarget } from './scalarReturnBinding';
import { ColumnAspect, ColumnFlowEntry, ColumnEdge, HopFinding, InvalidRoute } from './smTypes';
import { SCRIPT_TYPES, type DatabaseModel, type LineageNode } from '../../engine/types';
import { isIndirectOnly } from '../../engine/shared/bridgeContract';
import { resolveModelNodeId } from '../support/inputNormalization';
import { edgeApiType } from '../support/aiPresenter';
import { getNodeColumns } from '../support/graphUtils';
import { ColumnStore } from '../../engine/columnStore';
import { computeUnaccounted } from './smCompleteness';
import { normalizeColName, schemaKey } from '../../utils/sql';
import { DirectedGraph } from 'graphology';
import { bfsFromNode } from 'graphology-traversal';

/**
 * Debug/info/warn/error sink shape shared by every optional logger this module accepts — a local
 * alias, not `engine/graphGuards`' `LogFn`, since `columnTracer.ts` isn't on the
 * `src/ai -> src/engine` coupling allowlist.
 */
type TracerLogFn = (level: 'info' | 'debug' | 'warn' | 'error', msg: string, err?: unknown) => void;

/** Traces column-level lineage (Column Flow) between database objects. */
export class ColumnTracer {
  private aspect: ColumnAspect;

  /**
   * @param initialAspect - Existing aspect to continue from instead of a fresh one; the engine
   *   always starts fresh.
   *
   * `target_columns` and `active_columns` are copied, never aliased: the snapshot invariant is
   * `JSON.stringify(init.targetColumns) === JSON.stringify(columnAspect.target_columns)`, so a
   * shared array would let an in-place edit rewrite the frozen target set.
   */
  constructor(targetColumns: string[], initialAspect?: ColumnAspect, private readonly identifierCaseSensitive = false) {
    this.aspect = initialAspect ?? {
      target_columns: [...targetColumns],
      active_columns: [...targetColumns],
      edges: [],
    };
  }

  private columnKey = (value: string): string => normalizeColName(value, this.identifierCaseSensitive);

  get state(): ColumnAspect {
    return this.aspect;
  }

  /**
   * The aspect as delivered, minus the edges whose endpoint the render dispositioned away. A
   * projection for delivery only: {@link state} keeps every committed edge, so the state dump and
   * completeness accounting see the full chain. An edge outside the {@link columnAttachment} of
   * `roots` (its path ran through a withheld endpoint) is withheld too and named in one `log` line.
   * A value edge that is not {@link ColumnAttachment.direct} is delivered with `indirect: true`;
   * nothing else of an edge is rewritten and no edge is added.
   *
   * @param droppedEndpointIds - Endpoint node ids the render withheld; empty on almost every call.
   * @param rendered - Node ids of the delivered object result; an edge whose destination or
   *   authoring hop is outside it is withheld. A source may lie outside.
   * @returns The aspect to deliver; the live state itself when nothing was withheld or marked.
   */
  deliveredState(
    droppedEndpointIds: ReadonlySet<string>,
    roots: readonly { node: string; col: string }[],
    direction: 'upstream' | 'downstream' | 'both',
    log?: TracerLogFn,
    rendered?: ReadonlySet<string>,
  ): ColumnAspect {
    const present = this.aspect.edges.filter(
      e => !droppedEndpointIds.has(e.from_node) && !droppedEndpointIds.has(e.to_node));
    const kept = rendered ? present.filter(e => rendered.has(e.to_node) && rendered.has(e.hop_node)) : present;
    if (kept.length < present.length) {
      const absent = present.filter(e => !kept.includes(e)).map(e => `${e.from_node}.${e.from_col} -> ${e.to_node}.${e.to_col} (hop ${e.hop_node})`);
      log?.('debug', `[Disposition] getResult withholds ${absent.length} column edge(s) whose destination or authoring hop is not in the delivered object result — ${absent.join(', ')}`);
    }
    const endpointKey = columnEndpointKeyFactory(new Map(), this.identifierCaseSensitive);
    const closure = columnAttachment(roots, kept, direction, endpointKey);
    const attached = kept.filter(e => closure.attaches(e));
    if (attached.length < kept.length) {
      const detached = kept.filter(e => !attached.includes(e)).map(e => `${e.from_node}.${e.from_col} -> ${e.to_node}.${e.to_col}`);
      log?.('debug', `[Disposition] getResult withholds ${detached.length} column edge(s) outside the closure of the tracked roots — ${detached.join(', ')}`);
    }
    const delivered = attached.map(e => isIndirectOnly(e.transforms) || closure.direct(e) ? e : { ...e, indirect: true as const });
    return delivered.every((e, i) => e === this.aspect.edges[i]) && delivered.length === this.aspect.edges.length
      ? this.aspect : { ...this.aspect, edges: delivered };
  }

  /** Columns requested at the start of the trace. */
  get targetColumns(): string[] {
    return this.aspect.target_columns;
  }

  /** Tracked columns served to the next hop. */
  get activeColumns(): string[] {
    return this.aspect.active_columns;
  }

  /** Column-flow edges committed so far. */
  get edges(): ColumnEdge[] {
    return this.aspect.edges;
  }

  /** The {@link columnAttachment} of `roots` over every committed edge. */
  private chain(roots: readonly { node: string; col: string }[], direction: 'upstream' | 'downstream' | 'both'): ColumnAttachment {
    return columnAttachment(roots, this.aspect.edges, direction, columnEndpointKeyFactory(new Map(), this.identifierCaseSensitive));
  }

  /** Distinct nodes at either end of a committed edge. */
  committedNodeIds(): ReadonlySet<string> {
    return new Set(this.aspect.edges.flatMap(edge => [edge.from_node, edge.to_node]));
  }

  /** Replaces the active column set after a hop commits new edges. */
  setActiveColumns(columns: string[]): void {
    this.aspect.active_columns = columns;
  }

  /**
   * Active tracked columns the AI left unaccounted for in this hop's `column_flow`: every active
   * column must be continued (an entry with upstream real columns) or produced here
   * (`upstream_columns: []`). UPSTREAM accounts via `active_columns − {out_col}`; DOWNSTREAM
   * against `out_col` UNION every `upstream_columns[].col`, since the active column lives on the
   * PREVIOUS node. A non-empty result is returned on the hop ack as data; the hop is not rejected.
   */
  unaccountedActiveColumns(columnFlow: ColumnFlowEntry[], traceDirection: 'upstream' | 'downstream'): string[] {
    const accounted = traceDirection === 'downstream'
      ? columnFlow.flatMap(e => [e.out_col, ...e.upstream_columns.map(r => r.col)])
      : columnFlow.map(e => e.out_col);
    return computeUnaccounted(this.aspect.active_columns, accounted, this.identifierCaseSensitive);
  }

  /**
   * Resolves which columns are active for a candidate node, bounded to the traced spine: the
   * columns flowing *from* it into the tracked chain (staged by the routing hop), plus a non-bodied
   * carrier it writes, since a carrier is never analysed and its producers owe the column.
   * Off-spine `entryColumns` are dropped, NORMALIZE-WITH-LOG via `log`. An empty spine (candidate
   * not yet staged) falls back to `entryColumns` so the node still dispatches.
   *
   * @param log - Optional logger; the caller supplies the one it already holds.
   * @param traceDirection - `from_node`/`from_col` name the supplier side (next node, upstream);
   *   `to_node`/`to_col` the write target (next node, downstream).
   * @param roots - With `direction`, the chain of {@link spineEndpointsFor}.
   */
  determineActiveColumnsForCandidate(
    candidateNodeId: string,
    entryColumns: string[],
    writtenCarrierIds: ReadonlySet<string> = new Set(),
    log: TracerLogFn | undefined,
    traceDirection: 'upstream' | 'downstream',
    roots: readonly { node: string; col: string }[],
    direction: 'upstream' | 'downstream' | 'both',
  ): string[] {
    const spineByNorm = new Map<string, string>();
    for (const ref of this.spineEndpointsFor(candidateNodeId, writtenCarrierIds, traceDirection, roots, direction)) {
      const key = this.columnKey(ref.col);
      if (!spineByNorm.has(key)) spineByNorm.set(key, ref.col);
    }
    if (spineByNorm.size === 0) return entryColumns;
    const spine = [...spineByNorm.values()];
    if (log && entryColumns.length > 0) {
      const spineNorms = new Set(spineByNorm.keys());
      const dropped = entryColumns.filter((c) => !spineNorms.has(this.columnKey(c)));
      if (dropped.length > 0) {
        log('debug', `[Normalize] entry columns bound to spine id=${candidateNodeId} from=[${entryColumns.join(', ')}] to=[${spine.join(', ')}] — off-spine entry column(s) dropped: [${dropped.join(', ')}]`);
      }
    }
    return spine;
  }

  /**
   * The committed endpoints a candidate owns on the traced spine, as qualified identities.
   * Upstream, the source side of a direct committed edge on the candidate or on a non-bodied
   * carrier it writes; downstream, the destination side. Each is an exact recorded (node, column)
   * pair, deduplicated by identity, never a column name matched on another object.
   *
   * @param roots - With `direction`, the chain that decides a direct edge
   *   ({@link ColumnAttachment.direct}).
   * @returns Qualified spine endpoints in commit order.
   */
  spineEndpointsFor(
    candidateNodeId: string,
    writtenCarrierIds: ReadonlySet<string>,
    traceDirection: 'upstream' | 'downstream',
    roots: readonly { node: string; col: string }[],
    direction: 'upstream' | 'downstream' | 'both',
  ): Array<{ node: string; col: string }> {
    const chain = this.chain(roots, direction);
    const endpoints = new Map<string, { node: string; col: string }>();
    for (const e of this.aspect.edges) {
      if (!chain.direct(e)) continue;
      const node = traceDirection === 'downstream' ? e.to_node : e.from_node;
      const col = traceDirection === 'downstream' ? e.to_col : e.from_col;
      if (!col || (node !== candidateNodeId && !writtenCarrierIds.has(node))) continue;
      const key = `${node}|${this.columnKey(col)}`;
      if (!endpoints.has(key)) endpoints.set(key, { node, col });
    }
    return [...endpoints.values()];
  }

  /**
   * Generates chain-continuation questions for the direct column edges staged at the given hop
   * ({@link ColumnAttachment.direct} of `roots` in `direction`: a second contributor gets none),
   * grouped by the upstream node that must next answer each; injected as `<lineage_questions>` in
   * that node's own `<current_task>`.
   *
   * Terminal production (`upstream_columns: []`) stages no edge and no question. Questions are
   * labelled by `edge.from_col` so the wording matches that hop's `<column_trace>` active-column
   * label. Writer edges (`from_node === hop_node`) never spawn one: they attribute the focus's own
   * write rather than continue the chain.
   */
  getColumnLineageQuestionsByNode(
    focusId: string,
    hopCount: number,
    roots: readonly { node: string; col: string }[],
    direction: 'upstream' | 'downstream' | 'both',
  ): Map<string, string[]> {
    const chain = this.chain(roots, direction);
    const hopEdges = this.aspect.edges.filter(
      e => e.hop_node === focusId && e.hop === hopCount && e.from_node !== e.hop_node && chain.direct(e),
    );
    const byNode = new Map<string, string[]>();
    if (hopEdges.length === 0) return byNode;

    const fedByKey = new Map<string, { edge: ColumnEdge; toCols: string[] }>();
    for (const edge of hopEdges) {
      const key = `${edge.from_node}.${edge.from_col}`;
      const group = fedByKey.get(key);
      if (!group) fedByKey.set(key, { edge, toCols: [edge.to_col] });
      else if (!group.toCols.some(c => this.columnKey(c) === this.columnKey(edge.to_col))) group.toCols.push(edge.to_col);
    }

    for (const { edge, toCols } of fedByKey.values()) {
      const fed = toCols.map(c => `\`${c}\``).join(', ');
      const question = `Column \`${edge.from_col}\` at \`${edge.from_node}\`: continues the trace into ${fed} at \`${edge.hop_node}\` — determine its origin here.`;
      const existing = byNode.get(edge.from_node);
      if (existing) existing.push(question);
      else byNode.set(edge.from_node, [question]);
    }
    return byNode;
  }

  /**
   * Validates the submitted column flow, verifying existence of output and upstream columns. Also
   * rejects a self-loop entry (an `upstream_columns` contributor equal to the entry's own resolved
   * `writes_to` target, or the focus when omitted) via {@link InvalidRoute} kind
   * `self_loop_column`, so no edge is staged for it.
   *
   * @param log - Optional logger; a neighbour with zero declared columns cannot be verified, so
   *   only a procedure/external fallback is accepted (logged at `debug`); ordinary table/view
   *   references require declared columns.
   * @param removedSet - Node ids already pruned this run (PRUNE-BEFORE-DEMAND); naming one as an
   *   `upstream_columns` supplier is rejected at declare time, rather than staging a demand
   *   `enqueueHop` can never dispatch.
   * @param traceDirection - The side the task traces: upstream (producers) or downstream
   *   (consumers).
   * @param incomingRefs - Transient qualified endpoints from the task context. Omitted: committed
   *   endpoints anchor validation, or the initial focus columns when none are committed. They
   *   select entry sides; attachment is decided by the {@link columnAttachment} of `roots` alone.
   * @param incomingDownstreamRefs - Explicit downstream obligations at a mixed-side hop, kept
   *   separate from `incomingRefs` to preserve their recorded continuation legs.
   * @param roots - The requested output columns; with the committed and staged edges they define
   *   {@link columnAttachment} in the hop's direction (both sides at a mixed-side hop).
   * @param contributorIds - Canonical ids a contributor may name besides the focus: its object
   *   neighbors and the read suppliers of its declared scalar callers. A column the object does not
   *   declare or a literal is refused wherever the object sits; any other contributor is dropped
   *   with an `absent_contributor` notice. Omitted: adjacency is not checked.
   * @returns Validation result: any error, invalid routes, staged edges and the accepted entry
   *   sides when separate downstream obligations were supplied.
   */
  validateColumnFlow(
    focusId: string,
    finding: Pick<HopFinding, 'column_flow'>,
    nodeMap: Map<string, LineageNode>,
    model: DatabaseModel,
    store: ColumnStore | null,
    log: TracerLogFn | undefined,
    removedSet: ReadonlySet<string> | undefined,
    traceDirection: 'upstream' | 'downstream',
    incomingRefs?: readonly { node: string; col: string }[],
    returnTargets: readonly { node: string; col: string }[] = [],
    callerTargets: readonly { node: string; col: string }[] = [],
    incomingDownstreamRefs: readonly { node: string; col: string }[] = [],
    roots: readonly { node: string; col: string }[] = [],
    contributorIds?: ReadonlySet<string>,
    /** The call's own index of each `finding.column_flow` entry when the list is filtered; paths and reasons name that index. */
    callIndexes?: readonly number[],
  ): { error?: { error: string; hint: string }; invalidRoutes: InvalidRoute[]; stagedEdges: ColumnEdge[]; entrySides?: Array<{ index: number; upstream: boolean; downstream: boolean }> } {
    const identifierKey = (id: string): string => schemaKey(id, model.identifierCaseSensitive);
    const invalidRoutes: InvalidRoute[] = [];
    const stagedEdges: ColumnEdge[] = [];

    const columnFlow = finding.column_flow ?? [];
    const callIndex = (entryIndex: number): number => callIndexes?.[entryIndex] ?? entryIndex;
    if (returnTargets.length) {
      for (const target of returnTargets) {
        const entries = columnFlow.filter(entry => entry.returns_to && resolveModelNodeId(entry.returns_to.node, nodeMap, model.identifierCaseSensitive) === target.node && this.columnKey(entry.returns_to.col) === this.columnKey(target.col));
        if (entries.length !== 1) invalidRoutes.push({ kind: 'bad_return_target', id: focusId, path: 'column_flow', reason: `Scalar caller destination ${target.node}.${target.col} requires exactly one authored returns_to entry.` });
      }
    }
    if (columnFlow.length === 0) {
      return { invalidRoutes, stagedEdges };
    }

    const focusNode = nodeMap.get(focusId);
    if (!focusNode) return { invalidRoutes, stagedEdges };

    const validFocusCols = new Set<string>((getNodeColumns(focusNode.id, nodeMap, store ?? undefined) || []).map((c) => this.columnKey(c.name)));
    const activeNorm = this.aspect.active_columns.map(this.columnKey);
    const entryEdges = new Map<number, ColumnEdge[]>();
    const deleteOnlyEntries = new Set<number>();
    const endpointKey = columnEndpointKeyFactory(nodeMap, model.identifierCaseSensitive);
    const committedRefs = this.aspect.edges.filter(edge => !isIndirectOnly(edge.transforms)).flatMap(edge => [
      { node: edge.from_node, col: edge.from_col },
      { node: edge.to_node, col: edge.to_col },
    ]);
    const anchors = new Map((incomingRefs ?? committedRefs)
      .map(ref => [endpointKey(ref.node, ref.col), `${resolveModelNodeId(ref.node, nodeMap, model.identifierCaseSensitive) ?? ref.node}.${ref.col}`]));
    if (incomingRefs === undefined && committedRefs.length === 0) {
      for (const col of this.aspect.active_columns) anchors.set(endpointKey(focusId, col), `${focusId}.${col}`);
    }

    for (let entryIndex = 0; entryIndex < columnFlow.length; entryIndex++) {
      const entry = columnFlow[entryIndex];
      const outNorm = this.columnKey(entry.out_col);
      if (focusNode.type === 'function' && validFocusCols.size === 0 && !entry.returns_to) {
        invalidRoutes.push({ kind: 'bad_return_target', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, reason: 'This function declares no real output columns. Only a supplied scalar caller destination can receive its authored contribution.' });
        continue;
      }
      if (returnTargets.length || entry.returns_to) {
        const target = entry.returns_to;
        const declared = target && callerTargets.some(expected => expected.node === target.node && this.columnKey(expected.col) === this.columnKey(target.col));
        const bound = target ? resolveScalarReturnTarget(focusId, target, nodeMap, store, model.identifierCaseSensitive)
          ?? (declared && validFocusCols.size === 0 ? resolveFunctionCallerTarget(focusId, target, nodeMap, model, store) : null) : null;
        if (!bound || entry.writes_to !== undefined || this.columnKey(entry.out_col) !== this.columnKey(bound.col)
          || !returnTargets.some(expected => expected.node === bound.node && this.columnKey(expected.col) === this.columnKey(bound.col))) {
          invalidRoutes.push({ kind: 'bad_return_target', id: focusId, path: `column_flow.${callIndex(entryIndex)}.returns_to`, reason: 'returns_to must identify one supplied qualified scalar caller output, match out_col, and exclude writes_to.' });
          continue;
        }
      }

      if (traceDirection === 'upstream' && incomingDownstreamRefs.length === 0 && !activeNorm.includes(outNorm)) {
        const existsOnNode = validFocusCols.size > 0 && validFocusCols.has(outNorm);
        invalidRoutes.push(existsOnNode
          ? { kind: 'untracked_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, reason: `out_col "${entry.out_col}" exists on ${focusId} but is not an actively tracked column`, available_columns: [...this.aspect.active_columns] }
          : { kind: 'bad_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, reason: `out_col "${entry.out_col}" is not an active tracked column`, available_columns: [...this.aspect.active_columns], ...(validFocusCols.size > 0 && focusNode.type !== 'procedure' ? { actual_columns: (getNodeColumns(focusNode.id, nodeMap, store ?? undefined) ?? []).map(column => column.name) } : {}) });
        continue;
      }

      if (!entry.returns_to && validFocusCols.size === 0 && !allowsMissingColumnMetadata(focusNode)) {
        invalidRoutes.push({ kind: 'bad_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, reason: `Column metadata is unavailable for ${focusNode.type} "${focusId}"; output "${entry.out_col}" cannot be verified.` });
        continue;
      }
      if (!entry.returns_to && validFocusCols.size > 0 && !validFocusCols.has(outNorm)) {
          invalidRoutes.push({ kind: 'bad_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, reason: `out_col "${entry.out_col}" does not exist on ${focusId}`, available_columns: Array.from(validFocusCols).sort(), ...(focusNode.type !== 'procedure' ? { actual_columns: (getNodeColumns(focusNode.id, nodeMap, store ?? undefined) ?? []).map(column => column.name) } : {}) });
        continue;
      }

      const stagedBeforeEntry = stagedEdges.length;
      const resolvedTarget = resolveColumnFlowTarget(entry, focusId, nodeMap, model.identifierCaseSensitive);
      const toNodeId = resolvedTarget?.attributionTo ?? null;
      const toNodeObj = toNodeId ? nodeMap.get(toNodeId) : null;
      if (entry.writes_to && !toNodeObj) {
        invalidRoutes.push({ kind: 'absent_contributor', id: entry.writes_to.node, path: `column_flow.${callIndex(entryIndex)}.writes_to.node`, reason: `writes_to target "${entry.writes_to.node}" is absent from the loaded model.` });
        continue;
      }
      const verbs = new Set<string>();
      if (entry.writes_to && toNodeObj && toNodeId && identifierKey(toNodeId) !== identifierKey(focusId)) {
        const focusLower = identifierKey(focusId);
        const toLower = identifierKey(toNodeId);
        for (const e of model.edges) {
          if (identifierKey(e.source) === focusLower && identifierKey(e.target) === toLower) {
            verbs.add(edgeApiType(e, focusNode.type));
          }
        }
        if (verbs.size === 0) {
          invalidRoutes.push({ kind: 'bad_writes_to_target', id: toNodeObj.id, path: `column_flow.${callIndex(entryIndex)}.writes_to.node`, reason: `writes_to names "${toNodeObj.id}" but ${focusId} has no recorded dependency into it — a write destination is a node this hop writes.` });
          continue;
        }
        if ([...verbs].every((v) => v === 'read')) {
          invalidRoutes.push({ kind: 'bad_writes_to_target', id: toNodeObj.id, path: `column_flow.${callIndex(entryIndex)}.writes_to.node`, reason: `writes_to names "${toNodeObj.id}" but that node only reads ${focusId} — a downstream reader is never the write destination.` });
          continue;
        }
      }
      if (entry.writes_to === null && focusNode.type === 'procedure'
        && model.edges.some(e => identifierKey(e.source) === identifierKey(focusId) && edgeApiType(e, focusNode.type) === 'write')) {
        log?.('debug', `[CT] writes_to null on writer focus="${focusId}" out_col="${entry.out_col}" — no writer edge staged`);
      }
      const toCol = resolvedTarget?.attributionCol ?? entry.out_col;
      if (toNodeObj && !entry.returns_to) {
        const toCols = new Set<string>((getNodeColumns(toNodeObj.id, nodeMap, store ?? undefined) || []).map((c) => this.columnKey(c.name)));
        if (toCols.size === 0 && !allowsMissingColumnMetadata(toNodeObj)) {
          invalidRoutes.push({ kind: 'bad_out_col', id: toNodeObj.id, path: `column_flow.${callIndex(entryIndex)}.writes_to.col`, reason: `Column metadata is unavailable for ${toNodeObj.type} "${toNodeObj.id}"; destination "${toCol}" cannot be verified.` });
          continue;
        }
        if (toCols.size > 0 && !toCols.has(this.columnKey(toCol))) {
          invalidRoutes.push({ kind: 'bad_out_col', id: toNodeObj.id, path: `column_flow.${callIndex(entryIndex)}.writes_to.col`, reason: `to_col "${toCol}" does not exist on ${toNodeObj.id}`, available_columns: Array.from(toCols).sort(), ...(toNodeObj.type !== 'procedure' ? { actual_columns: (getNodeColumns(toNodeObj.id, nodeMap, store ?? undefined) ?? []).map(column => column.name) } : {}) });
          continue;
        }
      }
      const toNodeForEdge = toNodeId ?? focusId;

      let directStaged = false;
      let indirectSeen = false;
      for (let refIndex = 0; refIndex < entry.upstream_columns.length; refIndex++) {
        const cont = entry.upstream_columns[refIndex];
        if (cont.col.trim().length === 0) {
          invalidRoutes.push({ kind: 'bad_contributor_col', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.col`, reason: 'An upstream column reference must name a non-empty column; procedure metadata fallback does not supply a column identity.' });
          continue;
        }
        const neighborId = resolveModelNodeId(cont.node, nodeMap, model.identifierCaseSensitive);
        const neighbor = neighborId ? nodeMap.get(neighborId) : null;
        if (!neighbor) {
          invalidRoutes.push({ kind: 'absent_contributor', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.node`, reason: `Upstream node "${cont.node}" is absent from the loaded model.` });
          continue;
        }

        if (callerTargets.length && !model.edges.some(edge => edge.source === neighbor.id
          && (edge.target === focusId || (entry.returns_to
            ? edge.target === toNodeForEdge
            : callerTargets.some(target => edge.target === target.node)))
          && edgeApiType(edge, neighbor.type) === 'read')) {
          invalidRoutes.push({ kind: 'absent_contributor', id: neighbor.id, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.node`, reason: 'A caller-context investigation accepts real read contributors of the function or its declared callers, not unrelated loaded objects.' });
          continue;
        }

        if (removedSet?.has(neighbor.id)) {
          invalidRoutes.push({ kind: 'pruned_contributor', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.node`, reason: `Upstream node "${cont.node}" was already pruned earlier this run and cannot supply column "${cont.col}" — a removed node stays removed.` });
          continue;
        }

        const fromNode = resolveModelNodeId(cont.node, nodeMap, model.identifierCaseSensitive) ?? identifierKey(cont.node);
        if (fromNode === toNodeForEdge && this.columnKey(cont.col) === this.columnKey(toCol)) {
          invalidRoutes.push({
            kind: 'self_loop_column',
            id: fromNode,
            path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}`,
            reason: `upstream_columns entry "${fromNode}.${cont.col}" is identical to its own writes_to target "${toNodeForEdge}.${toCol}" - a column cannot be its own upstream source.`,
          });
          continue;
        }

        if (/^(N?'[^']*')$/.test(cont.col.trim()) || /^[+-]?(\d+\.?\d*|\.\d+)$/.test(cont.col.trim())) {
          invalidRoutes.push({ kind: 'bad_contributor_col', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.col`, reason: `upstream column "${cont.col}" is a literal, not a column reference — explain literals in the section fields, remove that upstream column, or use upstream_columns: [] when the active column terminates here` });
          continue;
        }

        const validNeighborCols = new Set<string>((getNodeColumns(neighbor.id, nodeMap, store ?? undefined) || []).map(c => this.columnKey(c.name)));
        if (validNeighborCols.size > 0 && !validNeighborCols.has(this.columnKey(cont.col))) {
          invalidRoutes.push({ kind: 'bad_contributor_col', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.col`, reason: `upstream column "${cont.col}" does not exist on "${cont.node}"`, available_columns: Array.from(validNeighborCols).sort(), ...(neighbor.type !== 'procedure' ? { actual_columns: (getNodeColumns(neighbor.id, nodeMap, store ?? undefined) ?? []).map(column => column.name) } : {}) });
          continue;
        }
        if (validNeighborCols.size === 0 && !allowsMissingColumnMetadata(neighbor)) {
          invalidRoutes.push({ kind: 'bad_contributor_col', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.col`, reason: neighbor.type === 'function'
            ? 'This function declares no real columns; formal parameters and return_value are not upstream model columns. Its supplied scalar-return task records contributors at the real caller output.'
            : `Column metadata is unavailable for ${neighbor.type} "${neighbor.id}"; upstream column "${cont.col}" cannot be verified.` });
          continue;
        }
        if (validNeighborCols.size === 0 && neighbor.type === 'procedure') {
          const spInbound = model.neighborIndex[identifierKey(neighbor.id)]?.in ?? [];
          const inboundCols = new Set<string>();
          for (const inId of spInbound) {
            (getNodeColumns(inId, nodeMap, store ?? undefined) || []).forEach(c => inboundCols.add(this.columnKey(c.name)));
          }
          if (inboundCols.size > 0 && !inboundCols.has(this.columnKey(cont.col))) {
            invalidRoutes.push({ kind: 'bad_contributor_col', id: cont.node, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.col`, reason: `upstream column "${cont.col}" is not in any inbound source of procedure "${cont.node}"`, available_columns: Array.from(inboundCols).sort() });
            continue;
          }
        }
        if (validNeighborCols.size === 0) {
          log?.('debug', `[CT] unverifiable contributor column "${cont.col}" on "${cont.node}" — ${neighbor.type} metadata fallback`);
        }

        // Adjacency is judged last so a nonexistent column or a literal keeps its own refusal
        // wherever the object sits.
        if (contributorIds && neighbor.id !== focusId && !contributorIds.has(neighbor.id)) {
          invalidRoutes.push({ kind: 'absent_contributor', id: neighbor.id, path: `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}.node`, reason: `Upstream node "${cont.node}" has no dependency edge to ${focusId}; a column contributor is a neighbor of the focus or a read supplier of its declared scalar caller.` });
          continue;
        }

        // A column that only joins, filters, groups or orders rows is a stored indirect fact of
        // this output: one per hop, endpoint pair and class set; it never carries or continues the
        // trace.
        const edgeIndirect = isIndirectOnly(cont.transforms);
        indirectSeen ||= edgeIndirect;
        if (edgeIndirect && [...this.aspect.edges, ...stagedEdges].some(edge => edge.hop_node === focusId
          && edge.from_node === fromNode && this.columnKey(edge.from_col) === this.columnKey(cont.col)
          && edge.to_node === toNodeForEdge && this.columnKey(edge.to_col) === this.columnKey(toCol)
          && [...edge.transforms ?? []].sort().join() === [...cont.transforms ?? []].sort().join())) continue;
        if (!edgeIndirect) directStaged = true;

        stagedEdges.push({
          hop: 0, // Assigned by caller
          hop_node: focusId,
          to_node: toNodeForEdge,
          to_col: toCol,
          from_node: fromNode,
          from_col: cont.col,
          ...(cont.transforms ? { transforms: [...cont.transforms] } : {}),
          ...(cont.note ? { note: cont.note } : {}),
        });
      }

      // A delete-only write supplies no value: its target gets no writer edge.
      const deleteOnlyTarget = verbs.size > 0 && [...verbs].every(verb => verb === 'delete');
      const writerEdge = resolvedTarget?.writerEdge ?? null;
      const writerTargetObj = writerEdge ? nodeMap.get(writerEdge.toNode) : null;
      if (writerEdge && writerTargetObj && !SCRIPT_TYPES.has(writerTargetObj.type) && !deleteOnlyTarget
        && (entry.upstream_columns.length === 0 || (directStaged ? anchors.has(endpointKey(focusId, entry.out_col)) : indirectSeen))) {
        stagedEdges.push({
          hop: 0, // Assigned by caller
          hop_node: focusId,
          from_node: focusId,
          from_col: entry.out_col,
          to_node: writerEdge.toNode,
          to_col: writerEdge.toCol,
        });
      }
      entryEdges.set(entryIndex, stagedEdges.slice(stagedBeforeEntry));
      if (deleteOnlyTarget) deleteOnlyEntries.add(entryIndex);
    }

    // A link is admitted only when its destination is in the closure of the tracked roots over the
    // committed and staged links; one fixpoint, so the order of the entries never decides.
    const mixed = incomingDownstreamRefs.length > 0;
    const closureEdges = [...this.aspect.edges, ...stagedEdges];
    const attached = columnAttachment(roots, closureEdges, mixed ? 'upstream' : traceDirection, endpointKey);
    const downstreamAttached = mixed ? columnAttachment(roots, closureEdges, 'downstream', endpointKey) : undefined;
    // Only a direct link must attach; an indirect fact rides on its entry.
    const detachedIn = (edges: ColumnEdge[], closure: ColumnAttachment): ColumnEdge[] =>
      edges.filter(edge => !isIndirectOnly(edge.transforms) && !closure.attaches(edge));
    const rejectDetached = (entryIndex: number, detached: ColumnEdge[]): void => {
      const entry = columnFlow[entryIndex];
      const tracked = [...anchors.values()].join(', ');
      invalidRoutes.push({
        kind: 'untracked_out_col',
        id: focusId,
        path: `column_flow.${callIndex(entryIndex)}.upstream_columns`,
        reason: detached.length > 0
          ? `column_flow.${callIndex(entryIndex)} into "${entry.out_col}" links ${[...new Set(detached.map(edge => `${edge.from_node}.${edge.from_col} -> ${edge.to_node}.${edge.to_col}`))].join(', ')}, which attach to no tracked endpoint [${tracked}].`
          : `column_flow.${callIndex(entryIndex)} into "${entry.out_col}" is disconnected from the tracked endpoints [${tracked}].`,
        available_columns: [...this.aspect.active_columns],
      });
    };

    const entrySides: Array<{ index: number; upstream: boolean; downstream: boolean }> = [];
    const rejectedEdges = new Set<ColumnEdge>();
    for (const [entryIndex, edges] of entryEdges) {
      const entry = columnFlow[entryIndex];
      const upDetached = detachedIn(edges, attached);
      const downDetached = downstreamAttached ? detachedIn(edges, downstreamAttached) : undefined;
      // A DELETE never produces direct lineage: a direct pair into its target attaches to nothing.
      const directIntoDelete = deleteOnlyEntries.has(entryIndex) ? edges.filter(edge => !isIndirectOnly(edge.transforms)) : [];
      if (directIntoDelete.length > 0) {
        rejectDetached(entryIndex, directIntoDelete);
        for (const edge of edges) rejectedEdges.add(edge);
        continue;
      }
      if (entry.upstream_columns.length === 0) {
        const target = resolveColumnFlowTarget(entry, focusId, nodeMap, model.identifierCaseSensitive);
        const upstream = activeNorm.includes(this.columnKey(entry.out_col)) && (anchors.has(endpointKey(focusId, entry.out_col))
          || target !== null && anchors.has(endpointKey(target.attributionTo, target.attributionCol)));
        const downstream = incomingDownstreamRefs.some(ref => this.columnKey(ref.col) === this.columnKey(entry.out_col));
        if (!mixed || upstream || downstream) {
          if (!mixed ? upDetached.length === 0
            : upstream && upDetached.length === 0 || downstream && downDetached?.length === 0) {
            entrySides.push({ index: entryIndex, upstream, downstream });
            continue;
          }
          rejectDetached(entryIndex, downDetached && downDetached.length < upDetached.length ? downDetached : upDetached);
          for (const edge of edges) rejectedEdges.add(edge);
          continue;
        }
      }
      const directEdges = edges.filter(edge => !isIndirectOnly(edge.transforms));
      if (directEdges.length === 0 && entry.upstream_columns.length > 0) continue;
      const attachedUpstream = directEdges.length === 0 ? anchors.has(endpointKey(focusId, entry.out_col)) : upDetached.length === 0;
      const attachedDownstream = directEdges.length > 0 && downDetached?.length === 0;
      const upstream = attachedUpstream && activeNorm.includes(this.columnKey(entry.out_col));
      if (mixed ? upstream || attachedDownstream : attachedUpstream) {
        entrySides.push({ index: entryIndex, upstream, downstream: attachedDownstream });
        continue;
      }
      rejectDetached(entryIndex, downDetached && downDetached.length < upDetached.length ? downDetached : upDetached);
      for (const edge of edges) rejectedEdges.add(edge);
    }
    return { invalidRoutes, stagedEdges: stagedEdges.filter(edge => !rejectedEdges.has(edge)),
      ...(mixed ? { entrySides } : {}) };
  }
}

/** One directed endpoint pair of a column edge, keyed by {@link columnEndpointKeyFactory}. */
interface ColumnEndpointLink {
  /** Canonical source endpoint of the recorded data flow. */
  readonly from: string;
  /** Canonical destination endpoint of the recorded data flow. */
  readonly to: string;
}

/**
 * Builds the canonical identity key of one (node, column) endpoint for column-chain reachability.
 * The node id is resolved against the loaded model (lower-cased when unresolvable) and the column
 * name normalized. One formula shared by the validator and the downstream carry selection, so an
 * identity the validator accepts is the one the next hop receives.
 */
export function columnEndpointKeyFactory(nodeMap: Map<string, LineageNode>, identifierCaseSensitive = false): (node: string, col: string) => string {
  return (node, col) => JSON.stringify([resolveModelNodeId(node, nodeMap, identifierCaseSensitive) ?? schemaKey(node, identifierCaseSensitive), normalizeColName(col, identifierCaseSensitive)]);
}

/**
 * Finds endpoints connected to upstream trace seeds, or downstream of received source endpoints.
 * Upstream closure follows inbound links; admission also accepts a submitted link from a reached
 * source endpoint. Downstream follows data-flow direction: another input to a tracked output cannot
 * promote that input's unrelated outputs. Seeds stay reachable with no recorded links.
 * @internal
 */
export function reachableColumnEndpoints(
  seeds: ReadonlySet<string>,
  links: ReadonlyArray<ColumnEndpointLink>,
  direction: 'upstream' | 'downstream' = 'upstream',
): Set<string> {
  const graph = new DirectedGraph();
  for (const link of links) {
    graph.mergeNode(link.from);
    graph.mergeNode(link.to);
    graph.mergeEdge(link.from, link.to);
  }
  const reachable = new Set(seeds);
  const visited = new Set<string>();
  for (const seed of seeds) {
    if (!graph.hasNode(seed) || visited.has(seed)) continue;
    bfsFromNode(graph, seed, endpoint => { visited.add(endpoint); }, {
      mode: direction === 'downstream' ? 'outbound' : 'inbound',
    });
  }
  for (const endpoint of visited) reachable.add(endpoint);
  return reachable;
}

/** The fields of a column edge that {@link columnClosure} reads. */
export type ColumnClosureEdge = Pick<ColumnEdge, 'hop_node' | 'from_node' | 'from_col' | 'to_node' | 'to_col' | 'transforms'>;

/** Which column endpoints and edges are attached to the trace; see {@link columnAttachment}. */
export interface ColumnAttachment {
  /** Keys of the attached endpoints. */
  readonly endpoints: Set<string>;
  /**
   * Keys of the endpoints the tracked value flows through: the requested outputs and, when the
   * direction includes downstream, everything they feed. A link out of one is attached; an input of
   * what they feed (a second contributor) is in {@link endpoints} but not here, so it is never
   * carried on.
   */
  readonly flowing: Set<string>;
  /** Whether a committed or staged edge is attached. */
  attaches(edge: ColumnClosureEdge): boolean;
  /**
   * Whether an edge is direct lineage: a value class whose source is on the unbroken chain from
   * the roots (their upstream closure and {@link flowing}) or the hop's writer edge out of itself.
   * A second contributor to a reached output is attached but not direct.
   */
  direct(edge: ColumnClosureEdge): boolean;
}

/**
 * The one definition of what is attached to the trace; a column island is an endpoint or edge
 * outside it. Admission, carry and delivery all read it. Library BFS only
 * ({@link reachableColumnEndpoints}).
 *
 * Upstream: the requested outputs and everything that feeds them. Downstream: the outputs,
 * everything they feed, and every input of what they feed (a second contributor to a reached output
 * is attached, its other outputs are not). Both: the union. An edge is attached when its `to`
 * endpoint is. An indirect edge (every class INDIRECT) is no link: it extends nothing and is
 * attached when either endpoint is. Direct lineage is the chain alone
 * ({@link ColumnAttachment.direct}).
 *
 * The origin's explicit write of a requested output (an edge from the root out of the origin hop to
 * another node) attaches that destination when the direction rule does not already hold it, with
 * what the origin hop recorded into it and whatever feeds those inputs. It is not an anchor for
 * another hop: an edge into it authored elsewhere is not attached.
 *
 * @param endpointKey - Key factory of {@link columnEndpointKeyFactory}.
 */
export function columnAttachment(
  roots: readonly { node: string; col: string }[],
  edges: ReadonlyArray<ColumnClosureEdge>,
  direction: 'upstream' | 'downstream' | 'both',
  endpointKey: (node: string, col: string) => string,
): ColumnAttachment {
  const rootKeys = new Set(roots.map(root => endpointKey(root.node, root.col)));
  const direct = edges.filter(edge => !isIndirectOnly(edge.transforms));
  const links = direct.map(edge => ({ from: endpointKey(edge.from_node, edge.from_col), to: endpointKey(edge.to_node, edge.to_col) }));
  const chain = new Set(rootKeys);
  if (direction !== 'downstream') for (const key of reachableColumnEndpoints(rootKeys, links, 'upstream')) chain.add(key);
  const flowing = new Set(rootKeys);
  const endpoints = new Set(chain);
  if (direction !== 'upstream') {
    const fed = reachableColumnEndpoints(rootKeys, links, 'downstream');
    for (const key of fed) { flowing.add(key); chain.add(key); }
    for (const key of reachableColumnEndpoints(fed, links, 'upstream')) endpoints.add(key);
  }
  const ownWrites = new Map<string, string>();
  direct.forEach((edge, index) => {
    if (edge.from_node === edge.hop_node && edge.to_node !== edge.from_node && rootKeys.has(links[index].from)
      && !endpoints.has(links[index].to)) ownWrites.set(links[index].to, edge.hop_node);
  });
  if (ownWrites.size > 0) {
    const ownInputs = new Set<string>();
    direct.forEach((edge, index) => { if (ownWrites.get(links[index].to) === edge.hop_node) ownInputs.add(links[index].from); });
    for (const key of [...ownWrites.keys(), ...reachableColumnEndpoints(ownInputs, links.filter(link => !ownWrites.has(link.to)), 'upstream')]) {
      endpoints.add(key);
      chain.add(key);
    }
  }
  return {
    endpoints,
    flowing,
    attaches: edge => {
      const to = endpointKey(edge.to_node, edge.to_col);
      if (isIndirectOnly(edge.transforms)) return endpoints.has(to) || endpoints.has(endpointKey(edge.from_node, edge.from_col));
      return endpoints.has(to) && (!ownWrites.has(to) || ownWrites.get(to) === edge.hop_node);
    },
    direct: edge => !isIndirectOnly(edge.transforms)
      && ((edge.from_node === edge.hop_node && edge.to_node !== edge.hop_node) || chain.has(endpointKey(edge.from_node, edge.from_col))),
  };
}

/** The attached endpoint keys of {@link columnAttachment}; the carry reads this set. */
export function columnClosure(
  roots: readonly { node: string; col: string }[],
  edges: ReadonlyArray<ColumnClosureEdge>,
  direction: 'upstream' | 'downstream' | 'both',
  endpointKey: (node: string, col: string) => string,
): Set<string> {
  return columnAttachment(roots, edges, direction, endpointKey).endpoints;
}

/** Where one `column_flow` entry's recorded columns land, and the writer edge it stages. */
export interface ColumnFlowTargetResolution {
  /** Node the attribution edges land on: `writes_to.node` when named, else the focus. */
  attributionTo: string;
  /** Column the attribution edges land on: `writes_to.col` when named, else `out_col`. */
  attributionCol: string;
  /** The explicitly named focus→carrier writer edge; absent when no destination is declared. */
  writerEdge: { toNode: string; toCol: string } | null;
}

/**
 * Resolves where one `column_flow` entry's recorded columns land. Attribution edges (one per
 * upstream real column) land on `writes_to.node` when named, else on the focus.
 * {@link ColumnFlowTargetResolution.writerEdge} is the writer→carrier relation, staged only for a
 * source-free entry, an anchored focus output or an entry whose sources are all indirect (never
 * beside a direct pair); explicit `null` declares no table write, and omission defaults
 * attribution to the focus without inferring a write target from topology or column names.
 *
 * @returns The attribution target and the writer edge available to stage, or `null` when
 *   `writes_to` names a node absent from the loaded model.
 */
export function resolveColumnFlowTarget(
  entry: ColumnFlowEntry,
  focusId: string,
  nodeMap: Map<string, LineageNode>,
  identifierCaseSensitive = false,
): ColumnFlowTargetResolution | null {
  if (entry.returns_to) {
    const toNode = resolveModelNodeId(entry.returns_to.node, nodeMap, identifierCaseSensitive);
    if (!toNode) return null;
    return { attributionTo: toNode, attributionCol: entry.returns_to.col, writerEdge: null };
  }
  if (entry.writes_to?.node) {
    const toNode = resolveModelNodeId(entry.writes_to.node, nodeMap, identifierCaseSensitive);
    if (!toNode) return null;
    return {
      attributionTo: toNode,
      attributionCol: entry.writes_to.col,
      writerEdge: { toNode, toCol: entry.writes_to.col },
    };
  }
  return { attributionTo: focusId, attributionCol: entry.out_col, writerEdge: null };
}

/** Missing catalogs do not prove columns on ordinary tables, views or functions. */
function allowsMissingColumnMetadata(node: LineageNode): boolean {
  return node.type === 'procedure' || node.type === 'external';
}
