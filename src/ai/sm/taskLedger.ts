import { normalizeColName, schemaKey } from '../../utils/sql';
import type { InvestigationTask } from './navigationSnapshotSchema';
import type { ScalarReturnTarget } from './smTypes';

/**
 * What a caller supplies to open a ledger task; the ledger assigns the id and the closed state. The
 * `kind` arm decides whether traced columns ride along: a column-lineage task always names at least
 * one, a root or analytical task never does.
 */
export type InvestigationTaskInput = {
  /** Who raised the task — the user's question, the engine, or the model. */
  source: InvestigationTask['source'];
  /** The question this task exists to answer, compared by normalized identity. */
  question: string;
  /** Object the task is pinned to, when it concerns one node rather than the walk. */
  nodeId?: string;
  /** Task this one was split from, so a resolved child rolls up to its parent. */
  parentTaskId?: string;
  traversalSide?: InvestigationTask['traversalSide'];
  /** Mid-walk table that forwarded the task, when it has one. */
  passthroughFromNodeId?: string;
  /** Set when a non-bodied carrier forwarded the task with no question of its own. */
  forwardedWithoutQuestion?: true;
  /** Hop at which the task was raised. */
  createdHop: number;
  /** Hop at which the task was closed, when it is opened already resolved. */
  resolvedHop?: number;
  callerContext?: InvestigationTask['callerContext'];
} & (
  /** Root or analytical task: no traced column rides along. */
  | { kind: 'root' | 'analytical'; activeColumns?: never }
  /** Column-lineage task: the traced columns it must follow, at least one. */
  | { kind: 'column_lineage'; activeColumns: [string, ...string[]]; returnTargets?: ScalarReturnTarget[]; sourceRefs?: ScalarReturnTarget[] }
);

/** Normalizes authored questions for exact identity comparison without substring matching. */
function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function stableId(identity: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < identity.length; i++) {
    hash ^= identity.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `task_${(hash >>> 0).toString(36)}`;
}

/**
 * Engine-owned registry for investigation questions. Task identity is the exact
 * normalized tuple, not a node-only or substring match, so two questions about the same node stay
 * distinct and retries are idempotent.
 */
export class TaskLedger {
  /** Follows the proven source identifier policy; existing callers default to case-insensitive. */
  constructor(private readonly identifierCaseSensitive = false) {}

  private identifierKey(value: string): string {
    return schemaKey(value, this.identifierCaseSensitive);
  }
  private readonly tasks = new Map<string, InvestigationTask>();
  private readonly taskIdsByIdentity = new Map<string, string>();

  /** Returns immutable copies in insertion order. */
  public get investigationTasks(): ReadonlyArray<InvestigationTask> {
    return Array.from(this.tasks.values(), task => task.kind === 'column_lineage'
      ? { ...task, ...(task.callerContext ? { callerContext: { ...task.callerContext } } : {}), activeColumns: [...task.activeColumns] as [string, ...string[]], ...(task.returnTargets ? { returnTargets: task.returnTargets.map(target => ({ ...target })) } : {}), ...(task.sourceRefs ? { sourceRefs: task.sourceRefs.map(ref => ({ ...ref })) } : {}) }
      : { ...task, ...(task.callerContext ? { callerContext: { ...task.callerContext } } : {}) });
  }

  /** Clears all tasks after a validated exploration re-initialization. */
  public clear(): void {
    this.tasks.clear();
    this.taskIdsByIdentity.clear();
  }

  /** Creates or returns the task with the same normalized identity tuple. */
  public ensureTask(input: InvestigationTaskInput): InvestigationTask {
    const rawInput = input as { kind: string; activeColumns?: unknown };
    if (rawInput.activeColumns !== undefined && !Array.isArray(rawInput.activeColumns)) {
      throw new Error('activeColumns must be an array');
    }
    const canonicalColumns = (rawInput.activeColumns as string[] | undefined)?.map(column => column.trim()).filter(Boolean);
    const identityColumns = canonicalColumns?.map(column => normalizeColName(column, this.identifierCaseSensitive));
    if (input.kind === 'column_lineage' && (!canonicalColumns || canonicalColumns.length === 0)) {
      throw new Error('column_lineage tasks require at least one active column');
    }
    if (input.kind !== 'column_lineage' && rawInput.activeColumns !== undefined) {
      throw new Error(`${rawInput.kind} tasks must not carry active columns`);
    }
    const identity = JSON.stringify([
      input.kind,
      input.source,
      normalizeText(input.question),
      input.nodeId === undefined ? '' : this.identifierKey(input.nodeId),
      input.parentTaskId ?? '',
      identityColumns ?? [],
      ...(input.traversalSide ? [{ traversalSide: input.traversalSide }] : []),
      ...(input.passthroughFromNodeId ? [{ passthroughFromNodeId: this.identifierKey(input.passthroughFromNodeId) }] : []),
      ...(input.kind === 'column_lineage' && input.sourceRefs
        ? [{ sourceRefs: input.sourceRefs.map(ref => [this.identifierKey(ref.node), normalizeColName(ref.col, this.identifierCaseSensitive)]).sort() }]
        : []),
      ...(input.kind === 'column_lineage' && input.returnTargets
        ? [input.returnTargets.map(target => [this.identifierKey(target.node), normalizeColName(target.col, this.identifierCaseSensitive)]).sort()]
        : []),
      ...(input.callerContext ? [[input.callerContext.node, input.callerContext.col, input.callerContext.callerTaskId, input.callerContext.ddlHash]] : []),
    ]);
    const existingId = this.taskIdsByIdentity.get(identity);
    if (existingId) return this.tasks.get(existingId)!;

    const id = stableId(identity);
    if (this.tasks.has(id)) throw new Error(`Investigation task id collision: ${id}`);
    const task = {
      ...input,
      ...(input.callerContext ? { callerContext: { ...input.callerContext } } : {}),
      ...(input.kind === 'column_lineage' && input.returnTargets ? { returnTargets: input.returnTargets.map(target => ({ ...target })) } : {}),
      ...(input.kind === 'column_lineage' && input.sourceRefs ? { sourceRefs: input.sourceRefs.map(ref => ({ ...ref })) } : {}),
      id,
      status: 'pending',
      ...(canonicalColumns ? { activeColumns: canonicalColumns as [string, ...string[]] } : {}),
    } as InvestigationTask;
    this.tasks.set(id, task);
    this.taskIdsByIdentity.set(identity, id);
    return task;
  }

  public getTask(taskId: string): InvestigationTask | undefined {
    return this.tasks.get(taskId);
  }

  /** Applies a valid task status transition (`hop` = resolution hop); true if the task exists. */
  public setTaskStatus(taskId: string, status: InvestigationTask['status'], hop?: number): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    task.status = status;
    if (status === 'resolved' && hop !== undefined) task.resolvedHop = hop;
    else if (status !== 'resolved') delete task.resolvedHop;
    return true;
  }
}
