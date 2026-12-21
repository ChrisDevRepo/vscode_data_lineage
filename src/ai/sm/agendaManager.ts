import Graph from 'graphology';
import { stronglyConnectedComponents } from 'graphology-components';
import type { ColumnCarry } from './navigationSnapshotSchema';
import { uniqueScalarReturnTargets } from './scalarReturnBinding';
import { schemaKey } from '../../utils/sql';

/**
 * An entry in the navigation agenda: a node scheduled for investigation. It references a typed
 * ledger task instead of encoding question history in a string.
 */
export interface AgendaEntry {
  /** Stable task identities answered by this node's single hop. */
  taskIds: string[];
  nodeId: string;
  /**
   * Visit priority: 0 BFS discovery, 2 AI detour, 3 origin/root or post-delivery follow-up. Only
   * tier 3 affects dispatch ({@link worklistRank}); 0 and 2 persist for the snapshot shape.
   */
  priority: number;
  /** The topological depth relative to the origin node. */
  depth: number;
  /** Specific columns of interest for this node (primarily used in Column Trace mode). */
  activeColumns?: string[];
  /**
   * The router's per-neighbor column decision for this hop, as authored. Distinct from
   * `activeColumns`, the engine's projection rewritten at dispatch. Absent on checkpoints written
   * before this field existed and on BB entries.
   */
  columnCarry?: ColumnCarry;
  /**
   * CT chain-continuation questions from earlier hops' `column_flow` edges. Rendered as
   * `<lineage_questions>` only when this entry is dispatched, not by whichever node dequeues next.
   */
  lineageQuestions?: string[];
}

/**
 * Unions column demands; an arrival with no column cannot erase one. A scalar-return demand on
 * either side selects the carry (only the qualified scalar outputs); the other side's ordinary
 * demand stays on its own task in `taskIds` ({@link ordinaryColumnsBeside}).
 */
function mergeColumnCarry(existing: ColumnCarry | undefined, incoming: ColumnCarry | undefined, identifierCaseSensitive = false): ColumnCarry | undefined {
  if (existing?.kind === 'scalar_return' || incoming?.kind === 'scalar_return') {
    const outputs = [...(existing?.kind === 'scalar_return' ? existing.outputs : []), ...(incoming?.kind === 'scalar_return' ? incoming.outputs : [])];
    return { kind: 'scalar_return', outputs: uniqueScalarReturnTargets(outputs, identifierCaseSensitive) };
  }
  if (existing?.kind === 'carry' || incoming?.kind === 'carry') {
    return { kind: 'carry', columns: mergeUnique(existing?.kind === 'carry' ? existing.columns : undefined, incoming?.kind === 'carry' ? incoming.columns : [], identifierCaseSensitive) };
  }
  return incoming ?? existing;
}

/** Ordinary carried columns a scalar-return merge leaves to their own task, empty otherwise. */
function ordinaryColumnsBeside(existing: ColumnCarry | undefined, incoming: ColumnCarry | undefined): readonly string[] {
  if (existing?.kind === 'scalar_return' && incoming?.kind === 'carry') return incoming.columns;
  if (incoming?.kind === 'scalar_return' && existing?.kind === 'carry') return existing.columns;
  return [];
}

/** Unions `incoming` into `existing` (order-preserving on first occurrence), deduplicated. */
function mergeUnique(existing: readonly string[] | undefined, incoming: readonly string[], identifierCaseSensitive = false): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const value of [...(existing ?? []), ...incoming]) {
    const key = schemaKey(value, identifierCaseSensitive);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(value);
    }
  }
  return merged;
}

/**
 * The engine's view of the note graph, read fresh on every {@link AgendaManager.dequeue}. A note
 * written at `u`'s hop reaches `v` (`u ⇒ v`) along routing, through non-bodied carriers. The engine
 * owns that definition; the scheduler only orders.
 */
export interface WorklistView {
  /** Unfinished note-graph successors of `nodeId`; a finished node is never returned. */
  successors(nodeId: string): Iterable<string>;
  /** Directed distance from the origin used as the second tie-break key. */
  distance(entry: AgendaEntry): number;
}

/** Lexicographic key among ready entries: column class, priority, distance, then node id. */
interface WorklistRank {
  /** Ready CT, then a BB prerequisite of pending CT, then ordinary BB. */
  readonly columnTier: number;
  /** `0` for an origin or follow-up entry (priority 3), `1` for every other entry. */
  readonly tier: number;
  readonly distance: number;
  readonly nodeId: string;
}

/** The dispatch key of one agenda entry under `view`. */
function worklistRank(entry: AgendaEntry, view: WorklistView, prerequisites: ReadonlySet<string>): WorklistRank {
  return { columnTier: hasColumnWork(entry) ? 0 : prerequisites.has(entry.nodeId) ? 1 : 2,
    tier: entry.priority === 3 ? 0 : 1, distance: view.distance(entry), nodeId: entry.nodeId };
}

/** Only this arrival's persisted demand selects CT; global provenance never selects a tier. */
function hasColumnWork(entry: AgendaEntry): boolean {
  return entry.columnCarry?.kind === 'scalar_return'
    || (entry.activeColumns?.length ?? 0) > 0;
}

/** Total order over {@link WorklistRank} — smaller dispatches first. */
function compareWorklistRank(a: WorklistRank, b: WorklistRank): number {
  if (a.columnTier !== b.columnTier) return a.columnTier - b.columnTier;
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.distance !== b.distance) return a.distance - b.distance;
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

/**
 * Readiness of the queued node ids (Kahn over the live note graph, each strongly connected
 * component one unit) plus the queued predecessors pending CT work waits on.
 *
 * Live = the queued nodes plus every unfinished node reachable along `⇒`; `successors` returns
 * unfinished nodes only, so visited, removed and out-of-scope nodes count as finished. A queued
 * node is ready when its SCC (Tarjan, via `graphology-components`) has no incoming edge from
 * another live SCC. The condensation is a DAG, so the ready set is non-empty whenever `queued` is.
 *
 * @param columnNodes - Queued ids with column work; their live predecessors become `prerequisites`.
 * @returns The ready subset of `queued`, in `queued` order, and the queued CT prerequisites.
 */
function analyzeWorklist(queued: readonly string[], successors: (nodeId: string) => Iterable<string>, columnNodes: readonly string[]): {
  ready: string[]; prerequisites: ReadonlySet<string>;
} {
  const live = new Graph({ type: 'directed', allowSelfLoops: false, multi: false });
  const frontier: string[] = [];
  for (const id of queued) {
    if (!live.hasNode(id)) { live.addNode(id); frontier.push(id); }
  }
  for (let i = 0; i < frontier.length; i++) {
    const from = frontier[i];
    for (const to of successors(from)) {
      if (to === from) continue;
      if (!live.hasNode(to)) { live.addNode(to); frontier.push(to); }
      if (!live.hasDirectedEdge(from, to)) live.addDirectedEdge(from, to);
    }
  }
  const componentOf = new Map<string, number>();
  stronglyConnectedComponents(live).forEach((members, index) => {
    for (const id of members) componentOf.set(id, index);
  });
  const blocked = new Set<number>();
  const predecessors = new Map<number, Set<number>>();
  live.forEachDirectedEdge((_edge, _attr, from, to) => {
    const target = componentOf.get(to)!;
    const source = componentOf.get(from)!;
    if (source !== target) {
      blocked.add(target);
      const incoming = predecessors.get(target) ?? new Set<number>();
      incoming.add(source);
      predecessors.set(target, incoming);
    }
  });
  const needed = new Set<number>();
  const frontierComponents = columnNodes.map(id => componentOf.get(id)!);
  for (let i = 0; i < frontierComponents.length; i++) {
    const component = frontierComponents[i];
    if (needed.has(component)) continue;
    needed.add(component);
    frontierComponents.push(...(predecessors.get(component) ?? []));
  }
  return {
    ready: queued.filter(id => !blocked.has(componentOf.get(id)!)),
    prerequisites: new Set(queued.filter(id => needed.has(componentOf.get(id)!))),
  };
}

/**
 * Agenda queue: one executable hop per node; distinct questions are addressable in the task ledger.
 */
export class AgendaManager {
  /**
   * @param identifierCaseSensitive - Source identifier policy for merging qualified destinations.
   * @param onSeparateCarry - Called when a merge keeps ordinary columns on their own task beside a
   *   scalar-return carry, so the split is never silent.
   */
  constructor(
    private readonly identifierCaseSensitive = false,
    private readonly onSeparateCarry?: (nodeId: string, columns: readonly string[]) => void,
  ) {}
  private _entries: AgendaEntry[] = [];
  /** Id-keyed index onto `_entries`, kept in sync at every mutation site for O(1) lookups. */
  private _byId = new Map<string, AgendaEntry>();

  public get entries(): ReadonlyArray<AgendaEntry> {
    return this._entries;
  }

  /** Returns the queued entry for the node, or `undefined` when it is not on the agenda. */
  public get(nodeId: string): AgendaEntry | undefined {
    return this._byId.get(nodeId);
  }

  /** Returns true if the node is currently in the agenda. */
  public has(nodeId: string): boolean {
    return this._byId.has(nodeId);
  }

  /** Number of items in the agenda. */
  public get length(): number {
    return this._entries.length;
  }

  /**
   * Adds or updates an entry; a node consumes at most one hop. A re-push merges task ids and
   * columns and keeps the highest priority and shortest depth. An ordinary carry beside a
   * scalar-return carry stays on its own task and is reported.
   */
  public push(entry: AgendaEntry): void {
    const existing = this._byId.get(entry.nodeId);
    if (existing) {
      for (const taskId of entry.taskIds) {
        if (!existing.taskIds.includes(taskId)) existing.taskIds.push(taskId);
      }
      const beside = ordinaryColumnsBeside(existing.columnCarry, entry.columnCarry);
      if (beside.length > 0) this.onSeparateCarry?.(entry.nodeId, beside);
      const carry = mergeColumnCarry(existing.columnCarry, entry.columnCarry, this.identifierCaseSensitive);
      if (carry) existing.columnCarry = carry;
      if (carry?.kind === 'scalar_return') {
        existing.activeColumns = mergeUnique(carry.outputs.map(o => o.col), [], this.identifierCaseSensitive);
      } else if (entry.activeColumns) {
        existing.activeColumns = mergeUnique(existing.activeColumns, entry.activeColumns, this.identifierCaseSensitive);
      }
      if (entry.lineageQuestions) {
        existing.lineageQuestions = mergeUnique(existing.lineageQuestions, entry.lineageQuestions, this.identifierCaseSensitive);
      }
      existing.priority = Math.max(existing.priority, entry.priority);
      existing.depth = Math.min(existing.depth, entry.depth);
    } else {
      this._entries.push(entry);
      this._byId.set(entry.nodeId, entry);
    }
  }

  /**
   * Removes and returns the next entry in worklist order. The schedule is recomputed from `view` on
   * every call so scope growth, contraction admits and prunes apply immediately. The smallest
   * {@link worklistRank} among ready entries wins; column work changes rank only after structural
   * readiness.
   *
   * @returns The next entry, or `undefined` when the agenda is empty.
   * @throws Error when entries remain but none is ready: an engine defect (see the progress
   *   argument in {@link analyzeWorklist}), not a recoverable state.
   */
  public dequeue(view: WorklistView): AgendaEntry | undefined {
    if (this._entries.length === 0) return undefined;
    const analysis = analyzeWorklist(this._entries.map(entry => entry.nodeId), id => view.successors(id),
      this._entries.filter(hasColumnWork).map(entry => entry.nodeId));
    const ready = new Set(analysis.ready);
    let nextIdx = -1;
    let best: WorklistRank | undefined;
    this._entries.forEach((entry, index) => {
      if (!ready.has(entry.nodeId)) return;
      const rank = worklistRank(entry, view, analysis.prerequisites);
      if (!best || compareWorklistRank(rank, best) < 0) { best = rank; nextIdx = index; }
    });
    if (nextIdx < 0) throw new Error(`agenda has ${this._entries.length} entries and no ready node`);
    const entry = this._entries.splice(nextIdx, 1)[0];
    this._byId.delete(entry.nodeId);
    return entry;
  }

  /** Removes the queued entry for `nodeId` (the cut of a resolved prune); `undefined` if absent. */
  public remove(nodeId: string): AgendaEntry | undefined {
    const entry = this._byId.get(nodeId);
    if (!entry) return undefined;
    this._entries.splice(this._entries.indexOf(entry), 1);
    this._byId.delete(nodeId);
    return entry;
  }

  public clear(): void {
    this._entries = [];
    this._byId.clear();
  }
}
