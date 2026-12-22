import { resolveScalarReturnTarget, resolveFunctionCallerTarget } from './scalarReturnBinding';
import { ColumnAspect, ColumnFlowEntry, ColumnEdge, HopFinding, InvalidRoute } from './smTypes';
import { routeFault } from './smRouteValidation';
import { SCRIPT_TYPES, type DatabaseModel, type LineageNode } from '../../engine/types';
import { isIndirectOnly } from '../../engine/shared/bridgeContract';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { edgeApiType } from '../support/aiPresenter';
import { getNodeColumns } from '../support/graphUtils';
import { ColumnStore } from '../../engine/columnStore';
import { computeUnaccounted } from './smCompleteness';
import { normalizeColName, schemaKey } from '../../utils/sql';
import type { Logger } from '../../utils/log';
import { DirectedGraph } from 'graphology';
import { bfsFromNode } from 'graphology-traversal';

/** A column endpoint: the node and the column it names. */
type ColumnRef = { node: string; col: string };

/** What {@link ColumnTracer.validateColumnFlow} checks one `column_flow` against. */
export interface ColumnFlowContext {
  readonly focusId: string;
  readonly finding: Pick<HopFinding, 'column_flow'>;
  readonly nodeMap: Map<string, LineageNode>;
  readonly model: DatabaseModel;
  readonly store: ColumnStore | null;
  readonly log?: Logger;
  /**
   * Node ids already pruned this run (PRUNE-BEFORE-DEMAND); naming one as an `upstream_columns`
   * supplier is rejected at declare time, rather than staging a demand `enqueueHop` can never
   * dispatch.
   */
  readonly removedSet?: ReadonlySet<string>;
  /** The side the task traces: upstream (producers) or downstream (consumers). */
  readonly traceDirection: 'upstream' | 'downstream';
  /**
   * Transient qualified endpoints from the task context. Omitted, committed endpoints anchor
   * validation, or the initial focus columns when none are committed. Attachment is decided by the
   * {@link columnAttachment} of `roots` alone.
   */
  readonly incomingRefs?: readonly ColumnRef[];
  readonly returnTargets?: readonly ColumnRef[];
  readonly callerTargets?: readonly ColumnRef[];
  /**
   * Explicit downstream obligations at a mixed-side hop, kept separate from `incomingRefs` to
   * preserve their recorded continuation legs.
   */
  readonly incomingDownstreamRefs?: readonly ColumnRef[];
  /**
   * The requested output columns; with the committed and staged edges they define
   * {@link columnAttachment} in the hop's direction (both sides at a mixed-side hop).
   */
  readonly roots?: readonly ColumnRef[];
  /**
   * Canonical ids a contributor may name besides the focus: its object neighbors and the read
   * suppliers of its declared scalar callers. A column the object does not declare or a literal is
   * refused wherever the object sits; any other contributor is dropped with an
   * `absent_contributor` notice. Omitted: adjacency is not checked.
   */
  readonly contributorIds?: ReadonlySet<string>;
  /**
   * The call's own index of each `finding.column_flow` entry when the list is filtered; paths and
   * reasons name that index.
   */
  readonly callIndexes?: readonly number[];
  /** Whether the traced columns ended at a user-skipped node before this hop. */
  readonly pastSkipped?: boolean;
}

/** Traces column-level lineage (Column Flow) between database objects. */
export class ColumnTracer {
  private aspect: ColumnAspect;

  /**
   * @param initialAspect - Existing aspect when resuming a committed hop.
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
   * The aspect as delivered: {@link state} minus the edges whose endpoint the render withheld.
   * State keeps every committed edge, so the state dump and completeness see the full chain. An
   * edge outside the {@link columnAttachment} of `roots` is withheld too and named in one `log`
   * line. A value edge on an indirect path ({@link ColumnAttachment.indirect}) is
   * delivered with `indirect: true`; every other edge keeps the role the AI gave it.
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
    log?: Logger,
    rendered?: ReadonlySet<string>,
  ): ColumnAspect {
    const present = this.aspect.edges.filter(
      e => !droppedEndpointIds.has(e.from_node) && !droppedEndpointIds.has(e.to_node));
    const kept = rendered ? present.filter(e => rendered.has(e.to_node) && rendered.has(e.hop_node)) : present;
    if (kept.length < present.length) {
      const absent = present.filter(e => !kept.includes(e)).map(e => `${e.from_node}.${e.from_col} -> ${e.to_node}.${e.to_col} (hop ${e.hop_node})`);
      log?.debug(`[Disposition] getResult withholds ${absent.length} column edge(s) whose destination or authoring hop is not in the delivered object result — ${absent.join(', ')}`);
    }
    const endpointKey = columnEndpointKeyFactory(new Map(), this.identifierCaseSensitive);
    const closure = columnAttachment(roots, kept, direction, endpointKey);
    const attached = kept.filter(e => closure.attaches(e));
    if (attached.length < kept.length) {
      const detached = kept.filter(e => !attached.includes(e)).map(e => `${e.from_node}.${e.from_col} -> ${e.to_node}.${e.to_col}`);
      log?.debug(`[Disposition] getResult withholds ${detached.length} column edge(s) outside the closure of the tracked roots — ${detached.join(', ')}`);
    }
    const onPath = (e: ColumnEdge) => closure.indirect.has(endpointKey(e.from_node, e.from_col)) || closure.indirect.has(endpointKey(e.to_node, e.to_col));
    const delivered = attached.map(e => isIndirectOnly(e.transforms) || !onPath(e) ? e : { ...e, indirect: true as const });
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

  /** Replaces the active column set after a hop commits new edges. */
  setActiveColumns(columns: string[]): void {
    this.aspect.active_columns = columns;
  }

  /**
   * Tracked columns the AI left unaccounted for in this hop's `column_flow`. UPSTREAM accounts via
   * `active_columns − {out_col}`; DOWNSTREAM against `out_col` plus every `upstream_columns[].col`,
   * since the active column lives on the previous node. A debug diagnostic only, never enforced.
   */
  unaccountedActiveColumns(columnFlow: ColumnFlowEntry[], traceDirection: 'upstream' | 'downstream'): string[] {
    const accounted = traceDirection === 'downstream'
      ? columnFlow.flatMap(e => [e.out_col, ...e.upstream_columns.map(r => r.col)])
      : columnFlow.map(e => e.out_col);
    return computeUnaccounted(this.aspect.active_columns, accounted, this.identifierCaseSensitive);
  }

  /**
   * Resolves which columns are active for a candidate node, bounded to the traced spine: the
   * columns flowing *from* it into the tracked chain (staged by the routing hop). Empty when the
   * candidate is not yet staged.
   *
   * @param traceDirection - `from_node`/`from_col` name the supplier side (next node, upstream);
   *   `to_node`/`to_col` the write target (next node, downstream).
   * @param roots - With `direction`, the chain of {@link spineEndpointsFor}.
   */
  determineActiveColumnsForCandidate(
    candidateNodeId: string,
    traceDirection: 'upstream' | 'downstream',
    roots: readonly { node: string; col: string }[],
    direction: 'upstream' | 'downstream' | 'both',
  ): string[] {
    const spineByNorm = new Map<string, string>();
    for (const ref of this.spineEndpointsFor(candidateNodeId, traceDirection, roots, direction)) {
      const key = this.columnKey(ref.col);
      if (!spineByNorm.has(key)) spineByNorm.set(key, ref.col);
    }
    return [...spineByNorm.values()];
  }

  /**
   * The committed endpoints a candidate owns on the traced spine, as qualified identities.
   * Upstream, the source side of a direct committed edge on the candidate; downstream, the
   * destination side. Each is an exact recorded (node, column)
   * pair, deduplicated by identity, never a column name matched on another object.
   *
   * @param roots - With `direction`, the chain that decides a direct edge
   *   ({@link ColumnAttachment.direct}).
   * @returns Qualified spine endpoints in commit order.
   */
  spineEndpointsFor(
    candidateNodeId: string,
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
      if (!col || node !== candidateNodeId) continue;
      const key = `${node}|${this.columnKey(col)}`;
      if (!endpoints.has(key)) endpoints.set(key, { node, col });
    }
    return [...endpoints.values()];
  }

  /**
   * Chain-continuation questions for the direct column edges staged at the given hop
   * ({@link ColumnAttachment.direct} of `roots`: a second contributor gets none), grouped by the
   * upstream node that must answer each and injected as `<lineage_questions>`.
   *
   * Terminal production (`upstream_columns: []`) stages no edge and no question. Questions are
   * labelled by `edge.from_col` to match the hop's `<column_trace>` label. Writer edges
   * (`from_node === hop_node`) never spawn one: they attribute the focus's own write rather than
   * continue the chain.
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
      const key = `${edge.from_node}|${this.columnKey(edge.from_col)}`;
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
   * Validates output and upstream columns. A source identical to its resolved destination is a pair
   * like any other, with the role the AI gave it.
   *
   * @returns Validation result: any error, invalid routes, staged edges and the accepted entry
   *   sides when separate downstream obligations were supplied.
   */
  validateColumnFlow(context: ColumnFlowContext): { invalidRoutes: InvalidRoute[]; stagedEdges: ColumnEdge[]; entrySides?: Array<{ index: number; upstream: boolean; downstream: boolean }> } {
    const {
      focusId, finding, nodeMap, model, store, log, removedSet, traceDirection, incomingRefs, contributorIds, callIndexes, pastSkipped,
      returnTargets = [], callerTargets = [], incomingDownstreamRefs = [], roots = [],
    } = context;
    const identifierKey = (id: string): string => schemaKey(id, model.identifierCaseSensitive);
    const invalidRoutes: InvalidRoute[] = [];
    const stagedEdges: ColumnEdge[] = [];
    const columnsOf = (node: LineageNode) => (node.type !== 'procedure' ? { columns: (getNodeColumns(node.id, nodeMap, store ?? undefined) ?? []).map(column => column.name) } : {});

    const columnFlow = finding.column_flow ?? [];
    const callIndex = (entryIndex: number): number => callIndexes?.[entryIndex] ?? entryIndex;
    if (returnTargets.length) {
      for (const target of returnTargets) {
        const entries = columnFlow.filter(entry => entry.returns_to && resolveModelNodeId(entry.returns_to.node, nodeMap, model.identifierCaseSensitive) === target.node && this.columnKey(entry.returns_to.col) === this.columnKey(target.col));
        if (entries.length !== 1) invalidRoutes.push(routeFault({ kind: 'bad_return_target', id: focusId, path: 'column_flow', variant: 'target', facts: { target: `${target.node}.${target.col}` } }));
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
    // The writer edge of an all-indirect entry: stored like its pairs, attached or not.
    const indirectWriterEdges = new Set<ColumnEdge>();
    const endpointKey = columnEndpointKeyFactory(nodeMap, model.identifierCaseSensitive);
    const committedRefs = this.aspect.edges.filter(edge => !isIndirectOnly(edge.transforms)).flatMap(edge => [
      { node: edge.from_node, col: edge.from_col },
      { node: edge.to_node, col: edge.to_col },
    ]);
    const anchorRefs = incomingRefs === undefined && committedRefs.length === 0
      ? this.aspect.active_columns.map(col => ({ node: focusId, col }))
      : incomingRefs ?? committedRefs;
    const anchors = new Set(anchorRefs.map(ref => endpointKey(ref.node, ref.col)));
    const qualifiedRefs = [...(incomingRefs ?? []), ...incomingDownstreamRefs];

    for (let entryIndex = 0; entryIndex < columnFlow.length; entryIndex++) {
      const entry = columnFlow[entryIndex];
      const outNorm = this.columnKey(entry.out_col);
      if (returnTargets.length) {
        const target = entry.returns_to;
        const targetNodeId = target ? resolveModelNodeId(target.node, nodeMap, model.identifierCaseSensitive) : null;
        const declared = !!target && !!targetNodeId && callerTargets.some(expected => expected.node === targetNodeId && this.columnKey(expected.col) === this.columnKey(target.col));
        const bound = target ? resolveScalarReturnTarget(focusId, target, nodeMap, store, model.identifierCaseSensitive)
          ?? (declared && validFocusCols.size === 0 ? resolveFunctionCallerTarget(focusId, target, nodeMap, model, store) : null) : null;
        if (!bound || entry.writes_to || this.columnKey(entry.out_col) !== this.columnKey(bound.col)
          || !returnTargets.some(expected => expected.node === bound.node && this.columnKey(expected.col) === this.columnKey(bound.col))) {
          invalidRoutes.push(routeFault({ kind: 'bad_return_target', id: focusId, path: `column_flow.${callIndex(entryIndex)}.returns_to`, variant: 'returns_to' }));
          continue;
        }
      }

      // A column this body writes and another entry reads as its value: the closure below decides.
      const target = entry.writes_to;
      const readAgain = !!target && columnFlow.some(other => other !== entry
        && other.upstream_columns.some(ref => !isIndirectOnly(ref.transforms) && endpointKey(ref.node, ref.col) === endpointKey(target.node, target.col)));
      // A hop that received no traced column has no output to compare with; its links are below.
      if (traceDirection === 'upstream' && incomingDownstreamRefs.length === 0 && activeNorm.length > 0 && !activeNorm.includes(outNorm) && !readAgain) {
        const existsOnNode = validFocusCols.size > 0 && validFocusCols.has(outNorm);
        invalidRoutes.push(routeFault(existsOnNode
          ? { kind: 'untracked_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, variant: 'declared', facts: { focus: focusId }, accepts: [...this.aspect.active_columns] }
          : { kind: 'bad_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, variant: 'inactive', accepts: [...this.aspect.active_columns], ...(validFocusCols.size > 0 ? columnsOf(focusNode) : {}) }));
        continue;
      }

      if (!entry.returns_to && validFocusCols.size > 0 && !validFocusCols.has(outNorm)) {
        invalidRoutes.push(routeFault({ kind: 'bad_out_col', id: focusId, path: `column_flow.${callIndex(entryIndex)}.out_col`, variant: 'focus', facts: { focus: focusId }, ...columnsOf(focusNode) }));
        continue;
      }

      const resolvedTarget = resolveColumnFlowTarget(entry, focusId, nodeMap, model.identifierCaseSensitive);

      // Without an explicit destination a procedure output is a qualified incoming task, or, on the
      // downstream side, a received column the procedure reads.
      const received = (refs: readonly { node: string; col: string }[], node: string, col: string) => refs.some(ref => endpointKey(ref.node, ref.col) === endpointKey(node, col));
      const unboundProcedureOutput = !pastSkipped && focusNode.type === 'procedure' && !entry.writes_to && !entry.returns_to
        && entry.upstream_columns.length > 0
        && !received(qualifiedRefs, focusId, entry.out_col)
        && !entry.upstream_columns.some(ref => this.columnKey(ref.col) === outNorm
          && received(traceDirection === 'upstream' ? incomingDownstreamRefs : qualifiedRefs, ref.node, ref.col));
      if (unboundProcedureOutput) {
        invalidRoutes.push(routeFault({ kind: 'untracked_out_col', id: focusId,
          path: `column_flow.${callIndex(entryIndex)}.out_col`, variant: 'unbound_procedure_output' }));
      }

      const stagedBeforeEntry = stagedEdges.length;
      const toNodeId = resolvedTarget?.attributionTo ?? null;
      const toNodeObj = toNodeId ? nodeMap.get(toNodeId) : null;
      if (entry.writes_to && !toNodeObj) {
        invalidRoutes.push(routeFault({ kind: 'absent_contributor', id: entry.writes_to.node, path: `column_flow.${callIndex(entryIndex)}.writes_to.node`, variant: 'writes_to' }));
        continue;
      }
      const selfProcedureTarget = !!entry.writes_to && focusNode.type === 'procedure' && toNodeObj?.id === focusId;
      if (selfProcedureTarget) {
        invalidRoutes.push(routeFault({ kind: 'bad_writes_to_target', id: focusId,
          path: `column_flow.${callIndex(entryIndex)}.writes_to.node`, variant: 'self' }));
      }
      const invalidProcedureOutput = unboundProcedureOutput || selfProcedureTarget;
      const verbs = new Set<string>();
      if (entry.writes_to && toNodeObj && toNodeId && identifierKey(toNodeId) !== identifierKey(focusId)) {
        const focusLower = identifierKey(focusId);
        const toLower = identifierKey(toNodeId);
        for (const e of model.edges) {
          if (identifierKey(e.source) === focusLower && identifierKey(e.target) === toLower) {
            verbs.add(edgeApiType(e, focusNode.type));
          }
        }
        if (!verbs.has('write') && !verbs.has('delete')) {
          const target = { id: toNodeObj.id,
            path: `column_flow.${callIndex(entryIndex)}.writes_to.node` };
          invalidRoutes.push(verbs.has('exec')
            ? routeFault({ ...target, kind: 'exec_write_target', variant: 'write_target' })
            : routeFault({ ...target, kind: 'bad_writes_to_target',
              variant: verbs.size === 0 ? 'no_dependency' : 'reader', facts: { focus: focusId } }));
          continue;
        }
      }
      if (entry.writes_to === null && focusNode.type === 'procedure'
        && model.edges.some(e => identifierKey(e.source) === identifierKey(focusId) && edgeApiType(e, focusNode.type) === 'write')) {
        log?.debug(`[CT] writes_to null on writer focus="${focusId}" out_col="${entry.out_col}" — no writer edge staged`);
      }
      const toCol = resolvedTarget?.attributionCol ?? entry.out_col;
      if (toNodeObj && !entry.returns_to && !selfProcedureTarget) {
        const toCols = new Set<string>((getNodeColumns(toNodeObj.id, nodeMap, store ?? undefined) || []).map((c) => this.columnKey(c.name)));
        if (toCols.size > 0 && !toCols.has(this.columnKey(toCol))) {
          invalidRoutes.push(routeFault({ kind: 'bad_out_col', id: toNodeObj.id, path: `column_flow.${callIndex(entryIndex)}.writes_to.col`, variant: 'writes_to', ...columnsOf(toNodeObj) }));
          continue;
        }
      }
      const toNodeForEdge = toNodeId ?? focusId;

      let directStaged = false;
      let indirectSeen = false;
      for (const [refIndex, cont] of entry.upstream_columns.entries()) {
        const at = `column_flow.${callIndex(entryIndex)}.upstream_columns.${refIndex}`;
        if (cont.col.trim().length === 0) {
          invalidRoutes.push(routeFault({ kind: 'bad_contributor_col', id: cont.node, path: `${at}.col`, variant: 'blank' }));
          continue;
        }
        const neighborId = resolveModelNodeId(cont.node, nodeMap, model.identifierCaseSensitive);
        const neighbor = neighborId ? nodeMap.get(neighborId) : null;
        if (!neighbor) {
          invalidRoutes.push(routeFault({ kind: 'absent_contributor', id: cont.node, path: `${at}.node`, variant: 'upstream' }));
          continue;
        }

        if (callerTargets.length && !model.edges.some(edge => edge.source === neighbor.id
          && (edge.target === focusId || (entry.returns_to
            ? edge.target === toNodeForEdge
            : callerTargets.some(target => edge.target === target.node)))
          && edgeApiType(edge, neighbor.type) === 'read')) {
          invalidRoutes.push(routeFault({ kind: 'absent_contributor', id: neighbor.id, path: `${at}.node`, variant: 'caller' }));
          continue;
        }

        if (removedSet?.has(neighbor.id)) {
          invalidRoutes.push(routeFault({ kind: 'pruned_contributor', id: cont.node, path: `${at}.node` }));
          continue;
        }

        const fromNode = neighbor.id;
        if (/^(N?'[^']*')$/.test(cont.col.trim()) || /^[+-]?(\d+\.?\d*|\.\d+)$/.test(cont.col.trim())) {
          invalidRoutes.push(routeFault({ kind: 'bad_contributor_col', id: cont.node, path: `${at}.col`, variant: 'literal' }));
          continue;
        }

        const validNeighborCols = new Set<string>((getNodeColumns(neighbor.id, nodeMap, store ?? undefined) || []).map(c => this.columnKey(c.name)));
        if (validNeighborCols.size > 0 && !validNeighborCols.has(this.columnKey(cont.col))) {
          invalidRoutes.push(routeFault({ kind: 'bad_contributor_col', id: cont.node, path: `${at}.col`, variant: 'source', ...columnsOf(neighbor) }));
          continue;
        }
        if (validNeighborCols.size === 0) {
          log?.debug(`[CT] unverifiable contributor column "${cont.col}" on "${cont.node}" — ${neighbor.type} has no stored columns`);
        }

        // Adjacency is judged last so a nonexistent column or a literal keeps its own refusal
        // wherever the object sits.
        if (contributorIds && neighbor.id !== focusId && !contributorIds.has(neighbor.id)) {
          invalidRoutes.push(routeFault({ kind: 'absent_contributor', id: neighbor.id, path: `${at}.node`, variant: 'neighbor', facts: { focus: focusId } }));
          continue;
        }
        if (invalidProcedureOutput) continue;

        // A column that only joins, filters, groups or orders rows is a stored indirect fact: it
        // supplies no value here, and {@link columnAttachment} carries its chain on.
        const edgeIndirect = isIndirectOnly(cont.transforms);
        indirectSeen ||= edgeIndirect;
        if (!edgeIndirect) directStaged = true;

        stagedEdges.push({
          hop: 0, // Assigned by caller
          hop_node: focusId,
          to_node: toNodeForEdge,
          to_col: toCol,
          from_node: fromNode,
          from_col: cont.col,
          ...(cont.transforms?.length ? { transforms: [...cont.transforms] } : {}),
          ...(cont.note ? { note: cont.note } : {}),
        });
      }

      if (invalidProcedureOutput) continue;

      // A delete-only write supplies no value: its target gets no writer edge.
      const deleteOnlyTarget = verbs.has('delete') && !verbs.has('write');
      const writerEdge = resolvedTarget?.writerEdge ?? null;
      const writerTargetObj = writerEdge ? nodeMap.get(writerEdge.toNode) : null;
      if (writerEdge && writerTargetObj && (entry.returns_to ? entry.upstream_columns.length === 0 : !SCRIPT_TYPES.has(writerTargetObj.type)) && !deleteOnlyTarget
        && (directStaged ? anchors.has(endpointKey(focusId, entry.out_col)) : entry.upstream_columns.length === 0 || indirectSeen)) {
        const edge: ColumnEdge = {
          hop: 0, // Assigned by caller
          hop_node: focusId,
          from_node: focusId,
          from_col: entry.out_col,
          to_node: writerEdge.toNode,
          to_col: writerEdge.toCol,
        };
        stagedEdges.push(edge);
        if (!directStaged && entry.upstream_columns.length > 0) indirectWriterEdges.add(edge);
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
    // The entry field a link attaches through: a tracked column of the focus is the entry's
    // out_col; one of another object is the destination of an upstream link (writes_to) and the
    // source of a downstream one. The caller keeps it only where it clears the fault.
    const attachExample = (entryIndex: number, ref: { node: string; col: string } | undefined): InvalidRoute['example'] => {
      // Attaching to a column the entry reads would make it its own source.
      if (!ref || columnFlow[entryIndex].upstream_columns.some(source => endpointKey(source.node, source.col) === endpointKey(ref.node, ref.col))) return undefined;
      const entry = `column_flow.${callIndex(entryIndex)}`;
      if (identifierKey(ref.node) === identifierKey(focusId)) return { path: `${entry}.out_col`, value: ref.col };
      return traceDirection === 'downstream' ? { path: `${entry}.upstream_columns.0`, value: { node: ref.node, col: ref.col } } : { path: `${entry}.writes_to`, value: { node: ref.node, col: ref.col } };
    };
    const rejectedEdges = new Set<ColumnEdge>();
    const rejectDetached = (entryIndex: number, edges: ColumnEdge[], detached: ColumnEdge[], deleteTarget = false): void => {
      for (const edge of edges) rejectedEdges.add(edge);
      if (pastSkipped) {
        invalidRoutes.push(routeFault({ kind: 'absent_contributor', id: focusId, path: `column_flow.${callIndex(entryIndex)}`, variant: 'past_skipped' }));
        return;
      }
      // Downstream, a detached value belongs to another column: no tracked one can replace it.
      const otherValue = traceDirection === 'downstream' && !mixed && detached.length > 0;
      const example = deleteTarget || otherValue ? undefined : attachExample(entryIndex, anchorRefs[0]);
      // An object with a recorded column cannot prune itself: only the entry can go.
      const recorded = this.aspect.edges.some(edge => edge.from_node === focusId || edge.to_node === focusId);
      invalidRoutes.push(routeFault({
        kind: 'untracked_out_col',
        id: focusId,
        path: `column_flow.${callIndex(entryIndex)}.upstream_columns`,
        ...(deleteTarget ? { variant: 'delete_target' } : traceDirection === 'upstream' && !mixed && activeNorm.length === 0 ? { variant: recorded ? 'other_value' : 'untraced' } : otherValue ? { variant: 'other_value' } : { variant: detached.length > 0 ? 'detached' : 'disconnected', accepts: [...this.aspect.active_columns], ...(example ? { example } : {}) }),
      }));
    };

    const entrySides: Array<{ index: number; upstream: boolean; downstream: boolean }> = [];
    for (const [entryIndex, edges] of entryEdges) {
      const entry = columnFlow[entryIndex];
      const upDetached = detachedIn(edges, attached);
      const downDetached = downstreamAttached ? detachedIn(edges, downstreamAttached) : undefined;
      // A DELETE never produces direct lineage: a direct pair into its target attaches to nothing.
      if (deleteOnlyEntries.has(entryIndex) && edges.some(edge => !isIndirectOnly(edge.transforms))) {
        rejectDetached(entryIndex, edges, [], true);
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
          rejectDetached(entryIndex, edges, downDetached && downDetached.length < upDetached.length ? downDetached : upDetached);
          continue;
        }
      }
      // An all-indirect entry is always accepted. The edges of an accepted entry are stored;
      // delivery withholds the ones that attach to no tracked endpoint.
      const indirectWriter = edges.find(edge => indirectWriterEdges.has(edge));
      if (indirectWriter && !attached.attaches(indirectWriter) && !downstreamAttached?.attaches(indirectWriter)) continue;
      const directEdges = edges.filter(edge => !isIndirectOnly(edge.transforms));
      if (directEdges.length === 0 && entry.upstream_columns.length > 0) continue;
      const attachedUpstream = directEdges.length === 0 ? anchors.has(endpointKey(focusId, entry.out_col)) : upDetached.length === 0;
      const attachedDownstream = directEdges.length > 0 && downDetached?.length === 0;
      const upstream = attachedUpstream && activeNorm.includes(this.columnKey(entry.out_col));
      if (mixed ? upstream || attachedDownstream : attachedUpstream) {
        entrySides.push({ index: entryIndex, upstream, downstream: attachedDownstream });
        continue;
      }
      // A tracked column that only decides the value keeps the entry.
      if (!edges.some(edge => (downstreamAttached ?? attached).attaches(edge))) {
        rejectDetached(entryIndex, edges, downDetached && downDetached.length < upDetached.length ? downDetached : upDetached);
      }
    }
    // Each entry is judged with all its edges; a relationship is then stored once per hop,
    // endpoint pair, class set and note, so the entries of two branches writing the same column
    // (a MERGE UPDATE and INSERT) record it once.
    const admitted: ColumnEdge[] = [];
    for (const edge of stagedEdges) {
      if (!rejectedEdges.has(edge) && ![...this.aspect.edges, ...admitted].some(other => this.sameRelationship(other, edge))) admitted.push(edge);
    }
    return { invalidRoutes, stagedEdges: admitted, ...(mixed ? { entrySides } : {}) };
  }

  /** Whether two edges record one relationship: the same hop, endpoint pair, class set and note. */
  private sameRelationship(a: ColumnEdge, b: ColumnEdge): boolean {
    return a.hop_node === b.hop_node
      && a.from_node === b.from_node && this.columnKey(a.from_col) === this.columnKey(b.from_col)
      && a.to_node === b.to_node && this.columnKey(a.to_col) === this.columnKey(b.to_col)
      && [...a.transforms ?? []].sort().join() === [...b.transforms ?? []].sort().join()
      && (a.note ?? null) === (b.note ?? null);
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

/** The fields of a column edge that {@link columnAttachment} reads. */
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
  /**
   * Keys of the endpoints only an indirect column reaches, in the trace direction up to the first
   * table. The path's edges are attached.
   */
  readonly indirect: Set<string>;
  /** Whether a committed or staged edge is attached. */
  attaches(edge: ColumnClosureEdge): boolean;
  /**
   * Whether the trace continues along an edge: a value class whose source is on the unbroken chain
   * from the roots (their upstream closure and {@link flowing}) or the hop's writer edge out of
   * itself. A second contributor to a reached output keeps its role but is not traced further.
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
 * endpoint is. An indirect edge (every class INDIRECT) is attached when either endpoint is; what it
 * reaches is {@link ColumnAttachment.indirect}. The trace continues along the chain alone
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
  const supplying = new Set(direction === 'downstream' ? [] : chain);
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
      supplying.add(key);
    }
  }
  // An object's own outputs carry an indirect path on; an output written into a table ends it.
  const pairs = edges.map(edge => ({ from: endpointKey(edge.from_node, edge.from_col), to: endpointKey(edge.to_node, edge.to_col), own: edge.hop_node === edge.to_node, indirect: isIndirectOnly(edge.transforms) }));
  const own = pairs.filter(pair => pair.own);
  const decides = reachableColumnEndpoints(new Set(pairs.filter(pair => pair.indirect && supplying.has(pair.to)).map(pair => pair.from)), own, 'upstream');
  const affected = reachableColumnEndpoints(new Set(own.filter(pair => pair.indirect && direction !== 'upstream' && flowing.has(pair.from)).map(pair => pair.to)), own, 'downstream');
  const indirect = new Set([...decides, ...affected].filter(key => !chain.has(key)));
  return {
    endpoints,
    flowing,
    indirect,
    attaches: edge => {
      const to = endpointKey(edge.to_node, edge.to_col);
      const from = endpointKey(edge.from_node, edge.from_col);
      if ((edge.hop_node === edge.to_node && decides.has(to)) || affected.has(from)) return true;
      if (isIndirectOnly(edge.transforms)) return endpoints.has(to) || endpoints.has(from);
      return endpoints.has(to) && (!ownWrites.has(to) || ownWrites.get(to) === edge.hop_node);
    },
    direct: edge => !isIndirectOnly(edge.transforms)
      && ((edge.from_node === edge.hop_node && edge.to_node !== edge.hop_node && endpoints.has(endpointKey(edge.to_node, edge.to_col)))
        || chain.has(endpointKey(edge.from_node, edge.from_col))),
  };
}

/** Where one `column_flow` entry's recorded columns land, and the writer edge it stages. */
export interface ColumnFlowTargetResolution {
  /** Node the attribution edges land on: `writes_to.node` when named, else the focus. */
  attributionTo: string;
  /** Column the attribution edges land on: `writes_to.col` when named, else `out_col`. */
  attributionCol: string;
  /** The explicitly named focus→destination writer edge; absent when none is declared. */
  writerEdge: { toNode: string; toCol: string } | null;
}

/**
 * Resolves where one `column_flow` entry's recorded columns land. Attribution edges (one per
 * upstream real column) land on `writes_to.node` when named, else on the focus.
 * {@link ColumnFlowTargetResolution.writerEdge} is the writer→carrier relation, staged only for a
 * source-free entry (also when the source lies outside the approved scope), an anchored focus
 * output or an entry whose sources are all indirect. A scalar function's return stages it only when
 * source-free (a value the function creates). Explicit `null` declares no table write, and omission
 * defaults attribution to the focus without inferring a write target from topology or column names.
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
    return { attributionTo: toNode, attributionCol: entry.returns_to.col, writerEdge: { toNode, toCol: entry.returns_to.col } };
  }
  if (entry.writes_to?.node) {
    const toNode = resolveModelNodeId(entry.writes_to.node, nodeMap, identifierCaseSensitive);
    if (!toNode) return null;
    return {
      attributionTo: toNode,
      attributionCol: entry.writes_to.col,
      writerEdge: entry.writes_to.assignment === 'omitted' ? null : { toNode, toCol: entry.writes_to.col },
    };
  }
  return { attributionTo: focusId, attributionCol: entry.out_col, writerEdge: null };
}
