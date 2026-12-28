import { InvalidRoute, type DepthIntent, type HeldSubmissionParts } from './smTypes';
import { buildRouteValidationRejection, isFatalRoute, routeFault, type FatalRoute } from './smRouteValidation';
import { extractRawSectionAngles, validateSectionsAgainstClassification } from '../interaction/rules/submitFindingsRules';
import { heldSubmissionFields, hopColumnFlowSchema, hopQuestionSchema, PruneNeighborSchema, validateHopSubmissionShape, type SubmitFindingsHopColumns } from '../tools/toolSchemas';

import type Graph from 'graphology';
import { z, type ZodType } from 'zod';
import { bfsFromNode } from 'graphology-traversal';
import { SCRIPT_TYPES, type ColumnDef, type DatabaseModel, type LineageNode } from '../../engine/types';
import type { ColumnStore } from '../../engine/columnStore';
import { filterExclusions } from '../../engine/shared/modelFilters';
import { bothSidesClosed, directionFromDepth, resolveDepthBorder, type DepthSideValue } from '../../engine/shared/explorationDepthContract';
import type { SerializedFilterState } from '../../engine/projectStore';
import { buildHopFocusNode, buildUnrelatedMap } from '../tools/tools';
import { buildNodeMap, columnTraceGraph, foreignQualifiedColumns, getNodeColumns, getNodeDdl, matchDeclaredColumns } from '../support/graphUtils';
import { buildDeleteOnlyRelevanceCheck, buildEffectQuestion, buildPassthroughReAnchor } from '../prompting/smPrompts';
import type { OutputDefinitions } from '../prompting/outputDefinitions';
import { carriesData, edgeApiType, presentColumnCompact, presentKeys } from '../support/aiPresenter';
import { computedColumns } from '../../engine/shared/columnFacts';
import { ANY_IDENT, PASS1_CLEANSE_RE } from '../../engine/shared/sqlRegex';
import { joinSqlLines } from '../../engine/shared/sqlSpans';
import { analyzeRemoval, bfsDepthMap, bfsReachable, type RemovalAnalysis } from '../../engine/graphGuards';
import { type Logger, trunc, LOG_TRUNC_CONTENT, LOG_TRUNC_LIST } from '../../utils/log';
import { compileExclusionMatcher, normalizeColName, quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../utils/sql';
import { AiMemoryManager, type DetailSlot } from '../session/memoryManager';
import { CLASSIFICATION_KEPT_ANGLES, sectionField, type ClassificationValue } from '../session/classification';
import { RepairDraftStore } from '../support/repairDraftStore';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { sha256 } from '../support/sha256';
import { quoteIds } from '../support/text';
import { isRecord } from '../../utils/isRecord';
import type { ColumnAspect, ColumnEdge, ColumnFlowEntry, ScalarReturnTarget, FunctionCallerContext, DiagnosticsSnapshot, HopContext, HopNeighbor, HopNeighborEdge, HopProgress, HopFindingHeld, HopFindingKept, HopSubmission, NavigationInitParams, RouteOutcome, RouteSkipDisposition, ScopeExclusionGroup, ScopeExclusions, ScopeSummary, SettledRouteReason, ScopeSummaryLeaf, SmResult, SubmitResult } from '../sm/smTypes';
import type { ProposedScope } from '../support/tokenBudget';
import { ColumnTracer, columnAttachment, columnEndpointKeyFactory, resolveColumnFlowTarget } from "./columnTracer";
import { AgendaManager, type AgendaEntry, type WorklistView } from './agendaManager';
import type { ColumnCarry, EngineInitSnapshot, EngineInternalsSnapshot, InvestigationTask, SmNodeAction, SmNodeState, SmNodeStateReason, SmNodeStateSource, SmState, SmStatus } from './navigationSnapshotSchema';
import { TaskLedger, type InvestigationTaskInput } from './taskLedger';
import { resolveScalarReturnTarget, resolveFunctionCallerTarget, uniqueScalarReturnTargets } from './scalarReturnBinding';
import { parseNavigationSnapshot, InvalidEngineCheckpointError, NavigationCheckpointSchema } from './navigationSnapshotSchema';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { combineToolRejections, makeRejection, setAtPath, type CheckFact, type IssueCode, type TextFault, type ToolRejection, type VariantOf } from '../support/toolErrorEnvelope';

/**
 * A served item object in Zod strip mode: surplus keys are dropped here; the strict parse reports
 * them. A union stays strict: stripped, its first option would admit an item meant for another.
 */
function stripSurplusKeys<T>(schema: ZodType<T>): ZodType<T> {
  return schema instanceof z.ZodObject ? schema.strip() as ZodType<T> : schema;
}

/**
 * A hop neighbour plus the engine decisions already taken about it. A non-bodied carrier contracted
 * into the current focus is already visited and cannot be pruned there.
 */
export interface HopNeighborDisclosure extends HopNeighbor {
  /** Already analyzed on an earlier hop; a prune cannot remove committed analysis. */
  already_visited?: boolean;
  /** Already pruned on an earlier hop; a removed node stays removed. */
  already_removed?: boolean;
  /** Columns a committed `column_flow` edge attributes to this neighbour, as evidence only. */
  attributed_columns?: string[];
  /** A queued, visited, removed or protected target cannot be neighbor-pruned. */
  can_prune: boolean;
}

/**
 * User-facing reason when a queued function investigation no longer matches its caller declaration.
 */
const CALLER_CONTEXT_CHANGED = "Exploration stopped: a queued function investigation no longer matches its caller's loaded SQL or column. Start a new analysis.";
/** User-facing reason when a queued scalar return no longer matches its compiled binding. */
const SCALAR_BINDING_CHANGED = "Exploration stopped: a queued scalar function return no longer matches its caller's declared column binding. Start a new analysis.";
/** User-facing reason when a queued column investigation carries no qualified source column. */
const COLUMN_SOURCE_MISSING = 'Exploration stopped: a queued column investigation has no qualified source column to continue from. Start a new analysis.';

/** Kept-verdict fields a held draft restores when a retry omits them; `reason` is never held. */
const HELD_CARRIED_FIELDS = ['prune_neighbors', 'questions', 'column_flow'] as const;

/** An omitted field or an empty list keeps a previously accepted value on this hop. */
function keepsHeldField(value: unknown, held: unknown): boolean {
  return held !== undefined && (value == null || (Array.isArray(held) && Array.isArray(value) && value.length === 0));
}

/**
 * The rejection of a start check on `field`: its row's text alone, with the `variant`, `facts` and
 * `detail` it states.
 */
const startFault = <C extends IssueCode>(code: C, field: string, { detail, checks, ...fault }: { variant?: VariantOf<C>; facts?: TextFault['facts']; detail?: unknown; checks?: readonly CheckFact[] } = {}): ToolRejection =>
  makeRejection({ fault: { code, path: [field], facts: {}, ...fault, typed: false }, reasonGroup: 'plain', detail, checks });

type HeldDraftAuthorization = {
  readonly failed: readonly string[];
  readonly focusId: string;
  readonly hop: number;
  readonly mode: 'bb' | 'ct';
};

/**
 * The write path a border test serves. Every purpose tests the exclusion sets; `route` and
 * `contraction` also test approved-direction reachability, while `follow_up` (a node a follow-up
 * edit adds, and a table the origin writes, {@link outsideAdmission}) and `seed_bfs` (the walk
 * that defines the direction) do not.
 */
type BorderPurpose = 'route' | 'contraction' | 'follow_up' | 'seed_bfs';

/**
 * First failing border axis for a candidate node, or `in_border` when it clears every axis. A
 * discriminated verdict, not a boolean bag, so each outcome routes distinctly (the route path skips
 * `excluded` and `out_of_direction` with different reasons).
 */
type BorderVerdict =
  | { kind: 'in_border' }
  | { kind: 'excluded'; axis: 'type' | 'schema' | 'node_id' }
  | { kind: 'out_of_direction' };

/**
 * Combined border + depth admission test for one route candidate. A record, not a boolean: the two
 * axes are reported to the model differently (schema gate name vs level count), so callers that
 * need the distinction read the axes while others read only `admitted`.
 */
type RouteAdmission = {
  /** First failing border axis, or `in_border`. */
  border: BorderVerdict;
  /** Breaching depth when a depth ceiling the user fixed is crossed, otherwise `null`. */
  depthBreach: number | null;
  /** True only when both axes clear: the router would accept a route to this node now. */
  admitted: boolean;
};

/** Copies an agenda entry so a snapshot and the live agenda never share an array. */
function cloneAgendaEntry(entry: AgendaEntry): AgendaEntry {
  return {
    taskIds: [...entry.taskIds],
    nodeId: entry.nodeId,
    priority: entry.priority,
    depth: entry.depth,
    ...(entry.activeColumns ? { activeColumns: [...entry.activeColumns] } : {}),
    ...(entry.columnCarry
      ? { columnCarry: entry.columnCarry.kind === 'carry' ? { kind: 'carry' as const, columns: [...entry.columnCarry.columns] } : { kind: 'scalar_return' as const, outputs: entry.columnCarry.outputs.map(target => ({ ...target })) } }
      : {}),
    ...(entry.lineageQuestions ? { lineageQuestions: [...entry.lineageQuestions] } : {}),
  };
}

/** One qualified continuation arriving at a node: the source endpoints it carries and its leg. */
interface ContinuationLeg {
  sourceRefs: ScalarReturnTarget[];
  traversalSide: 'upstream' | 'downstream';
}

/** Everything {@link NavigationEngine.submitFindings} validated and staged, passed on unchanged. */
interface ValidatedHop {
  focusId: string;
  finding: HopFindingKept;
  /**
   * Neighbours this hop enqueues: model questions, column_flow-named nodes, then open unpruned
   * ones.
   */
  routeRequests: Array<{ nodeId: string; question: string; callerContext?: FunctionCallerContext }>;
  routeOutcomes: RouteOutcome[];
  acceptedNids: Set<string>;
  scopeAddNids: Set<string>;
  prunedNeighborNids: Set<string>;
  /** CT carry derived from this hop's column_flow: node → tracked columns it carries. */
  carryByNode: Map<string, Set<string>>;
  /** Qualified context and directed carrier leg of each accepted continuation. */
  routeContexts: Map<string, ContinuationLeg[]>;
  stagedSections: Parameters<AiMemoryManager['storeDetail']>[1];
  stagedDetailChars: number;
  stagedSummaryChars: number;
  stagedColumnEdges: ColumnEdge[];
  stagedCarrierColumns: Array<{ nodeId: string; col: string }>;
  stagedColumnFlowEntries: number;
}

/**
 * Unified navigation engine: owns the topological map (visited/current/agenda); the AI proposes
 * hops, the engine validates them before advancing.
 */
export class NavigationEngine {
  /** The database model containing nodes and edges. */
  protected readonly model: DatabaseModel;
  /** The graph the walk follows: {@link modelGraph}, in CT its {@link columnTraceGraph}. */
  protected graph: Graph;
  private readonly modelGraph: Graph;
  /** Lazily built keys (`writer→target`) of the model's delete-only write edges. */
  private deleteOnlyWrites?: Set<string>;
  /** Optional column store for deep column-level metadata. */
  protected readonly store: ColumnStore | null;
  /** The caller's logger under an `[Engine]` scope; absent when the caller keeps no log. */
  protected readonly log: Logger | undefined;
  protected readonly nodeMap: Map<string, LineageNode>;
  protected memory: AiMemoryManager;

  /**
   * Gate-locked mission-type classification (`business`|`technical`|`both`). Set by the caller
   * after construction and excluded from {@link toJSON}; `AiSession.classification` is the source
   * of truth.
   */
  public classification?: ClassificationValue;
  /** The operational status of the state machine. */
  protected _status: SmStatus = 'created';
  /** The column aspect CT adds to the BB spine, `null` in BB. Its presence *is* CT mode. */
  protected tracer: ColumnTracer | null = null;
  /** ID of the initial or root node for navigation. */
  protected originNodeId: string | null = null;
  protected scopeNodeIds = new Set<string>();
  /** Set of node identifiers that have already been explored. */
  protected visited = new Set<string>();
  /** Set of node identifiers excluded during exploration cascades. */
  protected removedSet = new Set<string>();
  /**
   * Unresolved neighbor prune: nodeId to each sender's vote on its edge into the node (`'prune'`
   * from `prune_neighbors`, `'keep'` from a route, question or CT `column_flow` reference). One
   * ballot per sender, keyed by its focus id, so a sender's later vote replaces its earlier one.
   * {@link tryResolvePrunes} removes the node only when every live sender has finished and all
   * ballots read `'prune'`, or when the agenda empties. A settled keep stays, so a later sender's
   * prune is outvoted; a settled prune is final. Checkpoints keep accepted ballots.
   */
  private pruneBallots = new Map<string, Map<string, 'prune' | 'keep'>>();
  /**
   * Nodes the last {@link getResult} removed from the render as undispositioned sinks, surfaced as
   * `renderDroppedNodeIds` so the render states its own disposition explicitly.
   */
  protected renderDroppedIds = new Set<string>();
  /** Engine-owned lifecycle state for nodes; detail slots are content storage only. */
  protected nodeStates = new Map<string, SmNodeState>();
  /** List representing the current navigation agenda. */
  protected _agenda: AgendaManager;
  /** Structured source of truth for questions. */
  private taskLedger: TaskLedger;
  protected currentFocusNodeId: string | null = null;
  /** Active task-ledger question captured at dequeue so it can label the detail slot. */
  protected currentFocusQuestion: string | null = null;
  /** Stable tasks currently being answered by the focus node's single hop. */
  protected currentFocusTaskIds: string[] = [];
  /** Total number of hops executed. */
  protected hopCount = 0;
  /** Why the engine entered `error` on a live invariant failure, phrased for the user. */
  private _errorReason: string | null = null;
  /** Count of bodied (view/proc/function) nodes in scope — maintained incrementally. */
  private _bodiedScopeSize = 0;
  /**
   * The hops the walk will take: `bodiedScopeSize` at gate approval, +1 per out-of-scope expansion,
   * −1 per prune, cut and folded table.
   */
  private _totalNodes = 0;
  /** Hops that left `_totalNodes` since `init` through a settled prune or the cut after it. */
  private planHopsPruned = 0;
  /** The pruned count and the total at the dispatch of the hop in flight: its report's base. */
  private hopStart: { pruned: number; total: number } | null = null;
  /** What the previous hop moved in the total: its prunes, and any other rise as adds. */
  private lastHopDelta = { pruned: 0, added: 0 };
  /** Breadth-first search depth for nodes from the origin. */
  protected depthFromOrigin = new Map<string, number>();
  protected depthBudget: number | null = null;
  /**
   * Both sides unbounded — the default depth ceiling. Never mutated in place (only ever
   * reassigned wholesale), so instances may safely share this one frozen object.
   */
  private static readonly UNBOUNDED_DEPTH_LIMITS: { upstream: number; downstream: number } = Object.freeze({
    upstream: Number.POSITIVE_INFINITY,
    downstream: Number.POSITIVE_INFINITY,
  });
  /**
   * Per-side depth ceilings from the approved intent: `Infinity` for an unbounded side, `0` for a
   * side at `levels: 0`. Separate from {@link depthBudget} because one scalar cannot express an
   * asymmetric ask. Consulted only when {@link depthEnforcement} is `'strict'`.
   */
  protected depthLimits: { upstream: number; downstream: number } = NavigationEngine.UNBOUNDED_DEPTH_LIMITS;
  /**
   * Whether the approved depth is a hard border (`'strict'`) or an initial seed the model may grow
   * (`'silent'`). Set from the AI's own `depthIntent`: an `'exact'` side binds and a `levels: 0`
   * side is always closed; an open `'approximate'` side does not bind.
   */
  protected depthEnforcement: 'strict' | 'silent' = 'silent';
  /**
   * Directed distance from the origin to each reachable node, per side (absent when no directed
   * path reaches that side). Cleared when the BFS seed is recomputed, refilled by
   * {@link ensureDirectedDepths}. Both sides are kept because an asymmetric border cannot be judged
   * by one number.
   */
  private directedDepths = new Map<string, { upstream?: number; downstream?: number }>();
  /** Whether {@link directedDepths} holds the current seed's walk; false until the next fill. */
  private directedDepthsFilled = false;
  /** History of explicit AI expansions beyond the initial BFS seed. */
  protected budgetExpansions: Array<{ nodeId: string; depth: number; atHop: number }> = [];

  /**
   * Submission held after a retry-correctable rejection (schema rejection at the tool-attempt
   * boundary, route/column fault, over-cap field) so {@link applyHeldContent} restores what the
   * retry omits. Other rejections hold nothing.
   */
  private readonly heldFindingDraft = new RepairDraftStore<HopFindingHeld, HeldDraftAuthorization>();

  /** Direction set by `init`; `enqueueHop` reads it when contracting reference nodes. */
  protected _direction: 'upstream' | 'downstream' | 'bidirectional' = 'bidirectional';

  /** Schemas (lower-cased) in the user's active filter; empty for a filter that selects none. */
  protected userSchemas: Set<string> = new Set();
  /**
   * Whether the session mirrors a user filter; an empty {@link userSchemas} under one hides every
   * schema.
   */
  protected hasUserFilter = false;
  /**
   * Schemas the approved border admits, as reported in diagnostics and the approved border; the
   * exclusion sets enforce it. Starts as a copy of {@link userSchemas}; `init` adds the origin's
   * schema and every GUI-hidden schema the proposal's `excludeSchemas` no longer excludes.
   */
  protected sessionAllowedSchemas: Set<string> = new Set();
  /** Object types the user excluded (e.g. ['view','function']); pruned from scope at init. */
  protected excludedTypes: Set<string> = new Set();
  /** Schemas (lower-cased) the user asked to exclude; pruned from scope at init. */
  protected excludedSchemas: Set<string> = new Set();
  /** Specific node ids (lower-cased) the user asked to exclude; pruned from scope at init. */
  protected excludedNodeIds: Set<string> = new Set();
  /**
   * Object types hidden by the GUI filter at session start; the default `excludeTypes` of a
   * proposal that states none.
   */
  protected guiHiddenTypes: Set<string> = new Set();
  /**
   * Schemas (lower-cased) hidden by the GUI filter at session start: the complement of
   * {@link userSchemas} over the loaded model. Seeds a fresh proposal's default `excludeSchemas`;
   * never enforced on its own.
   */
  protected guiHiddenSchemas: Set<string> = new Set();
  /**
   * Node ids (lower-cased) matching a GUI exclusion pattern at session start. Seeds a fresh
   * proposal's default `excludeNodeIds` ({@link getGuiExcludedNodeIds}); never enforced on its own.
   */
  protected guiExcludedNodeIds: Set<string> = new Set();
  /**
   * Each GUI exclusion pattern that compiles, in filter order, with its own node predicate —
   * attributes an excluded object to the rule that matched it ({@link getScopeSummary}).
   */
  private readonly guiExclusionRules: Array<{ pattern: string; matches: (node: { schema: string; name: string; fullName: string }) => boolean }> = [];
  /** Last `init` params kept for the refine re-run; they survive the gate cycle. */
  protected initSnapshot: EngineInitSnapshot | null = null;

  /**
   * AI-composed memo of the discovery walk's findings and user-stated semantic constraints,
   * composed once after gate approval and rendered into every hop as `<discovery_summary>`. Carries
   * intent the structural approval fields cannot express; survives sliding-memory rotation.
   * Read via {@link getDiscoverySummary}.
   */
  protected _discoverySummary: string | null = null;
  protected lastHopDetailChars = 0;
  protected lastHopSummaryChars = 0;
  /** Last per-hop verdict — surfaced in `[AI] [Hop N]` log line. */
  protected lastHopVerdict: 'analyze' | 'passthrough' | 'prune' | null = null;
  /** Cumulative archive chars across the whole session. */
  protected archiveChars = 0;
  /** Route requests accepted during the most recent submit, for diagnostics. */
  protected lastRoutedNew = 0;
  /** Route requests rejected during the most recent submit, for diagnostics. */
  protected lastRoutedRejected = 0;
  /** column_flow entries submitted this hop (CT only — 0 when CT not active). */
  protected lastHopColumnFlowEntries = 0;
  /**
   * CT lineage-continuation questions for the hop currently in flight, set at dispatch in
   * {@link getHopContext} from that hop's own {@link AgendaEntry.lineageQuestions} — never a
   * different node's.
   */
  protected _pendingLineageQuestions: string[] = [];
  private readonly outputDefinitions?: () => OutputDefinitions;
  /** The source policy used by this active engine and the state dump it writes. */
  get identifierCaseSensitive(): boolean { return this.model.identifierCaseSensitive === true; }

  /** Uses the loaded source identifier policy for object and schema keys. */
  protected columnKey(value: string): string {
    return normalizeColName(value, this.model.identifierCaseSensitive);
  }

  protected identifierKey(value: string): string {
    return schemaKey(value, this.model.identifierCaseSensitive);
  }

  constructor(
    model: DatabaseModel,
    graph: Graph,
    log: Logger | undefined,
    config: {
      activeFilter?: SerializedFilterState | null;
      memory?: AiMemoryManager;
      outputDefinitions?: () => OutputDefinitions;
    },
    store?: ColumnStore | null,
  ) {
    this.model = model;
    this.outputDefinitions = config.outputDefinitions;
    this._agenda = new AgendaManager(model.identifierCaseSensitive, (nodeId, columns) => {
      this.log?.debug(`[Agenda] ordinary carry kept as a separate task beside a scalar return node=${nodeId} columns=[${columns.join(', ')}]`);
    });
    this.taskLedger = new TaskLedger(model.identifierCaseSensitive);
    this.modelGraph = graph;
    this.graph = graph;
    this.log = log?.scoped('Engine');
    this.store = store ?? null;
    this.nodeMap = buildNodeMap(model);
    this.memory = config.memory ?? new AiMemoryManager();
    const schemas = config.activeFilter?.schemas?.map(s => this.identifierKey(s)) ?? [];
    this.hasUserFilter = config.activeFilter != null;
    this.userSchemas = new Set(schemas);
    this.sessionAllowedSchemas = new Set(schemas);

    if (config.activeFilter) {
      // Only the schemas the GUI lists can be filtered out; a cross-database or file external node
      // has no schema.
      const hidden = filterExclusions(model, config.activeFilter);
      this.guiHiddenTypes = new Set(hidden.types);
      this.guiHiddenSchemas = new Set(hidden.schemas.map(s => this.identifierKey(s)));
    }

    let invalidPatterns = 0;
    const isGuiExcluded = compileExclusionMatcher(config.activeFilter?.exclusionPatterns ?? [], (pattern, err) => {
      invalidPatterns += 1;
      this.log?.debug(`[Filter] Skipping invalid GUI exclusion pattern "${pattern}": ${err instanceof Error ? err.message : String(err)}`);
    });
    if (invalidPatterns > 0) this.log?.warn(`[Filter] Skipped invalid GUI exclusion patterns count=${invalidPatterns}`);
    if (isGuiExcluded) {
      for (const n of this.nodeMap.values()) {
        if (isGuiExcluded(n)) this.guiExcludedNodeIds.add(this.identifierKey(n.id));
      }
    }
    for (const pattern of config.activeFilter?.exclusionPatterns ?? []) {
      const matches = compileExclusionMatcher([pattern]);
      if (matches) this.guiExclusionRules.push({ pattern, matches });
    }
  }

  /** Publishes this validated engine's memory, preserving the session memory object identity. */
  public publishMemoryTo(target: AiMemoryManager): void {
    target.restoreFromJSON(this.memory.toJSON());
    this.memory = target;
  }

  /**
   * Object types the GUI filter hid at session start: the default `excludeTypes` seed for a fresh
   * proposal. An explicit `excludeTypes` on a later call replaces it rather than adding.
   */
  public getGuiHiddenTypes(): string[] {
    return Array.from(this.guiHiddenTypes);
  }

  /** Schemas the GUI filter hid at session start; the default `excludeSchemas` baseline. */
  public getGuiHiddenSchemas(): string[] {
    return Array.from(this.guiHiddenSchemas);
  }

  /**
   * Node ids matching a GUI exclusion pattern at session start; the default `excludeNodeIds`
   * baseline.
   */
  public getGuiExcludedNodeIds(): string[] {
    return Array.from(this.guiExcludedNodeIds);
  }

  /** Canonical focus id of the held finding, or `null`: a rejected submit_findings held parts. */
  public get heldFindingFocus(): string | null {
    const held = this.heldFindingDraft.get();
    const authorization = this.heldFindingDraft.getAuthorization();
    if (!held || !authorization || authorization.focusId !== this.currentFocusNodeId
      || authorization.hop !== this.hopCount || authorization.mode !== this.currentAnalysisMode) return null;
    return authorization.focusId;
  }

  /**
   * The top-level fields the held finding of the current focus failed, which a retry must send
   * (every other field is held); `null` without a held finding.
   */
  public get heldFailed(): readonly string[] | null {
    return this.heldFindingFocus === null ? null : this.heldFindingDraft.getAuthorization()?.failed ?? null;
  }

  /** What the held finding of the current focus restores on a retry, read only; `null` if none. */
  private get heldSubmission(): HeldSubmissionParts | null {
    return this.heldFindingFocus === null ? null : this.heldPartsOfCurrentFocus();
  }

  /** The distinct traversal sides carried by `tasks` (defaults to the current focus tasks). */
  private arrivingSides(tasks: ReadonlyArray<InvestigationTask> = this.getCurrentTasks()): Set<'upstream' | 'downstream'> {
    return new Set(tasks.flatMap(task => task.kind === 'column_lineage' && task.traversalSide ? [task.traversalSide] : []));
  }

  /** Whether the current tasks trace columns on both sides of the focus. */
  private mixedColumnSides(): boolean {
    return this.arrivingSides().size > 1;
  }

  /**
   * The column reference check of one `column_flow` at the focus: routes, entry sides, edges.
   * `entries` carry the call's own indexes.
   */
  private validateFindingColumnFlow(tracer: ColumnTracer, focusId: string, entries: ReadonlyArray<{ readonly index: number; readonly entry: ColumnFlowEntry }>) {
    const mixedSides = this.mixedColumnSides();
    const callerTargets = this.getCurrentTasks().flatMap(task => task.callerContext && task.nodeId && this.validFunctionCallerContext(task.nodeId, task.callerContext) ? [{ node: task.callerContext.node, col: task.callerContext.col }] : []);
    const callIndexes = entries.map(item => item.index);
    const check = (flow: ColumnFlowEntry[]) => {
      const finding = { column_flow: flow };
      const validated = tracer.validateColumnFlow({
        focusId, finding, nodeMap: this.nodeMap, model: this.model, store: this.store ?? null, log: this.log, removedSet: this.removedSet,
        traceDirection: this.columnTraceDirection(), incomingRefs: this.incomingColumnRefs(mixedSides ? 'upstream' : undefined),
        returnTargets: this.currentReturnTargets(), callerTargets, incomingDownstreamRefs: mixedSides ? this.incomingColumnRefs('downstream') : [],
        roots: this.columnRoots(), contributorIds: this.columnContributorIds(focusId), callIndexes,
      });
      return { ...validated, invalidRoutes: [...validated.invalidRoutes, ...this.columnRefsOutOfScope(focusId, finding, validated.invalidRoutes, callIndexes)] };
    };
    const flow = entries.map(item => item.entry);
    const validated = check(flow);
    // Feedback 3's example is kept only where the same check, run again with it applied, faults
    // neither that path nor another of its entry.
    const first = new Set(validated.invalidRoutes.map(({ kind, path }) => `${kind} ${path}`));
    const clears = (route: InvalidRoute): boolean => {
      const [, at, ...field] = route.example!.path.split('.');
      const local = callIndexes.indexOf(Number(at));
      if (local < 0 || field.length === 0) return false;
      const repaired = flow.map((entry, index) => index === local ? structuredClone(entry) : entry);
      setAtPath(repaired[local], field, route.example!.value);
      return !check(repaired).invalidRoutes.some(({ kind, path }) => path === route.path || (path?.startsWith(`column_flow.${at}.`) && !first.has(`${kind} ${path}`)));
    };
    return { ...validated, invalidRoutes: validated.invalidRoutes.map(route => (route.example && !clears(route) ? (({ example: _dropped, ...rest }) => rest)(route) : route)) };
  }

  /**
   * Indexed paths to resolved column endpoints, including those in schema-failed entries.
   */
  private readableColumnFlowPaths(rawFlow: unknown): Map<string, string[]> {
    const paths = new Map<string, string[]>();
    if (!Array.isArray(rawFlow)) return paths;
    const addNode = (value: unknown, path: string): void => {
      if (!isRecord(value) || typeof value.node !== 'string') return;
      const resolved = resolveModelNodeId(value.node, this.nodeMap, this.model.identifierCaseSensitive);
      if (resolved) paths.set(resolved, [...(paths.get(resolved) ?? []), `${path}.node`]);
    };
    for (const [index, entry] of rawFlow.entries()) {
      if (!isRecord(entry)) continue;
      const path = `column_flow.${index}`;
      if (Array.isArray(entry.upstream_columns)) {
        for (const [sourceIndex, ref] of entry.upstream_columns.entries()) {
          addNode(ref, `${path}.upstream_columns.${sourceIndex}`);
        }
      }
      addNode(entry.writes_to, `${path}.writes_to`);
      addNode(entry.returns_to, `${path}.returns_to`);
    }
    return paths;
  }

  /**
   * Why a prune of `id` cannot apply: the origin, a non-neighbor of the focus, an object outside
   * the scope or past an exact border, a visited node, the carrier contracted into the focus, or an
   * analyzed node. A removed or queued target is a notice of the action policy.
   */
  private inapplicablePruneVariant(id: string, focusId: string, neighborIds: ReadonlySet<string>): 'origin' | 'not_neighbor' | 'out_of_scope' | 'visited' | 'analyzed' | undefined {
    if (id === this.originNodeId) return 'origin';
    if (id !== focusId && !neighborIds.has(id)) return 'not_neighbor';
    const node = this.nodeMap.get(id);
    if (!node) return undefined;
    const { border, depthBreach } = this.admitsRoute(id, node, focusId);
    if (border.kind === 'excluded' || border.kind === 'out_of_direction' || depthBreach !== null) return 'out_of_scope';
    if (this.removedSet.has(id)) return undefined;
    if (this.visited.has(id) || this.isCarrierInto(id, focusId)) return 'visited';
    return this.memory.notedNodeIds.includes(id) ? 'analyzed' : undefined;
  }

  /**
   * Shared column_flow, prune_neighbors and questions route/conflict check against the current
   * focus. Used by both `submitFindings` and the schema-failed rejection path so conflicts never
   * pass into the held draft.
   */
  private validateHopRoutes(
    focusId: string,
    columnFlowEntries: ReadonlyArray<{ readonly index: number; readonly entry: ColumnFlowEntry }> | undefined,
    rawColumnFlow: unknown,
    pruneNeighbors: ReadonlyArray<{ readonly id: string; readonly index: number }>,
    questions: ReadonlyArray<{
      readonly nodeId: string;
      readonly question: string;
      readonly caller_context?: ScalarReturnTarget | null;
      readonly index: number;
    }>,
  ) {
    const invalidRoutes: InvalidRoute[] = [];
    const stagedColumnEdges: ColumnEdge[] = [];
    let entrySides: Array<{ index: number; upstream: boolean; downstream: boolean }> | undefined;
    if (this.tracer && columnFlowEntries !== undefined) {
      const validated = this.validateFindingColumnFlow(this.tracer, focusId, columnFlowEntries);
      const listed = Array.isArray(rawColumnFlow) ? rawColumnFlow.length : columnFlowEntries.length;
      let acceptedWrites: string[] | undefined;
      invalidRoutes.push(...validated.invalidRoutes.map(sent => {
        // Without a self-prune only the entry can go.
        const route = sent.variant === 'untraced' && !this.canPruneCurrent ? routeFault({ kind: sent.kind, id: sent.id, path: sent.path, variant: 'other_value' }) : sent;
        const located = route.path?.startsWith('column_flow.') && listed > 0 ? { ...route, listed } : route;
        if (route.kind === 'exec_write_target') {
          acceptedWrites ??= [...(this.hopSubmitColumns.writesToNodeIds ?? [])];
          return { ...located, accepts: acceptedWrites };
        }
        return located;
      }));
      entrySides = validated.entrySides;
      for (const edge of validated.stagedEdges) edge.hop = this.hopCount;
      stagedColumnEdges.push(...validated.stagedEdges);
    }

    const pruneTargets = pruneNeighbors.map(prune => ({
      raw: prune.id,
      resolved: resolveModelNodeId(prune.id, this.nodeMap, this.model.identifierCaseSensitive),
      path: `prune_neighbors.${prune.index}.id`,
    }));
    // List every prune path under its canonical id, so a conflict can name all opposing entries.
    const prunePaths = new Map<string, string[]>();
    for (const target of pruneTargets) {
      const key = target.resolved ?? this.identifierKey(target.raw);
      prunePaths.set(key, [...(prunePaths.get(key) ?? []), target.path]);
    }
    const columnPaths = this.tracer ? this.readableColumnFlowPaths(rawColumnFlow) : new Map<string, string[]>();
    const columnEndpoints = new Set([
      ...stagedColumnEdges.flatMap(edge => [edge.from_node, edge.to_node]), ...columnPaths.keys(),
    ]);
    const focusNeighbors = this.graph.hasNode(focusId) ? this.graph.neighbors(focusId) : [];
    const focusNeighborIds = new Set(focusNeighbors);
    const questionTargets = questions.map(q => ({
      ...q,
      nodeId: resolveModelNodeId(q.nodeId, this.nodeMap, this.model.identifierCaseSensitive) ?? q.nodeId,
    }));
    const callerContextIds = questionTargets.some(q => q.caller_context) ? this.hopSubmitColumns.callerContextNodeIds : undefined;
    const questioned = new Set(questionTargets.map(q => q.nodeId));
    const prunable = focusNeighbors.filter(id =>
      !columnEndpoints.has(id) && !questioned.has(id) && this.neighborCapabilities(focusId, id).can_prune);
    for (const target of pruneTargets.filter(({ resolved }) => !resolved)) {
      invalidRoutes.push(routeFault({ kind: 'prune_absent', id: target.raw, path: target.path, accepts: prunable }));
    }
    for (const target of pruneTargets) {
      if (!target.resolved || target.resolved === focusId) continue;
      const relatedPaths = columnPaths.get(target.resolved);
      if (relatedPaths) invalidRoutes.push(routeFault({
        kind: 'prune_column_conflict', id: target.resolved, path: target.path, relatedPaths,
      }));
    }
    for (const target of pruneTargets) {
      const variant = target.resolved ? this.inapplicablePruneVariant(target.resolved, focusId, focusNeighborIds) : undefined;
      if (variant === 'out_of_scope') invalidRoutes.push(routeFault({ kind: 'prune_noop_outside', id: target.resolved!, path: target.path }));
      else if (variant) invalidRoutes.push(routeFault({ kind: 'prune_inapplicable', id: target.resolved!, path: target.path, variant, accepts: prunable }));
    }

    const routeRequests: ValidatedHop['routeRequests'] = [];
    const requested = new Set<string>();
    // The ids the question check accepts: the focus's neighbors still open to a question.
    const availableRoutes = questions.length > 0 ? [...focusNeighborIds].filter(id => this.isOpenRoutable(focusId, id)) : [];
    for (const q of questionTargets) {
      const nid = q.nodeId;
      const path = `questions.${q.index}.nodeId`;
      if (!focusNeighborIds.has(nid)) {
        invalidRoutes.push(routeFault({ kind: 'question_not_neighbor', id: nid, path, accepts: availableRoutes }));
        continue;
      }
      if (this.visited.has(nid) || this.removedSet.has(nid)) {
        const closed = this.removedSet.has(nid) ? 'pruned' : 'visited';
        invalidRoutes.push(routeFault({ kind: 'question_closed', id: nid, path, facts: { closed }, accepts: availableRoutes }));
        continue;
      }
      if (!availableRoutes.includes(nid)) {
        invalidRoutes.push(routeFault({ kind: 'question_not_neighbor', id: nid, path, variant: this.outsideLimit(nid, focusId), facts: { id: nid } }));
        continue;
      }
      const relatedPaths = prunePaths.get(nid);
      if (relatedPaths) {
        invalidRoutes.push(routeFault({ kind: 'prune_question_conflict', id: nid, path, relatedPaths }));
        continue;
      }
      let callerContext: FunctionCallerContext | undefined;
      if (q.caller_context && !callerContextIds?.includes(nid)) {
        invalidRoutes.push(routeFault({ kind: 'caller_context_ineligible', id: nid, path: `questions.${q.index}.caller_context` }));
      } else if (q.caller_context) {
        const target = resolveFunctionCallerTarget(nid, q.caller_context, this.nodeMap, this.model, this.store);
        const callerTask = this.getCurrentTasks().find(task => task.kind === 'column_lineage' && task.nodeId === focusId
          && task.activeColumns.some(col => this.columnKey(col) === this.columnKey(q.caller_context!.col)));
        const ddl = getNodeDdl(focusId, this.nodeMap, this.store ?? undefined);
        if (!target || target.node !== focusId || !callerTask || !ddl || !this.scopeNodeIds.has(focusId)) {
          const activeOutputs = [...new Set(this.getCurrentTasks()
            .flatMap(task => task.kind === 'column_lineage' && task.nodeId === focusId ? task.activeColumns : []))];
          invalidRoutes.push(routeFault({
            kind: 'bad_caller_context',
            id: focusId,
            path: `questions.${q.index}.caller_context`,
            ...(activeOutputs.length > 0 ? { columns: activeOutputs } : {}),
          }));
          continue;
        }
        callerContext = { ...target, callerTaskId: callerTask.id, ddlHash: sha256(ddl) };
      }
      requested.add(nid);
      routeRequests.push({ nodeId: nid, question: q.question, ...(callerContext ? { callerContext } : {}) });
    }

    return { invalidRoutes, stagedColumnEdges, entrySides, pruneTargets, prunePaths, focusNeighborIds, columnEndpoints, columnPaths, routeRequests, requested,
      columnFlowEntries, sentFlow: Array.isArray(rawColumnFlow) && rawColumnFlow.length > 0 };
  }

  /** Whether a committed or `staged` column edge attached to a traced column names the object. */
  private hasColumn(nodeId: string, staged: readonly ColumnEdge[] = []): boolean {
    return this.attachedEdges([...this.tracer?.edges ?? [], ...staged]).some(edge => edge.from_node === nodeId || edge.to_node === nodeId || edge.hop_node === nodeId);
  }

  /** The `staged` edges the result delivers: those attached to a traced column. */
  private attachedEdges(staged: readonly ColumnEdge[]): ColumnEdge[] {
    const closure = columnAttachment(this.columnRoots(), [...this.tracer?.edges ?? [], ...staged], this.columnClosureDirection(),
      columnEndpointKeyFactory(this.nodeMap, this.identifierCaseSensitive));
    return staged.filter(edge => closure.attaches(edge));
  }

  /** The procedures the object calls over links {@link columnTraceGraph} drops; none in BB. */
  private execCalls(nodeId: string): string[] {
    return this.graph === this.modelGraph ? [] : this.model.edges.filter(edge => edge.source === nodeId && edge.type === 'exec' && !this.graph.hasEdge(nodeId, edge.target)).map(edge => edge.target);
  }

  /**
   * In CT the focus and each open neighbor get a column or a prune. Before the flow parses, a
   * downstream continuation can still supply an implicit carry (`contexts`).
   */
  private checkColumnCoverage(
    focusId: string,
    { invalidRoutes, stagedColumnEdges, columnEndpoints, columnPaths, prunePaths, routeRequests, columnFlowEntries, sentFlow }: ReturnType<NavigationEngine['validateHopRoutes']>,
    contexts?: ValidatedHop['routeContexts'],
  ): void {
    if (!this.tracer) return;
    // An entry refused for an untracked out_col or an unattached link covers nothing when the other
    // entries name every Active column and the column it fills (writes_to, else out_col at the
    // focus) exists and is not Active. Else a name may be wrong, and the entry covers as sent.
    const offTrack = invalidRoutes.flatMap(route => (route.kind === 'bad_out_col' && route.variant === 'inactive')
      || (route.kind === 'untracked_out_col' && ['declared', 'detached', 'other_value'].includes(route.variant ?? '')) ? [route.path] : []);
    const entries = (columnFlowEntries ?? []).map(({ index, entry }) => ({ at: `column_flow.${index}.`, entry }));
    const others = entries.filter(({ at }) => !offTrack.some(path => path?.startsWith(at)));
    const active = new Set(this.tracer.activeColumns.map(column => this.columnKey(column)));
    const fillsAnother = (entry: ColumnFlowEntry): boolean => {
      const target = resolveColumnFlowTarget(entry, focusId, this.nodeMap, this.identifierCaseSensitive);
      if (!target || active.has(this.columnKey(target.attributionCol))) return false;
      return !!getNodeColumns(target.attributionTo, this.nodeMap, this.store ?? undefined)
        ?.some(column => this.columnKey(column.name) === this.columnKey(target.attributionCol));
    };
    const untracked = !active.size || this.tracer.unaccountedActiveColumns(others.map(item => item.entry), this.columnTraceDirection()).length > 0 ? []
      : entries.filter(item => !others.includes(item) && fillsAnother(item.entry)).map(item => item.at);
    const stays = (path: string): boolean => !untracked.some(entry => path.startsWith(entry));
    // Another refused entry already names its fault; without one, only a pair the result delivers
    // counts. A source that is no neighbor names nothing.
    const refused = invalidRoutes.some(route => route.kind !== 'absent_contributor' && route.path?.startsWith('column_flow') && stays(route.path));
    const attached = this.attachedEdges(stagedColumnEdges);
    const mapped = refused ? new Set([...columnEndpoints].filter(id => columnPaths.get(id)?.some(stays) ?? true))
      : new Set(attached.flatMap(edge => [edge.from_node, edge.to_node]));
    // A pair its sender mapped keeps the focus; one of its own counts when it is delivered.
    if (!refused && focusId !== this.originNodeId && !this.hasColumn(focusId, stagedColumnEdges)) {
      // Without a self-prune an empty list is the way out: the result leaves the focus out.
      if (!this.canPruneCurrent && !sentFlow) return;
      invalidRoutes.push(routeFault({ kind: 'neighbor_unaddressed', id: focusId, path: 'column_flow',
        variant: !this.canPruneCurrent ? 'focus_direct' : this.tracer.activeColumns.length > 0 ? 'focus' : 'untraced' }));
    }
    if (!contexts && this.onDownstreamSide(focusId)) return;
    for (const nid of this.requiredNeighborIds(focusId)) {
      // A continuation counts where the neighbor owns the column, or is a SQL object that reads the
      // focus; a scalar function is carried its caller's output. The carrier the walk arrived
      // through holds the column it was mapped with.
      const carried = contexts?.get(nid)?.some(leg => leg.sourceRefs.some(ref => ref.node === nid
          || (ref.node === focusId && SCRIPT_TYPES.has(this.nodeMap.get(nid)!.type))))
        || this.neighborCarryFor(nid, new Map(), routeRequests.find(request => request.nodeId === nid)?.callerContext).kind === 'scalar_return'
        || this.isCarrierInto(nid, focusId);
      if (mapped.has(nid) || prunePaths.has(nid) || carried) continue;
      // The entry is at fault: kept as sent, it would oppose every prune of the neighbor.
      const [at] = (columnPaths.get(nid) ?? []).filter(stays);
      invalidRoutes.push(routeFault({ kind: 'neighbor_unaddressed', id: nid, facts: { id: nid }, ...(at ? { path: at, variant: 'detached' } : {}) }));
    }
  }

  /**
   * Fatal column, prune and question route faults of a schema-rejected submission against the
   * current focus, resolving omitted held fields on a retry as {@link holdRejectedSubmission} does.
   */
  public submissionRouteFaults(input: unknown): FatalRoute[] {
    const focusId = this.currentFocusNodeId;
    if (!isRecord(input) || !focusId || !this.nodeMap.has(focusId)) return [];
    const effective: Record<string, unknown> = { ...input, ...this.carriedFields(input) };

    const passing = <T>(raw: unknown, schema: ZodType<T>) =>
      Array.isArray(raw) ? raw.flatMap((item, index) => {
        const parsed = stripSurplusKeys(schema).safeParse(item);
        return parsed.success ? [{ index, value: parsed.data }] : [];
      }) : undefined;
    const hop = this.hopSubmitColumns;
    const rawFlow = effective.column_flow;
    const columnFlowEntries = passing<ColumnFlowEntry>(rawFlow, hopColumnFlowSchema(hop).element)?.map(({ index, value }) => ({ index, entry: value }));
    const rawPrunes = effective.prune_neighbors;
    const pruneNeighbors = (passing(rawPrunes, PruneNeighborSchema) ?? []).map(({ index, value }) => ({ id: value.id, index }));
    // A complete question still has a route to check when its caller context is invalid.
    const question = hopQuestionSchema(this.currentAnalysisMode);
    const route = question.strip().or(hopQuestionSchema('bb').strip());
    const questions = (passing(effective.questions, route) ?? []).map(({ index, value }) => ({ ...value, index }));
    const routes = this.validateHopRoutes(focusId, columnFlowEntries, rawFlow, pruneNeighbors, questions);
    // An unreadable list can still contain the missing action.
    if (Array.isArray(rawFlow) && rawFlow.length === columnFlowEntries?.length
      && (rawPrunes == null || (Array.isArray(rawPrunes) && rawPrunes.length === pruneNeighbors.length))) {
      this.checkColumnCoverage(focusId, routes);
    }
    return routes.invalidRoutes.filter(isFatalRoute);
  }

  /**
   * The held `verdict` and {@link HELD_CARRIED_FIELDS} values that `sent` omits and the rejection
   * did not name as failed. A neighbor takes one action: a neighbor `sent` prunes loses its held
   * question, and one it questions its held prune.
   */
  private carriedFields(sent: Readonly<Record<string, unknown>>): Partial<HopFindingKept> {
    const held = this.heldFindingFocus === null ? null : this.heldFindingDraft.get();
    if (!held) return {};
    const failed = this.heldFindingDraft.getAuthorization()?.failed ?? [];
    const carried: Partial<HopFindingKept> = {};
    for (const field of ['verdict', ...HELD_CARRIED_FIELDS] as const) {
      if (!failed.includes(field) && keepsHeldField(sent[field], held[field])) Object.assign(carried, { [field]: held[field] });
    }
    const canonical = (id: string) => resolveModelNodeId(id, this.nodeMap, this.model.identifierCaseSensitive) ?? this.identifierKey(id);
    const named = (list: unknown, key: 'id' | 'nodeId') => new Set((Array.isArray(list) ? list : [])
      .flatMap((item: unknown) => isRecord(item) && typeof item[key] === 'string' ? [canonical(item[key])] : []));
    const pruned = named(sent.prune_neighbors, 'id');
    const questioned = named(sent.questions, 'nodeId');
    if (carried.questions) carried.questions = carried.questions.filter(question => !pruned.has(canonical(question.nodeId)));
    if (carried.prune_neighbors) carried.prune_neighbors = carried.prune_neighbors.filter(prune => !questioned.has(canonical(prune.id)));
    return carried;
  }

  /**
   * Overlays a correction retry on the held draft of the same focus, before the shape check: a
   * field the retry omits is restored ({@link carriedFields}), sections merge by angle
   * ({@link RepairDraftStore.mergeByKey}) and an empty summary keeps the held one. A nonempty
   * replacement overrides the held field. Without a held draft the call passes unchanged.
   */
  public applyHeldContent(incoming: Partial<HopSubmission>): Partial<HopSubmission> {
    const held = this.heldFindingFocus === null ? null : this.heldFindingDraft.get();
    if (!held) return incoming;
    this.log?.debug(`[Hold] held sections restored hop=${this.hopCount} focus=${this.heldFindingFocus}`);
    return {
      ...incoming,
      ...this.carriedFields(incoming),
      sections: RepairDraftStore.mergeByKey(held.sections, incoming.sections ?? [], section => section.angle ?? ''),
      summary: incoming.summary?.trim() ? incoming.summary : held.summary,
    };
  }

  /**
   * Holds the valid parts of a rejected `submit_findings` call, merged over a held draft of the
   * same focus, so {@link applyHeldContent} restores them on the retry.
   *
   * @param failedPaths - Dotted Zod issue paths of the rejection.
   * @returns What a retry restores (held angles, whether a summary is held, other held field names
   *   minus the failed ones, the failed fields), or `null` when nothing is held. A failed verdict
   *   is never held; the call's other schema-valid fields are. A non-object input or a missing
   *   focus holds nothing new.
   */
  public holdRejectedSubmission(input: unknown, failedPaths: readonly string[]): HeldSubmissionParts | null {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return this.heldPartsOfCurrentFocus();
    const raw = input as Record<string, unknown>;
    // A retry omits verdict like any other held field; the draft belongs to the current focus.
    const held = this.heldFindingFocus === null ? null : this.heldFindingDraft.get();
    const focus = this.currentFocusNodeId;
    if (focus === null) return this.heldPartsOfCurrentFocus();
    const failed = new Set(failedPaths.map(path => path.split('.')[0]));
    // A verdict that failed is never held; the other valid fields are.
    const sentVerdict = failed.has('verdict') ? undefined : raw.verdict ?? held?.verdict;
    const verdict = sentVerdict === 'analyze' || sentVerdict === 'passthrough' ? sentVerdict : undefined;
    // A failed angle is not held; the angles that passed are.
    const sections = extractRawSectionAngles(raw).filter(section => !failed.has(sectionField(section.angle)));
    const summary = !failed.has('summary') && typeof raw.summary === 'string' ? raw.summary.trim() : '';
    // A list that failed is not held, so it replaces no held decision either.
    const passed: Partial<HopFindingKept> = Object.fromEntries(HELD_CARRIED_FIELDS
      .filter(field => !failed.has(field) && raw[field] != null).map(field => [field, structuredClone(raw[field])]));
    const draft: HopFindingHeld = {
      ...passed,
      ...this.carriedFields(passed),
      focus_node_id: focus,
      verdict,
      sections: held ? RepairDraftStore.mergeByKey(held.sections, sections, section => section.angle ?? '') : sections,
      summary: summary || (held?.summary ?? ''),
    };
    const restored = HELD_CARRIED_FIELDS.filter(field => draft[field] !== undefined && !failed.has(field));
    if (draft.sections.length === 0 && !draft.summary.trim() && restored.length === 0) return null;
    this.holdFinding(draft, [...failed]);
    return { sections: draft.sections.map(section => section.angle), summary: draft.summary.trim().length > 0, fields: restored,
      failed: this.heldFindingDraft.getAuthorization()?.failed ?? [] };
  }

  /** The fields the current hop's served `submit_findings` schema holds on retry. */
  private get heldSchemaFields(): readonly string[] {
    const angles = this.classification ? CLASSIFICATION_KEPT_ANGLES[this.classification] : CLASSIFICATION_KEPT_ANGLES.both;
    return ['verdict', ...angles.map(sectionField), 'summary', ...HELD_CARRIED_FIELDS.filter(field => field !== 'column_flow' || this.currentAnalysisMode === 'ct')];
  }

  /**
   * Holds repair content under the exact dispatched contract that authorized it. `failed` keeps the
   * schema fields once each: a field named by several paths counts once, an unknown key is no
   * field a retry resends. A draft that holds no summary fails `summary`: the retry sends it.
   */
  private holdFinding(finding: Omit<HopFindingHeld, 'focus_node_id'>, failed: readonly string[]): void {
    if (!this.currentFocusNodeId) return;
    this.heldFindingDraft.hold({ ...structuredClone(finding), focus_node_id: this.currentFocusNodeId }, {
      failed: this.heldSchemaFields.filter(field => failed.includes(field) || (field === 'summary' && !finding.summary.trim())),
      focusId: this.currentFocusNodeId,
      hop: this.hopCount,
      mode: this.currentAnalysisMode,
    });
  }

  /** The parts a draft already held for the current focus restores, unchanged; `null` if none. */
  private heldPartsOfCurrentFocus(): HeldSubmissionParts | null {
    const held = this.heldFindingFocus === null ? null : this.heldFindingDraft.get();
    if (held === null) return null;
    const failed = this.heldFindingDraft.getAuthorization()?.failed ?? [];
    return {
      sections: held.sections.map(section => section.angle),
      summary: held.summary.trim().length > 0,
      fields: HELD_CARRIED_FIELDS.filter(field => held[field] !== undefined && !failed.includes(field)),
      failed,
    };
  }

  /** Read-only typed task ledger used by prompts and diagnostics. */
  public get investigationTasks(): ReadonlyArray<InvestigationTask> {
    return this.taskLedger.investigationTasks;
  }

  /**
   * Applies the mode's task shape to common task fields: the single home of the CT/BB fork (CT:
   * `column_lineage` with tracked columns; BB: plain kind, no column state).
   *
   * @param preferredColumns - Columns this task tracks; empty creates an object task.
   */
  private taskInputFor(
    common: Omit<InvestigationTaskInput, 'kind' | 'activeColumns' | 'returnTargets'>,
    bbKind: 'root' | 'analytical',
    preferredColumns: readonly string[] | undefined,
    returnTargets?: readonly ScalarReturnTarget[],
    sourceRefs?: readonly ScalarReturnTarget[],
  ): InvestigationTaskInput {
    if (!this.tracer || !preferredColumns?.length) return { ...common, kind: bbKind };
    const columns = preferredColumns;
    return { ...common, kind: 'column_lineage', activeColumns: [...columns] as [string, ...string[]],
      ...(returnTargets?.length ? { returnTargets: returnTargets.map(target => ({ ...target })) } : {}),
      ...(sourceRefs?.length ? { sourceRefs: sourceRefs.map(ref => ({ ...ref })) } : {}),
    };
  }

  /** Completes executable tasks. */
  private completeTasks(taskIds: ReadonlyArray<string>): void {
    for (const taskId of taskIds) this.taskLedger.setTaskStatus(taskId, 'resolved', this.hopCount);
  }

  /**
   * Records a node's lifecycle state (analyzed, passed through, pruned); `DetailSlot` stays the
   * text bucket only. A stronger terminal state replaces a weaker one, so an analyzed node is never
   * downgraded by a pass-through observation.
   */
  private markNodeState(
    nodeId: string,
    action: SmNodeAction,
    source: SmNodeStateSource,
    reason: SmNodeStateReason,
    meta: { columns?: string[]; viaNodeId?: string; atHop?: number } = {},
  ): void {
    const id = resolveModelNodeId(nodeId, this.nodeMap, this.model.identifierCaseSensitive) ?? this.identifierKey(nodeId);
    if (!this.nodeMap.has(id)) return;

    const rank = (a: SmNodeAction): number => {
      if (a === 'prune') return 3;
      if (a === 'analyze') return 2;
      return 1;
    };
    const existing = this.nodeStates.get(id);
    const mergedColumns = Array.from(new Set([...(existing?.columns ?? []), ...(meta.columns ?? [])]));
    if (existing && rank(existing.action) > rank(action)) {
      this.nodeStates.set(id, {
        ...existing,
        columns: mergedColumns.length > 0 ? mergedColumns : existing.columns,
      });
      return;
    }

    this.nodeStates.set(id, {
      nodeId: id,
      action,
      source,
      reason,
      ...(mergedColumns.length > 0 ? { columns: mergedColumns } : {}),
      ...(meta.viaNodeId ? { viaNodeId: meta.viaNodeId } : existing?.viaNodeId ? { viaNodeId: existing.viaNodeId } : {}),
      ...(typeof meta.atHop === 'number' ? { atHop: meta.atHop } : existing?.atHop !== undefined ? { atHop: existing.atHop } : {}),
    });
  }

  /**
   * Whether `carrierId` is an already passed-through node whose walk in the traversal direction
   * leads to `focusId` (the non-bodied carrier contracted into this focus). Mirrors the contraction
   * walk in {@link enqueueHop}, so a prune of it from this focus is a no-op.
   */
  private isCarrierInto(carrierId: string, focusId: string): boolean {
    return this.nodeStates.get(carrierId)?.action === 'passthrough' && (!this.tracer || this.hasColumn(carrierId))
      && this.objectRouteNeighbors(carrierId).includes(focusId);
  }

  /** Per-hop diagnostic snapshot for structured logging and AI-visible fields — safe to log. */
  public getHopDiagnostics(): DiagnosticsSnapshot {
    const focusId = this.currentFocusNodeId ?? '';
    const focus = this.nodeMap.get(focusId);
    return {
      hop: this.hopCount,
      focus: focusId,
      schema: focus?.schema ?? '',
      depth: this.depthFromOrigin.get(focusId) ?? 0,
      depthBudget: this.depthBudget,
      depthEnforcement: this.depthEnforcement,
      verdict: this.lastHopVerdict,
      detailChars: this.lastHopDetailChars,
      summaryChars: this.lastHopSummaryChars,
      archiveChars: this.archiveChars,
      routedNew: this.lastRoutedNew,
      routedRejected: this.lastRoutedRejected,
      agendaRemaining: this._agenda.length,
      tally: { ...this.memory.getVerdictCounts(), prune: this.pruneStateCount() },
      scopeExpansions: this.budgetExpansions.length,
      allowedSchemaCount: this.sessionAllowedSchemas.size,
      ...(this.tracer ? {
        columnEdgeCount: this.tracer.edges.length,
        activeColumnCount: this.tracer.activeColumns.length,
        columnFlowEntries: this.lastHopColumnFlowEntries,
      } : {}),
    };
  }

  /**
   * Questions carried on the dequeued {@link AgendaEntry} of the hop in flight, set at dispatch in
   * {@link getHopContext}, never from the most recent commit. Read by the worker message and
   * {@link toJSON}.
   */
  public get pendingLineageQuestions(): string[] {
    return this._pendingLineageQuestions;
  }

  /**
   * Every captured detail slot in insertion order, callable mid-exploration (telemetry/eval). One
   * slot per node that produced at least one `submit_findings.sections[]` entry.
   */
  public getDetailSlots(): DetailSlot[] {
    return this.memory.getResult().detail_slots;
  }

  public get status(): SmStatus {
    return this._status;
  }

  /** User-facing reason for an `error` status from a live engine invariant; `null` otherwise. */
  public get errorReason(): string | null {
    return this._status === 'error' ? this._errorReason : null;
  }

  public get columnAspect(): ColumnAspect | null {
    return this.tracer?.state ?? null;
  }

  /**
   * CT target entries that resolve to loaded-model node ids: object references, never columns. An
   * object id adopted as a tracked column would lock an unwinnable CT session (every real column is
   * rejected `out_col_not_on_node`). Exact: {@link resolveModelNodeId} matches only
   * schema-qualified two-part spellings.
   */
  private nodeRefColumnTargets(columns: readonly string[]): string[] {
    return columns.filter((column) => resolveModelNodeId(column, this.nodeMap, this.model.identifierCaseSensitive) !== null);
  }

  /**
   * Matches requested CT column strings against a node's declared columns (case/bracket-insensitive
   * exact name or dotted suffix). A node with no column metadata accepts every entry as a bare,
   * deduped name (procedures/functions may write columns elsewhere) and `unmatched` stays empty.
   * `unmatched` is filled only when the node declares columns and an entry matches none: the signal
   * a fresh CT origin uses to reject a foreign column instead of dropping it.
   */
  private matchColumnsToNode(nodeId: string, columns: string[]): { resolved: string[]; unmatched: string[] } {
    const nodeColumns = getNodeColumns(nodeId, this.nodeMap, this.store ?? undefined) ?? [];
    if (nodeColumns.length === 0) {
      const bare: string[] = [];
      const seen = new Set<string>();
      for (const requested of columns) {
        const name = stripBrackets(splitSqlName(requested).pop() ?? requested).trim();
        const key = this.columnKey(name);
        if (name.length === 0 || seen.has(key)) continue;
        seen.add(key);
        bare.push(name);
      }
      return { resolved: bare, unmatched: [] };
    }
    return matchDeclaredColumns(columns, nodeColumns.map(column => column.name), this.model.identifierCaseSensitive);
  }

  /**
   * Bounds CT active columns to the focus node's declared columns when it has a column surface, for
   * mid-trace narrowing only. Never for validating a fresh CT origin: that needs
   * {@link matchColumnsToNode}'s `unmatched` list, since silently dropping a foreign column here
   * would repeat the defect it avoids at the boundary.
   */
  private resolveActiveColumnsForNode(nodeId: string, columns?: string[]): string[] | undefined {
    if (!columns) return undefined;
    if (columns.length === 0) return [];
    return this.matchColumnsToNode(nodeId, columns).resolved;
  }

  /**
   * The requested output columns on the origin, resolved to its declared names: the roots every
   * committed column edge must attach to.
   */
  private columnRoots(): Array<{ node: string; col: string }> {
    const origin = this.originNodeId;
    return origin && this.tracer ? this.matchColumnsToNode(origin, this.tracer.targetColumns).resolved.map(col => ({ node: origin, col })) : [];
  }

  /** The approved column-closure direction of the session: one traversal direction, or both. */
  private columnClosureDirection(): 'upstream' | 'downstream' | 'both' {
    const direction = this.effectiveDirection();
    return direction === 'bidirectional' ? 'both' : direction;
  }

  /**
   * The qualified (node, column) identities a column task continues from. A non-root task carries
   * its own `sourceRefs` or scalar `returnTargets`; the root task is anchored on the origin and its
   * requested columns. Nothing is recovered from ancestry, historical edges or a column name that
   * merely exists on a node.
   *
   * @returns The endpoints, `[]` for an object task, or `null` for a column task that carries none:
   *   an engine invariant violation that stops the dispatch.
   */
  private qualifiedTaskRefs(task: InvestigationTask): Array<{ node: string; col: string }> | null {
    if (task.kind !== 'column_lineage') return [];
    if (task.sourceRefs?.length) return task.sourceRefs.map(ref => ({ ...ref }));
    if (task.returnTargets?.length) return task.returnTargets.map(target => ({ ...target }));
    if (task.source === 'mission' && !task.parentTaskId && task.nodeId === this.originNodeId) {
      const requested = new Set(task.activeColumns.map(col => this.columnKey(col)));
      return this.columnRoots().filter(root => requested.has(this.columnKey(root.col)));
    }
    return null;
  }

  /**
   * The qualified tracked-column identities this hop received, read only from its current tasks
   * ({@link qualifiedTaskRefs}); dispatch refuses a task without them.
   *
   * @param traversalSide - Restricts the result to tasks arriving on that routing leg.
   */
  private incomingColumnRefs(traversalSide?: 'upstream' | 'downstream'): Array<{ node: string; col: string }> {
    if (!this.tracer || !this.currentFocusNodeId) return [];
    const refs = new Map<string, { node: string; col: string }>();
    for (const task of this.getCurrentTasks()) {
      if (task.kind !== 'column_lineage' || traversalSide && task.traversalSide !== traversalSide) continue;
      for (const ref of this.qualifiedTaskRefs(task) ?? []) refs.set(`${ref.node}|${this.columnKey(ref.col)}`, ref);
    }
    return [...refs.values()];
  }

  /** Uses an arriving column task's side before the session's default direction. */
  private columnTraceDirection(): 'upstream' | 'downstream' {
    const arrivingSides = this.arrivingSides();
    const [arrivingSide] = arrivingSides;
    if (arrivingSides.size === 1 && arrivingSide !== undefined) return arrivingSide;
    return this.effectiveDirection() === 'downstream' ? 'downstream' : 'upstream';
  }

  /**
   * Collapses `this._direction` plus a depth side of exactly `0` into the traversal direction
   * approved for later hop growth. Only narrows a `'bidirectional'` session; a `0` side permanently
   * excludes that direction. Both sides `0` is rejected at the Zod boundary before `init()`.
   */
  private effectiveDirection(): 'upstream' | 'downstream' | 'bidirectional' {
    if (this._direction !== 'bidirectional') return this._direction;
    return directionFromDepth(this.currentDepthIntent);
  }

  /**
   * Directed distance from the origin to `targetId` and the side it lies on; `null` when no
   * directed path exists (callers fall back to a hop-relative estimate). Directed, because an
   * undirected path can route around a shared sink (an audit table every procedure writes to) and
   * report a node nearer than it is.
   */
  private directedDepthFromOrigin(targetId: string): { depth: number; side: 'upstream' | 'downstream' } | null {
    if (!this.originNodeId) return null;
    if (targetId === this.originNodeId) return { depth: 0, side: 'downstream' };
    const sides = this.directedDepthsFor(targetId);
    if (!sides) return null;
    const { upstream, downstream } = sides;
    if (upstream !== undefined && (downstream === undefined || upstream <= downstream)) {
      return { depth: upstream, side: 'upstream' };
    }
    return downstream !== undefined ? { depth: downstream, side: 'downstream' } : null;
  }

  /** Per-side directed distances from the origin to `targetId`, or `undefined` when unreachable. */
  private directedDepthsFor(targetId: string): { upstream?: number; downstream?: number } | undefined {
    if (!this.originNodeId) return undefined;
    this.ensureDirectedDepths();
    return this.directedDepths.get(targetId);
  }

  /**
   * Fills {@link directedDepths} with one walk per side unless the current seed already did, so a
   * border costs one walk per scope seed, not per candidate. Breadth-first order makes the first
   * depth recorded the shortest. The walk stops at objects the exclusion border refuses, as the
   * scope seed does ({@link computeBfsScope}), so no distance follows a path the scope does not
   * hold.
   */
  private ensureDirectedDepths(): void {
    if (this.directedDepthsFilled || !this.originNodeId) return;
    this.directedDepthsFilled = true;
    const origin = this.originNodeId;
    for (const [mode, side] of [['inbound', 'upstream'], ['outbound', 'downstream']] as const) {
      bfsFromNode(this.graph, origin, (key, _attr, depth) => {
        const node = key === origin ? undefined : this.nodeMap.get(key);
        if (node && this.checkBorder(key, node, 'seed_bfs').kind !== 'in_border') return true;
        const entry = this.directedDepths.get(key);
        if (!entry) this.directedDepths.set(key, { [side]: depth });
        else if (entry[side] === undefined) entry[side] = depth;
        return false;
      }, { mode });
    }
  }

  /**
   * Whether admitting `targetId` would cross a depth border the user fixed. Only under `'strict'`
   * enforcement. A node is inside the border when either side's distance fits that side's own
   * ceiling (judging by the other side would refuse requested work); a breach reports the smallest
   * resolved distance.
   *
   * @param fallbackDepth - Hop-relative depth to judge by when no directed path resolves.
   */
  private depthBorderBreach(targetId: string, fallbackDepth: number | undefined, leg?: 'upstream' | 'downstream'): number | null {
    if (this.depthEnforcement !== 'strict') return null;
    const sides = this.directedDepthsFor(targetId);
    const resolved: number[] = [];
    for (const side of leg ? [leg] : ['upstream', 'downstream'] as const) {
      const depth = sides?.[side];
      if (depth === undefined) continue;
      if (depth <= this.depthLimits[side]) return null;
      resolved.push(depth);
    }
    if (resolved.length > 0) return Math.min(...resolved);
    if (fallbackDepth === undefined) return null;
    const limit = Math.min(this.depthLimits.upstream, this.depthLimits.downstream);
    return fallbackDepth > limit ? fallbackDepth : null;
  }

  /**
   * Whether a route target is reachable from the origin within the approved direction.
   * `'bidirectional'` is the upstream closure plus the downstream closure, never the undirected
   * walk: a node reached only sideways through a shared consumer is not approved. Shares
   * {@link directedDepthsFor} with {@link depthBorderBreach} so both axes agree.
   */
  private isReachableInApprovedDirection(targetId: string): boolean {
    const direction = this.effectiveDirection();
    if (!this.originNodeId) return true;
    if (targetId === this.originNodeId) return true;
    const depths = this.directedDepthsFor(targetId);
    return direction === 'bidirectional' ? depths !== undefined : depths?.[direction] !== undefined;
  }

  /**
   * The single scope-border test for one write path. Axes are selected by `purpose`
   * ({@link BorderPurpose}) and run in fixed order (exclusions, then direction). The schema axis is
   * tested last among exclusions, so `excluded` names `schema` only when no user-authored type or
   * node-id exclusion also holds the node.
   */
  private checkBorder(nodeId: string, node: LineageNode, purpose: BorderPurpose): BorderVerdict {
    const checkDirection = purpose === 'route' || purpose === 'contraction';

    if (this.excludedTypes.has(node.type.toLowerCase())) return { kind: 'excluded', axis: 'type' };
    if (this.excludedNodeIds.has(this.identifierKey(nodeId))) return { kind: 'excluded', axis: 'node_id' };
    if (this.excludedSchemas.has(this.identifierKey(node.schema))) return { kind: 'excluded', axis: 'schema' };
    if (checkDirection && !this.isReachableInApprovedDirection(nodeId)) return { kind: 'out_of_direction' };
    return { kind: 'in_border' };
  }

  /**
   * Whether the router would admit a route to `nodeId` now: border and depth. {@link checkBorder}
   * owns only the border axis; a candidate inside it but past a fixed depth ceiling is not
   * admitted. Single statement of both axes so the route path and {@link requiredNeighborIds}
   * cannot drift.
   *
   * @param focusId - Hop the route is issued from; supplies the hop-relative depth fallback.
   */
  private admitsRoute(nodeId: string, node: LineageNode, focusId: string): RouteAdmission {
    let border = this.checkBorder(nodeId, node, 'route');
    if (border.kind === 'in_border' && this.crossesObjectLeg(focusId, nodeId)) border = { kind: 'out_of_direction' };
    let candidateDepth = this.depthFromOrigin.get(nodeId) ?? this.directedDepthFromOrigin(nodeId)?.depth;
    if (candidateDepth === undefined) {
      candidateDepth = (this.depthFromOrigin.get(focusId) ?? 0) + 1;
    }
    // A focus on one leg routes only along it: the depth a node has on the other side is no route
    // from here.
    const leg = this.objectRouteDirection(focusId);
    const depthBreach = this.depthBorderBreach(nodeId, candidateDepth, leg === 'upstream' || leg === 'downstream' ? leg : undefined);
    return {
      border,
      depthBreach,
      admitted: border.kind === 'in_border' && depthBreach === null,
    };
  }

  /**
   * The route admission of an object the approved scope does not hold by membership, or `null`
   * when it is inside: the focus, the scope on the focus's side of the origin, visited nodes and
   * the unexcluded tables the origin writes (a procedure origin's columns live there) are inside;
   * any other object must pass {@link admitsRoute}. Single statement of the inside-set for the
   * `column_flow` validator ({@link columnRefsOutOfScope}) and the served `in_approved_scope` flag.
   *
   * @param originWrites - {@link writtenCarrierIds} of the origin, computed once by the caller.
   */
  private outsideAdmission(id: string, node: LineageNode, focusId: string, originWrites: ReadonlySet<string>): RouteAdmission | null {
    if (id === focusId || this.visited.has(id) || (this.scopeNodeIds.has(id) && !this.crossesObjectLeg(focusId, id))
      || (originWrites.has(id) && this.checkBorder(id, node, 'follow_up').kind === 'in_border')) return null;
    return this.admitsRoute(id, node, focusId);
  }

  /** The tables the origin writes; empty before init. */
  private originWrittenCarrierIds(): Set<string> {
    return this.originNodeId ? this.writtenCarrierIds(this.originNodeId) : new Set<string>();
  }

  /**
   * Each `column_flow` object (`upstream_columns[].node`, `writes_to.node`) outside the
   * approved scope ({@link outsideAdmission}), as a fatal `column_out_of_scope`; the refusal names
   * the cause. A reference `prior` already refuses keeps its own refusal; every other reference is
   * still checked.
   */
  private columnRefsOutOfScope(focusId: string, finding: Pick<HopFindingKept, 'column_flow'>, prior: readonly InvalidRoute[], callIndexes: readonly number[]): InvalidRoute[] {
    const refused = new Set(prior.map(route => /^column_flow\.\d+\.(upstream_columns\.\d+|writes_to)/.exec(route.path ?? '')?.[0]));
    const originWrites = this.originWrittenCarrierIds();
    const refs = (finding.column_flow ?? []).flatMap((entry, position) => {
      const index = callIndexes[position] ?? position;
      return [
        ...entry.upstream_columns.map((ref, refIndex) => ({ node: ref.node, at: `column_flow.${index}.upstream_columns.${refIndex}` })),
        ...(entry.writes_to ? [{ node: entry.writes_to.node, at: `column_flow.${index}.writes_to` }] : []),
      ];
    }).filter(ref => !refused.has(ref.at));
    return refs.flatMap(({ node: raw, at }) => {
      const id = resolveModelNodeId(raw, this.nodeMap, this.model.identifierCaseSensitive);
      const node = id ? this.nodeMap.get(id) : undefined;
      if (!id || !node) return [];
      if (this.outsideAdmission(id, node, focusId, originWrites)?.admitted !== false) return [];
      return [routeFault({ kind: 'column_out_of_scope', id, path: `${at}.node`, variant: this.outsideLimit(id, focusId), facts: { id } })];
    });
  }

  public get scopeSize(): number {
    return this.scopeNodeIds.size;
  }

  /** Gets the count of bodied (view/proc/function) nodes in scope — the true hop denominator. */
  public get bodiedScopeSize(): number {
    return this._bodiedScopeSize;
  }

  /** The chat counter `Hop x/y` ({@link HopProgress}). */
  public get hopProgress(): HopProgress {
    return { current: this.hopCount, open: this._agenda.length, total: this.expectedTotal(), ...this.lastHopDelta };
  }

  /** The hops the walk will take; never below the hop in flight plus the queue. */
  private expectedTotal(): number {
    return Math.max(this._totalNodes, this.hopCount + this._agenda.length);
  }

  /**
   * Called as a hop is dispatched: the hop in flight reports what the previous one moved in the
   * total, its own prunes and every other rise as adds.
   */
  private openHopReport(): void {
    const total = this.expectedTotal();
    const pruned = this.hopStart ? this.planHopsPruned - this.hopStart.pruned : 0;
    this.lastHopDelta = { pruned, added: this.hopStart ? Math.max(0, total - this.hopStart.total + pruned) : 0 };
    this.hopStart = { pruned: this.planHopsPruned, total };
  }

  /** Nodes in the `prune` state: the AI's prunes and the cuts that follow them. */
  private pruneStateCount(): number {
    let pruned = 0;
    for (const s of this.nodeStates.values()) if (s.action === 'prune') pruned++;
    return pruned;
  }

  /**
   * Origin id from the latest {@link init}; lets the refine path re-init without re-asking the AI.
   */
  public get currentOrigin(): string | null {
    return this.initSnapshot?.origin ?? null;
  }

  /** Direction captured at {@link init}. */
  public get currentDirection(): 'upstream' | 'downstream' | 'bidirectional' {
    return this._direction;
  }

  /** Fallback depth verdict for a {@link currentDepthIntent} read before {@link init} ever ran. */
  private static readonly UNSET_DEPTH_INTENT: DepthIntent = Object.freeze({
    upstream: { levels: 'all' as const, exactness: 'approximate' as const },
    downstream: { levels: 'all' as const, exactness: 'approximate' as const },
  });

  /** Depth verdict captured at {@link init}, verbatim. */
  public get currentDepthIntent(): DepthIntent {
    return this.initSnapshot?.depthIntent ?? NavigationEngine.UNSET_DEPTH_INTENT;
  }

  /** Mission brief captured at {@link init}. */
  private get currentMissionBrief(): string | null {
    return this.initSnapshot?.mission_brief ?? null;
  }

  /** Target columns captured at {@link init} (null when no column-trace aspect). */
  public get currentTargetColumns(): string[] | null {
    return this.initSnapshot?.analysisMode === 'ct' ? this.initSnapshot.targetColumns : null;
  }

  /**
   * Column facts that narrow this hop's served `column_flow`: the tracked columns an upstream
   * trace, or a procedure without an in-scope destination, accepts as `out_col`, and whether the
   * focus is a procedure (the only node that may name a `writes_to` target). Eligible function
   * neighbors narrow caller-context questions; stored column metadata narrows the admissible
   * `upstream_columns` sources, and the approved scope ({@link outsideAdmission}) the served
   * `upstream_columns` and `writes_to` objects.
   */
  public get hopSubmitColumns(): SubmitFindingsHopColumns {
    const focus = this.currentFocusNodeId ? this.nodeMap.get(this.currentFocusNodeId) : undefined;
    const active = this.tracer?.activeColumns.filter(Boolean) ?? [];
    const sources = focus && this.graph.hasNode(focus.id) ? this.columnSourceNodeIds(focus.id) : [];
    const originWrites = this.originWrittenCarrierIds();
    const outOfScope = focus ? sources.filter(id => this.outsideAdmission(id, this.nodeMap.get(id)!, focus.id, originWrites)?.admitted === false) : [];
    const written = focus?.type === 'procedure' ? this.writtenCarrierIds(focus.id) : null;
    const writesTo = written && sources.filter(id => written.has(id) && !outOfScope.includes(id));
    const upstreamOnly = this.columnTraceDirection() === 'upstream' && !this.getCurrentTasks().some(task => task.kind === 'column_lineage' && task.traversalSide === 'downstream');
    return {
      // Without an in-scope destination a procedure records only the received columns it reads.
      outCols: (upstreamOnly || writesTo?.length === 0) && active.length > 0
        ? this.resolveActiveColumnsForNode(focus?.id ?? '', active) ?? [...active] : null,
      writesTo: focus?.type === 'procedure',
      callerContextNodeIds: focus && this.graph.hasNode(focus.id) && getNodeDdl(focus.id, this.nodeMap, this.store ?? undefined)
        ? this.graph.neighbors(focus.id).filter(id => this.isOpenRoutable(focus.id, id)
          && this.getCurrentTasks().some(task => task.kind === 'column_lineage' && task.nodeId === focus.id
            && task.activeColumns.some(col => resolveFunctionCallerTarget(id, { node: focus.id, col }, this.nodeMap, this.model, this.store)))).sort()
        : [],
      columnSourceNodeIds: sources,
      outOfScopeNodeIds: outOfScope,
      ...(writesTo ? { writesToNodeIds: writesTo } : {}),
      ...(this.currentReturnTargets().length ? { returnTargets: this.currentReturnTargets() } : {}),
    };
  }

  /**
   * Object-graph ids an `upstream_columns` contributor may name at one hop: the focus's neighbors
   * except procedures that only read the focus, plus the read suppliers of its scalar callers.
   * Both source eligibility and contributor admission use this set.
   */
  private columnContributorIds(focusId: string): Set<string> {
    const callers = uniqueScalarReturnTargets([
      ...this.currentReturnTargets(),
      ...this.getCurrentTasks().flatMap(task => task.callerContext ? [{ node: task.callerContext.node, col: task.callerContext.col }] : []),
    ], this.model.identifierCaseSensitive).map(target => target.node);
    const candidates = new Set(this.graph.hasNode(focusId) ? this.graph.neighbors(focusId) : []);
    const focus = this.nodeMap.get(focusId);
    if (focus && candidates.size > 0) {
      const readers = new Set<string>();
      const otherConnections = new Set(this.graph.inNeighbors(focusId));
      for (const edge of this.model.edges) {
        if (edge.source !== focusId || this.nodeMap.get(edge.target)?.type !== 'procedure') continue;
        const connections = edgeApiType(edge, focus.type) === 'read' ? readers : otherConnections;
        connections.add(edge.target);
      }
      for (const reader of readers) {
        if (!otherConnections.has(reader)) candidates.delete(reader);
      }
    }
    for (const caller of callers) {
      if (this.graph.hasNode(caller)) for (const supplier of this.graph.inNeighbors(caller)) candidates.add(supplier);
    }
    return candidates;
  }

  /**
   * The `upstream_columns` source ids of one hop: {@link columnContributorIds} not already pruned,
   * without a function that declares no columns where the focus can ask it through caller context,
   * which needs a focus with columns and a function that did not hand its value down to this hop.
   */
  private columnSourceNodeIds(focusId: string): string[] {
    const callerContext = !!getNodeColumns(focusId, this.nodeMap, this.store ?? undefined)?.length;
    const handedDown = new Set(this.getCurrentTasks().flatMap(task => (
      task.kind === 'column_lineage' && task.traversalSide === 'downstream' ? task.sourceRefs ?? [] : [])).map(ref => ref.node));
    return [...this.columnContributorIds(focusId)].filter(id => {
      const node = this.nodeMap.get(id);
      if (!node || this.removedSet.has(id)) return false;
      return node.type !== 'function' || (id !== focusId && (!callerContext || handedDown.has(id)))
        || (getNodeColumns(id, this.nodeMap, this.store ?? undefined)?.length ?? 0) > 0;
    }).sort();
  }

  /** Qualified destinations carried by the active task ledger, without column-name collapse. */
  private currentReturnTargets(): ScalarReturnTarget[] {
    return uniqueScalarReturnTargets(this.getCurrentTasks().flatMap(task => task.kind === 'column_lineage' ? task.returnTargets ?? [] : []), this.model.identifierCaseSensitive);
  }

  /** Context evidence for the declared scalar return task, supplied only at its function hop. */
  private scalarReturnContext(): Pick<HopContext, 'caller_output_targets' | 'caller_objects' | 'caller_requested_outputs'> {
    const targets = this.currentReturnTargets();
    const declared = uniqueScalarReturnTargets(this.getCurrentTasks().flatMap(task => task.callerContext ? [{ node: task.callerContext.node, col: task.callerContext.col }] : []), this.model.identifierCaseSensitive);
    const callers = uniqueScalarReturnTargets([...targets, ...declared], this.model.identifierCaseSensitive);
    if (!callers.length) return {};
    return {
      ...(targets.length ? { caller_output_targets: targets } : {}),
      ...(declared.length ? { caller_requested_outputs: declared } : {}),
      caller_objects: [...new Set(callers.map(target => target.node))].map(node => ({ node, ddl: getNodeDdl(node, this.nodeMap, this.store ?? undefined) ?? '' })),
    };
  }

  /** Checks an authored caller context against its task, directed route and exact SQL snapshot. */
  private validFunctionCallerContext(functionId: string, context: FunctionCallerContext): boolean {
    const parent = this.taskLedger.getTask(context.callerTaskId);
    const target = resolveFunctionCallerTarget(functionId, context, this.nodeMap, this.model, this.store);
    const ddl = getNodeDdl(context.node, this.nodeMap, this.store ?? undefined);
    return !!target && !!ddl && !!parent && parent.kind === 'column_lineage'
      && parent.nodeId === target.node && parent.activeColumns.some(col => this.columnKey(col) === this.columnKey(target.col))
      && this.scopeNodeIds.has(target.node) && !this.removedSet.has(target.node)
      && sha256(ddl) === context.ddlHash;
  }

  /** Compiler declarations and task-anchored investigations are separate scalar authorizations. */
  private resolveReturnTarget(functionId: string, target: ScalarReturnTarget, taskIds?: readonly string[]): ScalarReturnTarget | null {
    const compiled = resolveScalarReturnTarget(functionId, target, this.nodeMap, this.store, this.model.identifierCaseSensitive);
    if (compiled) return compiled;
    if (getNodeColumns(functionId, this.nodeMap, this.store ?? undefined)?.length) return null;
    const tasks = taskIds ? taskIds.flatMap(id => this.taskLedger.getTask(id) ?? []) : this.taskLedger.investigationTasks;
    const declared = tasks.some(task => task.nodeId === functionId && task.kind === 'column_lineage' && task.callerContext
      && task.parentTaskId === task.callerContext.callerTaskId
      && task.returnTargets?.some(expected => expected.node === target.node && this.columnKey(expected.col) === this.columnKey(target.col))
      && task.callerContext.node === target.node && this.columnKey(task.callerContext.col) === this.columnKey(target.col)
      && this.validFunctionCallerContext(functionId, task.callerContext));
    return declared ? resolveFunctionCallerTarget(functionId, target, this.nodeMap, this.model, this.store) : null;
  }

  /** Explicit analysis mode captured at {@link init}. */
  public get currentAnalysisMode(): 'bb' | 'ct' {
    return this.tracer ? 'ct' : 'bb';
  }

  /**
   * One-shot snapshot of the proposed scope for the `confirm_sm_start` gate detail; the gate's
   * "Scope: N" line and the rendered tree both read it so they never diverge.
   * `ambiguousObjectNames` comes from the full {@link nodeMap}, so a name is flagged even when only
   * one colliding schema is in scope.
   *
   * @param namesPerType - Names listed per (schema,type) pair; all by default.
   */
  public getScopeSummary(namesPerType = Number.POSITIVE_INFINITY): ScopeSummary {
    const bySchema: Record<string, { hops: number; scope: number; byType: Record<string, ScopeSummaryLeaf> }> = {};
    let hopCount = 0;

    for (const id of this.scopeNodeIds) {
      const n = this.nodeMap.get(id);
      if (!n) continue;
      const schema = n.schema;
      const type = n.type ?? 'external';
      const isBodied = SCRIPT_TYPES.has(n.type);
      if (isBodied) hopCount++;

      if (!bySchema[schema]) bySchema[schema] = { hops: 0, scope: 0, byType: {} };
      const schemaEntry = bySchema[schema];
      schemaEntry.scope++;
      if (isBodied) schemaEntry.hops++;
      if (!schemaEntry.byType[type]) {
        schemaEntry.byType[type] = { hops: 0, scope: 0, nodeNames: [], omitted: 0 };
      }
      const leaf = schemaEntry.byType[type];
      leaf.scope++;
      if (isBodied) leaf.hops++;
      if (leaf.nodeNames.length < namesPerType) leaf.nodeNames.push(n.name);
      else leaf.omitted++;
    }

    for (const schemaEntry of Object.values(bySchema)) {
      for (const leaf of Object.values(schemaEntry.byType)) {
        leaf.nodeNames.sort((a, b) => a.localeCompare(b));
      }
    }

    const schemasByTypeName = new Map<string, Set<string>>();
    for (const n of this.nodeMap.values()) {
      const type = n.type ?? 'external';
      const key = `${type}\u0000${this.identifierKey(n.name)}`;
      const schemas = schemasByTypeName.get(key) ?? new Set<string>();
      schemas.add(this.identifierKey(n.schema));
      schemasByTypeName.set(key, schemas);
    }
    const ambiguousObjectNames: Record<string, string[]> = {};
    for (const [key, schemas] of schemasByTypeName) {
      if (schemas.size < 2) continue;
      const [type, lowerName] = key.split('\u0000');
      (ambiguousObjectNames[type] ??= []).push(lowerName);
    }

    const estimatedDdlChars = this.estimateScopeDdlChars();
    const originNode = this.originNodeId ? this.nodeMap.get(this.originNodeId) : undefined;
    const originLabel = originNode ? `${originNode.schema}.${originNode.name}` : (this.originNodeId ?? '');
    const canonicalNodeId = (id: string): string => {
      const key = resolveModelNodeId(id, this.nodeMap, this.model.identifierCaseSensitive) ?? id;
      const node = this.nodeMap.get(key);
      return node ? `${quoteIdentifier(node.schema)}.${quoteIdentifier(node.name)}` : key;
    };
    const schemaNames = new Map<string, string>();
    const selectedSchemas = new Map<string, string>();
    for (const n of this.nodeMap.values()) {
      const key = this.identifierKey(n.schema);
      const target = this.excludedSchemas.has(key) ? schemaNames : selectedSchemas;
      if (!target.has(key)) target.set(key, n.schema);
    }

    return {
      hopCount,
      identifierCaseSensitive: this.identifierCaseSensitive,
      scopeCount: this.scopeNodeIds.size,
      nodeIds: [...this.scopeNodeIds],
      origin: this.originNodeId ?? '',
      originLabel,
      missionBrief: this.currentMissionBrief ?? undefined,
      depth: this.depthBudget,
      depthIntent: this.currentDepthIntent,
      direction: this._direction,
      analysisMode: this.currentAnalysisMode,
      columnAspectActive: this.tracer !== null,
      targetColumns: this.tracer?.targetColumns,
      estimatedDdlChars,
      bySchema,
      ambiguousObjectNames,
      scopeNotes: this.memory.getScopeNotes(),
      classification: this.classification,
      activeFilters: {
        schemas: Array.from(this.excludedSchemas, key => schemaNames.get(key) ?? key).sort(),
        types: Array.from(this.excludedTypes).sort(),
        nodeIds: Array.from(this.excludedNodeIds, canonicalNodeId).sort(),
      },
      selectedSchemas: [...selectedSchemas.values()].sort((a, b) => a.localeCompare(b)),
      exclusions: this.excludedObjectsByCause(),
    };
  }

  /**
   * Groups every excluded object under the first GUI exclusion rule matching it, or under `named`
   * when none does. An object the schema or type filter already removes is left out, so each count
   * states what the rule removes from the selected schemas and types.
   */
  private excludedObjectsByCause(): ScopeExclusions {
    const group = (): ScopeExclusionGroup => ({ count: 0, byType: {} });
    const rules = this.guiExclusionRules.map(rule => ({ pattern: rule.pattern, ...group() }));
    const named = group();
    for (const id of this.excludedNodeIds) {
      const node = this.nodeMap.get(resolveModelNodeId(id, this.nodeMap, this.model.identifierCaseSensitive) ?? id);
      if (!node) continue;
      if (this.excludedSchemas.has(this.identifierKey(node.schema))) continue;
      if (node.type && this.excludedTypes.has(node.type.toLowerCase())) continue;
      const ruleIndex = this.guiExclusionRules.findIndex(rule => rule.matches(node));
      const target = ruleIndex >= 0 ? rules[ruleIndex] : named;
      target.count++;
      (target.byType[node.type ?? 'external'] ??= []).push({ schema: node.schema, name: node.name });
    }
    for (const entry of [...rules, named]) {
      for (const objects of Object.values(entry.byType)) {
        objects.sort((a, b) => a.name.localeCompare(b.name) || a.schema.localeCompare(b.schema));
      }
    }
    return { rules: rules.filter(rule => rule.count > 0), named };
  }

  /**
   * Applies the shared graph removal policy with this session's scope, visited nodes and legs.
   * A leg passes only the nodes inside its own depth border, as the agenda does.
   */
  private removalSupport(removedBefore: ReadonlySet<string>, removedAfter: ReadonlySet<string>): RemovalAnalysis {
    const sides = this.allowedNoteSides();
    const scope = [...this.scopeNodeIds];
    const legScopes = Object.fromEntries(sides.map(side =>
      [side, new Set(scope.filter(id => this.sidesInsideBorder(id, sides).includes(side)))]));
    return analyzeRemoval(this.graph, {
      originId: this.originNodeId ?? '', scope: this.scopeNodeIds, removedBefore, removedAfter,
      visited: this.visited, currentNodeId: this.currentFocusNodeId ?? undefined, sides, legScopes,
    });
  }

  /** The `allowed` sides whose depth border holds `nodeId`; the origin is on all of them. */
  private sidesInsideBorder(nodeId: string, allowed: ReadonlyArray<'upstream' | 'downstream'>): ReadonlyArray<'upstream' | 'downstream'> {
    return nodeId === this.originNodeId
      ? allowed
      : allowed.filter(side => (this.directedDepthsFor(nodeId)?.[side] ?? NaN) <= this.depthLimits[side]);
  }

  /**
   * Validates node ids as targets for neighbor-column inspection (`get_neighbor_columns`): only
   * direct neighbors of the focus inside the active BFS scope, so the tool is no backdoor to
   * out-of-scope exploration. Returns the invalid subset; empty iff all pass.
   */
  public validateNeighborIds(ids: string[]): string[] {
    const accepted = new Set(this.scopeNeighborIds());
    return ids.filter(id => {
      const canonical = resolveModelNodeId(id, this.nodeMap, this.identifierCaseSensitive);
      return !canonical || !accepted.has(canonical);
    });
  }

  /**
   * The direct neighbors of the current focus inside the active scope: the ids
   * {@link validateNeighborIds} accepts.
   */
  public scopeNeighborIds(): string[] {
    const focus = this.currentFocusNodeId;
    const neighborIndex = focus
      ? this.model.neighborIndex[focus]
        ?? (!this.identifierCaseSensitive ? this.model.neighborIndex[focus.toLowerCase()] : undefined)
      : undefined;
    if (!neighborIndex) return [];
    const resolved = [...neighborIndex.in, ...neighborIndex.out]
      .map(id => resolveModelNodeId(id, this.nodeMap, this.identifierCaseSensitive))
      .filter((id): id is string => id !== null && this.scopeNodeIds.has(id));
    return [...new Set(resolved)];
  }

  /** Structured tasks of the current focus node, rendered as the `<current_task>` block. */
  public getCurrentTasks(): ReadonlyArray<InvestigationTask> {
    if (!this.currentFocusNodeId) return [];
    return this.currentFocusTaskIds
      .map(taskId => this.taskLedger.getTask(taskId))
      .filter((task): task is InvestigationTask => task !== undefined);
  }

  /**
   * Whether the focus may prune itself: no committed column names it and every task reached it
   * through a table, the start table included.
   */
  public get canPruneCurrent(): boolean {
    const focusId = this.currentFocusNodeId;
    if (this._status !== 'awaiting_findings' || !focusId || focusId === this.originNodeId || this.hasColumn(focusId)) return false;
    return this.getCurrentTasks().every(task => task.passthroughFromNodeId);
  }

  /** Commits the active self-prune and its exclusive cut through the shared removal policy. */
  public pruneCurrent(): SubmitResult {
    const focusId = this.currentFocusNodeId;
    if (!focusId || !this.canPruneCurrent) {
      return makeRejection({ fault: { code: REJECTION_CODES.pruneCurrentRefused } });
    }
    const viaNodeId = this.getCurrentTasks().find(task => task.passthroughFromNodeId)?.passthroughFromNodeId;

    // A settled prune is final: the cut follows whatever the focus supported.
    const removal = this.removalSupport(this.removedSet, new Set([...this.removedSet, focusId]));
    this.beginHopCommit(0);
    this.lastHopDetailChars = 0;
    this.lastHopSummaryChars = 0;
    this.removedSet.add(focusId);
    this.markNodeState(focusId, 'prune', 'ai', 'submitted_prune', { viaNodeId, atHop: this.hopCount });
    this.lastHopVerdict = 'prune';
    this.completeTasks(this.currentFocusTaskIds);
    this.cutUnreachable(focusId, removal);
    // Settling another ballot must never route work on behalf of the pruned focus.
    this.currentFocusNodeId = null;
    this.finishHopCommit();
    this.log?.debug(`[Self-Prune] hop=${this.hopCount} id=${focusId} via=${viaNodeId}`);
    return { ok: true };
  }

  /** Current hop index for prompt builders (read-only alias of the protected `hopCount`). */
  public get currentHop(): number {
    return this.hopCount;
  }

  /**
   * Current focus node id exposed for prompt builders and the handlers; a submission commits to it.
   * `null` before the first hop.
   */
  public get currentFocus(): string | null {
    return this.currentFocusNodeId;
  }

  /**
   * Compressed discovery-summary memo from the post-approval round, or `null` when none was set.
   */
  public getDiscoverySummary(): string | null {
    return this._discoverySummary;
  }

  /**
   * Stores the discovery-handoff memo composed at proposal time, set verbatim at gate approval and
   * never recomposed. Empty or whitespace-only input becomes `null`.
   */
  public setDiscoverySummary(text: string): void {
    const trimmed = text.trim();
    this._discoverySummary = trimmed.length > 0 ? trimmed : null;
  }

  /** Sets up the navigation map to prepare for traversal. */
  public init(params: NavigationInitParams): { ok: true; scopeSize: number; agendaSize: number; scopeSchemas: string[] } | ToolRejection {
    const depthIntent: DepthIntent = params.depthIntent;
    if (bothSidesClosed(depthIntent.upstream, depthIntent.downstream)) {
      return makeRejection({ fault: { code: REJECTION_CODES.asymmetricDepthBothZero, path: ['depth'], typed: false } });
    }
    if (params.analysisMode === 'ct' && (!params.targetColumns || params.targetColumns.length === 0)) {
      return startFault(REJECTION_CODES.missingField, 'targetColumns', { variant: 'ct_columns' });
    }
    if (params.analysisMode === 'bb' && params.targetColumns !== undefined) {
      return startFault(REJECTION_CODES.ctFieldForbiddenInBb, 'targetColumns');
    }
    const wasRefine = this.initSnapshot !== null;
    const prevScopeSize = this.scopeNodeIds.size;

    const resolveId = (raw: string): string | null => resolveModelNodeId(raw, this.nodeMap, this.model.identifierCaseSensitive);
    const partition = (raws: string[]): { resolved: string[]; unresolved: string[] } => {
      const resolved: string[] = [];
      const unresolved: string[] = [];
      for (const raw of raws) {
        const id = resolveId(raw);
        if (id) resolved.push(id); else unresolved.push(raw);
      }
      return { resolved, unresolved };
    };
    const excludeIds = partition(params.excludeNodeIds ?? []);
    if (excludeIds.unresolved.length > 0) {
      this.log?.debug(`[NL] excludeNodeIds resolved=[${excludeIds.resolved.join(',')}] unresolved=[${excludeIds.unresolved.join(',')}]`);
      return makeRejection({
        code: REJECTION_CODES.unknownNodeIds,
        faults: [{ code: REJECTION_CODES.unknownNodeIds, path: ['excludeNodeIds'], typed: false }],
        detail: { unresolved_excludeNodeIds: excludeIds.unresolved },
      });
    }
    if (excludeIds.resolved.length > 0) {
      this.log?.debug(`[NL] excludeNodeIds resolved=[${trunc(excludeIds.resolved, LOG_TRUNC_LIST)}]`);
    }

    const resolvedOriginId = resolveModelNodeId(params.origin, this.nodeMap, this.model.identifierCaseSensitive);
    const originNode = resolvedOriginId ? this.nodeMap.get(resolvedOriginId) : null;
    if (!originNode) {
      return makeRejection({ fault: { code: REJECTION_CODES.originNotFound, path: ['origin'], typed: false } });
    }

    const analysisMode: 'bb' | 'ct' = params.analysisMode ?? ((params.targetColumns?.length ?? 0) > 0 ? 'ct' : 'bb');
    const requestedColumns = analysisMode === 'ct' ? params.targetColumns : undefined;
    let targetColumns: string[] = [];
    if (requestedColumns?.length) {
      const declaredNames = getNodeColumns(originNode.id, this.nodeMap, this.store ?? undefined)?.map(column => column.name) ?? [];
      if (declaredNames.length === 0 && originNode.type !== 'table' && originNode.type !== 'view') {
        return startFault(REJECTION_CODES.ctOriginType, 'origin');
      }
      const nodeRefs = this.nodeRefColumnTargets(requestedColumns);
      if (nodeRefs.length > 0) {
        this.log?.debug(`[CT] target columns [${trunc(nodeRefs.join(','), 120)}] resolve to objects, not columns — rejecting start`);
        return startFault(REJECTION_CODES.targetColumnsNameObjects, 'targetColumns');
      }
      const { resolved, unmatched } = this.matchColumnsToNode(originNode.id, requestedColumns);
      const explicitlyForeign = foreignQualifiedColumns(originNode.id, requestedColumns, declaredNames, this.model.identifierCaseSensitive);
      if (declaredNames.length === 0 || resolved.length === 0 || unmatched.length > 0 || explicitlyForeign.length > 0) {
        const offending = unmatched.length > 0 ? unmatched : (explicitlyForeign.length > 0 ? explicitlyForeign : requestedColumns);
        this.log?.debug(`[CT] requested columns [${requestedColumns.join(',')}] offending=[${offending.join(',')}] not on origin ${originNode.id} — rejecting (no partial-trace fallback)`);
        return startFault(REJECTION_CODES.unknownColumns, 'targetColumns', {
          facts: { origin: originNode.id, columns: declaredNames.join(', '), missing: quoteIds(offending) },
          checks: declaredNames.length > 0 ? [{ path: 'targetColumns', object: originNode.id, columns: declaredNames }] : undefined,
        });
      }
      this.log?.debug(`[Admit] guard=ct_target_columns phase=init focus=${originNode.id} active=${resolved.length} — tracing [${resolved.join(', ')}]`);
      targetColumns = resolved;
    }

    this.graph = analysisMode === 'ct' ? columnTraceGraph(this.modelGraph, this.model) : this.modelGraph;
    this.visited.clear();
    this.removedSet.clear();
    this.pruneBallots.clear();
    this.renderDroppedIds.clear();
    this._agenda.clear();
    this.taskLedger.clear();
    this.currentFocusNodeId = null;
    this.currentFocusQuestion = null;
    this.currentFocusTaskIds = [];
    this._pendingLineageQuestions = [];
    this.nodeStates.clear();
    this.heldFindingDraft.clear();
    this.memory.reset();
    this.memory.setUserQuestion(params.question);
    if (params.mission_brief !== undefined) {
      this.memory.setMissionBrief(params.mission_brief);
      this.log?.debug(`[Mission] provenance=engine_init len=${params.mission_brief.length}`);
    }
    if (params.scopeNotes?.length) {
      this.memory.setScopeNotes(params.scopeNotes);
      this.log?.debug(`[Mission] scope_notes count=${params.scopeNotes.length}`);
    }

    this.excludedTypes = new Set((params.excludeTypes ?? []).map(t => t.toLowerCase()));

    const originSchema = this.identifierKey(originNode.schema);
    const originId = this.identifierKey(originNode.id);
    this.excludedSchemas = new Set((params.excludeSchemas ?? [...this.guiHiddenSchemas]).map(s => this.identifierKey(s)).filter(s => s !== originSchema));
    this.excludedNodeIds = new Set(excludeIds.resolved.map(s => this.identifierKey(s)).filter(id => id !== originId));
    if (excludeIds.resolved.some(id => this.identifierKey(id) === originId)) {
      this.log?.debug(`[Border] origin ${originNode.id} named in excludeNodeIds — kept in scope as the origin`);
    }
    if (this.hasUserFilter) {
      const openedByProposal = params.excludeSchemas === undefined
        ? []
        : [...this.guiHiddenSchemas].filter(schema => !this.excludedSchemas.has(schema));
      this.sessionAllowedSchemas = new Set([...this.userSchemas, originSchema, ...openedByProposal]);
    }

    this.originNodeId = originNode.id;
    const direction = params.direction || 'bidirectional';
    const border = resolveDepthBorder(depthIntent);
    this.depthLimits = border.limits;
    this.depthBudget = border.budget;
    this.depthEnforcement = border.enforcement;
    const sideLabel = (side: DepthSideValue): string => `${side.levels}:${side.exactness}`;
    const depthLabel = `up=${sideLabel(depthIntent.upstream)} down=${sideLabel(depthIntent.downstream)}`;
    const capSide = (value: number): string => (Number.isFinite(value) ? String(value) : 'all');
    this.log?.debug(`[Depth] resolved ${depthLabel} `
      + `enforcement=${this.depthEnforcement} `
      + `cap=up:${capSide(this.depthLimits.upstream)}/down:${capSide(this.depthLimits.downstream)} `
      + `budget=${this.depthBudget ?? 'none'}`,
    );
    this.budgetExpansions = [];
    this.scopeNodeIds = this.computeBfsScope(originNode.id, direction);

    this.tracer = targetColumns.length > 0
      ? new ColumnTracer(targetColumns, undefined, this.identifierCaseSensitive)
      : null;

    const breakdown = { table: 0, view: 0, procedure: 0, function: 0, external: 0 } as Record<string, number>;
    const scopeSchemas = new Set<string>();
    for (const id of this.scopeNodeIds) {
      const n = this.nodeMap.get(id);
      if (n) {
        scopeSchemas.add(n.schema);
        const t = n.type?.toLowerCase() ?? 'external';
        breakdown[t] = (breakdown[t] ?? 0) + 1;
      }
    }
    this._bodiedScopeSize = (breakdown.view ?? 0) + (breakdown.procedure ?? 0) + (breakdown.function ?? 0);
    this._totalNodes = this.bodiedScopeSize;
    this.planHopsPruned = 0;
    this.hopStart = null;
    this.lastHopDelta = { pruned: 0, added: 0 };
    const annotateProvenance = (items: Set<string>, gui: Set<string>, nl: string[]): string => {
      if (items.size === 0) return 'none';
      const nlSet = new Set(nl.map(t => t.toLowerCase()));
      return Array.from(items).map(t => {
        const g = gui.has(t);
        const n = nlSet.has(t);
        const tag = g && n ? 'gui+nl' : g ? 'gui' : 'nl';
        return `${t} (${tag})`;
      }).join(', ');
    };
    const excludedTypesAnnotated = annotateProvenance(this.excludedTypes, this.guiHiddenTypes, params.excludeTypes ?? []);
    const guiHiddenIgnored = Array.from(this.guiHiddenTypes).filter(t => !this.excludedTypes.has(t));
    const guiHiddenLine = guiHiddenIgnored.length > 0 ? ` gui_hidden_in_scope=[${guiHiddenIgnored.join(',')}]` : '';
    const excludeNodeIdsLine = excludeIds.resolved.length > 0 ? ` excludeNodeIds=[${trunc(excludeIds.resolved, 10)}]` : '';
    if (wasRefine) {
      this.log?.debug(`[BFS-refine] cause=user_refine origin=${originNode.id} dir=${direction} depth=${depthLabel}${excludeNodeIdsLine} → scope=Δ (was=${prevScopeSize} now=${this.scopeNodeIds.size}) (tables=${breakdown.table}, views=${breakdown.view}, procs=${breakdown.procedure}, functions=${breakdown.function}) excludeTypes=[${excludedTypesAnnotated}]${guiHiddenLine}`);
    } else {
      this.log?.debug(`[BFS] origin=${originNode.id} dir=${direction} depth=${depthLabel} → scope=${this.scopeNodeIds.size} (tables=${breakdown.table}, views=${breakdown.view}, procs=${breakdown.procedure}, functions=${breakdown.function}) excludeTypes=[${excludedTypesAnnotated}]${excludeNodeIdsLine}${guiHiddenLine}`);
    }

    const contractParts = [
      originNode.id,
      direction,
      `${sideLabel(depthIntent.upstream)}|${sideLabel(depthIntent.downstream)}`,
      Array.from(this.scopeNodeIds).sort().join(','),
      Array.from(this.excludedTypes).sort().join(','),
      Array.from(this.excludedSchemas).sort().join(','),
      Array.from(this.excludedNodeIds).sort().join(','),
    ].join('|');
    const contractHash = sha256(contractParts).slice(0, 8);
    const filtersDigest = `excludeTypes=${this.excludedTypes.size},excludeSchemas=${this.excludedSchemas.size},excludeNodeIds=${this.excludedNodeIds.size}`;
    const nlInterp = (params.excludeNodeIds?.length ?? 0) > 0 ? 'identifiers→nodeIds' : 'none';
    this.log?.debug(`[Contract] hash=${contractHash} origin=${originNode.id} scope=${this.scopeNodeIds.size} filters=${filtersDigest} nl_interp=${nlInterp}`);

    this._direction = direction;
    const { question, mission_brief } = params;
    this.initSnapshot = targetColumns.length > 0
      ? { question, origin: originNode.id, analysisMode: 'ct', targetColumns: [...targetColumns] as [string, ...string[]], direction: this._direction, depthIntent, mission_brief }
      : { question, origin: originNode.id, analysisMode: 'bb', direction: this._direction, depthIntent, mission_brief };
    const rootTask = this.taskLedger.ensureTask(this.taskInputFor({
      source: 'mission',
      question: params.question,
      nodeId: originNode.id,
      createdHop: 0,
    }, 'root', targetColumns));
    this.enqueueHop(originNode.id, params.question, 0, 3, { carry: { kind: 'carry', columns: targetColumns }, existingTaskId: rootTask.id });
    this._status = 'initialized';

    return {
      ok: true,
      scopeSize: this.scopeNodeIds.size,
      agendaSize: this._agenda.length,
      scopeSchemas: Array.from(scopeSchemas).sort(),
    };
  }

  /**
   * Whether a follow-up `add_node_ids` edit may add `nodeId` outside the approved scope:
   * a simple node an analysed neighbour proves needs no hop, past an exact depth too; a user
   * exclusion stays a wall. Anything else needs new analysis, so a fresh proposal.
   */
  public provesFollowUpNode(nodeId: string, previewIds: ReadonlySet<string>): boolean {
    const node = this.nodeMap.get(nodeId);
    return !!node && this.checkBorder(nodeId, node, 'follow_up').kind === 'in_border' && this.provedByAnalysedNeighbour(node, previewIds);
  }

  /**
   * Whether a non-bodied node needs no new hop because an already-analysed SQL node proves its
   * edge: a table has no hop, so it joins the trace through its visited, retained neighbour on a
   * side the approved direction allows, the contraction {@link enqueueHop} applies. A bodied node,
   * or a table whose only SQL neighbours are unvisited, pruned or on a closed side, is not proved.
   */
  private provedByAnalysedNeighbour(node: LineageNode, previewIds: ReadonlySet<string>): boolean {
    if (SCRIPT_TYPES.has(node.type)) return false;
    const reachedSides = this.directedDepthsFor(node.id);
    return this.allowedNoteSides().some(side => {
      if (reachedSides?.[side] === undefined) return false;
      const towardOrigin = side === 'downstream' ? 'upstream' : 'downstream';
      return this.directionalNeighbors(node.id, towardOrigin).some(nid => {
        const neighbour = this.nodeMap.get(nid);
        const state = this.nodeStates.get(nid);
        return !!neighbour && SCRIPT_TYPES.has(neighbour.type) && previewIds.has(nid)
          && (state?.reason === 'submitted_analyze' || state?.reason === 'submitted_passthrough') && !this.removedSet.has(nid)
          && this.directedDepthsFor(nid)?.[side] !== undefined;
      });
    });
  }

  /** Whether `nodeId` is an unvisited, unpruned SQL node the border `purpose` lets in. */
  private canAdmitSqlNode(nodeId: string, purpose: BorderPurpose): boolean {
    const node = this.nodeMap.get(nodeId);
    return !!node && SCRIPT_TYPES.has(node.type) && !this.visited.has(nodeId) && !this.removedSet.has(nodeId)
      && this.checkBorder(nodeId, node, purpose).kind === 'in_border';
  }

  /** Adds a bodied node to the scope at `depth` and records the growth. */
  private admitToScope(nodeId: string, depth: number): void {
    this.scopeNodeIds.add(nodeId);
    this._bodiedScopeSize++;
    this.depthFromOrigin.set(nodeId, depth);
    this.budgetExpansions.push({ nodeId, depth, atHop: this.hopCount });
  }

  /**
   * The next scheduled navigation hop's details. The traced columns come from this entry's merged
   * demand; an arrival with no column cannot recover columns from another branch's evidence.
   */
  public getHopContext(): HopContext {
    let entry: AgendaEntry | undefined;
    while (this._agenda.length > 0) {
      const candidate = this._agenda.dequeue(this.worklistView());
      if (!candidate) break;

      if (this.visited.has(candidate.nodeId)) {
        this.completeTasks(candidate.taskIds);
        continue;
      }

      for (const taskId of candidate.taskIds) {
        const task = this.taskLedger.getTask(taskId);
        if (task?.callerContext && (task.parentTaskId !== task.callerContext.callerTaskId || !this.validFunctionCallerContext(candidate.nodeId, task.callerContext))) {
          return this.failInvariant(candidate.nodeId, 'callerContext', CALLER_CONTEXT_CHANGED);
        }
        if (task && this.qualifiedTaskRefs(task) === null) {
          return this.failInvariant(candidate.nodeId, 'sourceRefs', COLUMN_SOURCE_MISSING);
        }
      }

      // A table has no SQL to analyse: its tasks fold to the next SQL nodes through enqueueHop.
      if (!SCRIPT_TYPES.has(this.nodeMap.get(candidate.nodeId)!.type)) {
        for (const task of candidate.taskIds.flatMap(id => this.taskLedger.getTask(id) ?? [])) {
          this.enqueueHop(candidate.nodeId, task.question, candidate.depth, 2, {
            carry: candidate.columnCarry ?? { kind: 'carry', columns: candidate.activeColumns ?? [] },
            parentTaskId: task.id, traversalSide: task.traversalSide, sourceRefs: this.qualifiedTaskRefs(task)!,
          });
        }
        // After the fold, which skips a visited target: the table is done, so no later hop folds it
        // again.
        this.visited.add(candidate.nodeId);
        this.completeTasks(candidate.taskIds);
        this._totalNodes--;
        continue;
      }

      if (candidate.columnCarry?.kind === 'scalar_return') {
        for (const target of candidate.columnCarry.outputs) {
          if (!this.scopeNodeIds.has(target.node) || !this.resolveReturnTarget(candidate.nodeId, target, candidate.taskIds)) {
            return this.failInvariant(candidate.nodeId, 'columnCarry.outputs', SCALAR_BINDING_CHANGED);
          }
        }
        candidate.activeColumns = [...new Set(candidate.columnCarry.outputs.map(target => target.col))];
      } else if (this.tracer && candidate.activeColumns?.length) {
        candidate.activeColumns = this.columnsForEntry(candidate);
      }

      entry = candidate;
      break;
    }

    if (!entry) {
      this.resolvePendingPrunes(true);
      this._status = 'complete';
      this._totalNodes = this.hopCount;
      return { done: true };
    }

    this.visited.add(entry.nodeId);
    this.pruneBallots.delete(entry.nodeId);
    this.hopCount++;
    this.openHopReport();
    this.heldFindingDraft.clear();
    this.currentFocusNodeId = entry.nodeId;
    this.currentFocusTaskIds = [...entry.taskIds];
    for (const taskId of entry.taskIds) this.taskLedger.setTaskStatus(taskId, 'active');
    this.currentFocusQuestion = this.taskLedger.getTask(entry.taskIds[0])?.question ?? null;

    if (this.tracer) {
      this.tracer.setActiveColumns(entry.activeColumns || []);
    }
    this._pendingLineageQuestions = entry.lineageQuestions ? [...entry.lineageQuestions] : [];

    this._status = 'awaiting_findings';
    return { hop: this.hopCount, focus_node: { id: entry.nodeId } };
  }

  /**
   * Stops the live run on an engine invariant the dispatch cannot satisfy: status becomes `error`
   * with a user-facing reason that the coordinator settles through the incomplete-run path. The
   * dispatched entry is not visited.
   *
   * @param reason - User-facing reason exposed as {@link errorReason}.
   */
  private failInvariant(nodeId: string, field: string, reason: string): HopContext {
    this.log?.error('engine', new Error(`[Invariant] dispatch refused field=${field} hop=${this.hopCount + 1} — engine stopped`));
    this.log?.debug(`[Invariant] dispatch refused node=${nodeId} field=${field}`);
    this._status = 'error';
    this._errorReason = reason;
    return { done: false };
  }

  /** Whether a visited node takes no more columns; the start table takes each new one. */
  private isDone(nodeId: string, columns: Iterable<string> = []): boolean {
    if (!this.visited.has(nodeId)) return false;
    if (nodeId !== this.originNodeId || SCRIPT_TYPES.has(this.nodeMap.get(nodeId)!.type)) return true;
    const requested = this.columnRoots().map(root => this.columnKey(root.col));
    return [...columns].every(col => requested.includes(this.columnKey(col)));
  }

  /** Open directional neighbours of `focusId` with their route-admission result. */
  private openDirectionalNeighbors(focusId: string) {
    return this.objectRouteNeighbors(focusId).flatMap(nid => {
      if (this.visited.has(nid) || this._agenda.has(nid) || this.removedSet.has(nid)) return [];
      const node = this.nodeMap.get(nid);
      return node ? [{ nid, admission: this.admitsRoute(nid, node, focusId) }] : [];
    });
  }

  /**
   * Unvisited, un-queued, un-removed directional neighbors of `focusId` the router would admit a
   * route to now: the open neighbours a kept submit enqueues unless it prunes them, in both modes.
   * Single source for the submit path and the per-hop envelope render, so the list cannot drift
   * from what is enqueued. Scope membership is an outcome of routing, not a precondition.
   * Budget-blind: the scope budget is checked only at admission (proposal, scope change).
   *
   * @returns Neighbor ids that must be routed or accounted for before the walk advances.
   */
  public requiredNeighborIds(focusId: string): string[] {
    return this.openDirectionalNeighbors(focusId).filter(e => e.admission.admitted).map(e => e.nid);
  }

  /**
   * Re-renders the current focus hop context without advancing the agenda.
   *
   * @returns The current focus context, or `null` when no focus is active.
   */
  public peekHopContext(): HopContext | null {
    const focusId = this.currentFocusNodeId;
    if (!focusId) return null;
    const node = this.nodeMap.get(focusId);
    if (!node) return null;
    const focusNode = buildHopFocusNode(
      node, this.nodeMap, buildUnrelatedMap(this.model), this.store ?? undefined, this.identifierCaseSensitive,
    );
    return {
      hop: this.hopCount,
      focus_node: focusNode,
      ...this.scalarReturnContext(),
      neighbors: this.buildNeighborList(focusId),
    };
  }

  /**
   * Processes the findings of a completed hop and adjusts the agenda. A kept verdict
   * (`analyze`/`passthrough`) enqueues every open, admitted neighbour the payload did not name in
   * `prune_neighbors`; `questions` attach a check to one neighbour's queued hop; pruned neighbours
   * and what only they reach are cut ({@link cutUnreachable}). In CT each neighbour's carry derives
   * from this submit's own `column_flow`.
   *
   * Round and starting-column limits are checked only at admission (proposal, scope change);
   * nothing here stops or defers a route for scope size once the run is approved.
   */
  public submitFindings(submission: Partial<HopSubmission>): SubmitResult {
    if (this._status === 'complete') {
      return makeRejection({ fault: { code: REJECTION_CODES.explorationComplete }, detail: { next_action: 'present_result' } });
    }
    if (this._status !== 'awaiting_findings') {
      return makeRejection({ fault: { code: REJECTION_CODES.invalidStatus }, detail: { current_status: this._status } });
    }

    const merged = this.applyHeldContent(submission);
    const shape = validateHopSubmissionShape(merged, this.currentAnalysisMode, this.classification,
      this.heldFindingFocus !== this.currentFocusNodeId);
    if (!shape.ok) {
      const routes = this.submissionRouteFaults(merged);
      const faults = routes.length ? [shape.error, buildRouteValidationRejection(routes)] : [shape.error];
      const paths = faults.flatMap(fault => fault.issuePaths ?? []);
      // The state machine receives sections by angle. Held drafts use the submitted field names.
      const { verdict, summary, questions, prune_neighbors, column_flow, sections } = merged;
      const fields: Record<string, unknown> = { verdict, summary, questions, prune_neighbors, column_flow };
      if (Array.isArray(sections) && !paths.includes('sections')) {
        sections.forEach((section, index) => {
          if (section && !paths.some(path => path === `sections.${index}` || path.startsWith(`sections.${index}.`))) {
            fields[sectionField(section.angle)] = section.text;
          }
        });
      }
      const held = this.holdRejectedSubmission(fields, paths);
      return combineToolRejections(faults, { held: held ? heldSubmissionFields(held) : undefined });
    }
    const params = shape.data;
    // Independent faults collect into one rejection; a caller fault leaves routes unchecked.
    const classViolation = validateSectionsAgainstClassification(params.sections, this.classification);
    const sectionFaults = classViolation ? [classViolation] : [];
    // A field fault holds the call for the current focus; the retry sends its failed fields.
    const heldRejection = (rejections: readonly ToolRejection[]): ToolRejection => {
      const failed = rejections.flatMap(rejection => rejection.issuePaths ?? []).map(path => path.split('.')[0]);
      const passed = Object.fromEntries(Object.entries(submission).filter(([field]) => !failed.includes(field)));
      this.holdFinding({ ...params, ...this.carriedFields(passed) }, failed);
      const parts = this.heldSubmission;
      return combineToolRejections(rejections, { held: parts ? heldSubmissionFields(parts) : undefined });
    };

    if (this.getCurrentTasks().some(task => task.callerContext && (!task.nodeId || task.parentTaskId !== task.callerContext.callerTaskId || !this.validFunctionCallerContext(task.nodeId, task.callerContext)))) {
      return combineToolRejections([...sectionFaults, makeRejection({ fault: { code: REJECTION_CODES.routeValidationFailed, variant: 'caller_changed' } })]);
    }
    const focusId = this.currentFocusNodeId;
    if (focusId === null) throw new Error(`Findings awaited in status '${this._status}' with no current focus: a hop sets its focus before it awaits findings.`);
    try {
      const routeOutcomes: RouteOutcome[] = [];
      const finding: HopFindingKept = { ...params, focus_node_id: focusId };
      const acceptedNids = new Set<string>();
      const scopeAddNids = new Set<string>();
      const prunedNeighborNids = new Set<string>();
      const stagedCarrierColumns: ValidatedHop['stagedCarrierColumns'] = [];
      const stagedColumnFlowEntries = this.tracer
        ? finding.column_flow?.length ?? 0
        : 0;
      const traceDirection = this.columnTraceDirection();
      const carryByNode = new Map<string, Set<string>>();
      const routeContexts: ValidatedHop['routeContexts'] = new Map();
      const flowQuestionByNode = new Map<string, string>();
      const addCarry = (nid: string, ref: ScalarReturnTarget, traversalSide: 'upstream' | 'downstream'): void => {
        if (!carryByNode.has(nid)) carryByNode.set(nid, new Set());
        carryByNode.get(nid)!.add(ref.col);
        const legs = routeContexts.get(nid) ?? [];
        const prior = legs.find(leg => leg.traversalSide === traversalSide);
        if (prior) prior.sourceRefs = uniqueScalarReturnTargets([...prior.sourceRefs, ref], this.identifierCaseSensitive);
        else legs.push({ sourceRefs: [{ ...ref }], traversalSide });
        routeContexts.set(nid, legs);
      };
      const downstreamRefs = this.mixedColumnSides() ? this.incomingColumnRefs('downstream') : this.incomingColumnRefs();
      const routes = this.validateHopRoutes(
        focusId,
        finding.column_flow?.map((entry, index) => ({ index, entry })),
        finding.column_flow,
        (finding.prune_neighbors ?? []).map((prune, index) => ({ id: prune.id, index })),
        (finding.questions ?? []).map((q, index) => ({ ...q, index })),
      );
      const {
        invalidRoutes,
        stagedColumnEdges,
        entrySides,
        pruneTargets,
        prunePaths,
        focusNeighborIds,
        routeRequests,
        requested,
      } = routes;
      if (this.tracer && finding.column_flow) {
        // A column is carried only when the one closure of the requested outputs holds it.
        const key = columnEndpointKeyFactory(this.nodeMap, this.model.identifierCaseSensitive);
        const closureEdges = [...this.tracer.edges, ...stagedColumnEdges];
        const { endpoints: attachedUpstream, indirect: decides } = columnAttachment(this.columnRoots(), closureEdges, 'upstream', key);
        const { flowing: flowingDownstream, indirect: affected } = columnAttachment(this.columnRoots(), closureEdges, 'downstream', key);
        if (traceDirection === 'upstream') {
          const deciding = new Map<string, string[]>();
          for (const [index, entry] of finding.column_flow.entries()) {
            if (entrySides && !entrySides.some(side => side.index === index && side.upstream)) continue;
            for (const ref of entry.upstream_columns) {
              const nid = resolveModelNodeId(ref.node, this.nodeMap, this.model.identifierCaseSensitive) ?? this.identifierKey(ref.node);
              if (!attachedUpstream.has(key(nid, ref.col))) {
                // A table ends the indirect path, and only what feeds the focus decides its rows.
                if (decides.has(key(nid, ref.col)) && SCRIPT_TYPES.has(this.nodeMap.get(nid)?.type ?? 'table') && this.graph.hasDirectedEdge(nid, focusId)) deciding.set(nid, [...new Set([...deciding.get(nid) ?? [], ref.col])]);
                continue;
              }
              addCarry(nid, { node: nid, col: ref.col }, 'upstream');
              flowQuestionByNode.set(nid, `Trace ${[...carryByNode.get(nid)!].map(col => `${nid}.${col}`).join(', ')} upstream.`);
            }
          }
          for (const [nid, cols] of deciding) {
            for (const col of cols) addCarry(nid, { node: nid, col }, 'upstream');
            const effect = buildEffectQuestion(cols.map(col => `${nid}.${col}`).join(', '));
            flowQuestionByNode.set(nid, [flowQuestionByNode.get(nid), effect].filter(Boolean).join(' '));
          }
        }
        // A focus on the downstream side (the origin itself counts) forwards its tracked outputs
        // to its consumers whatever the trace direction — a bidirectional session traces columns
        // upstream while its origin still owes the declared column downstream.
        if (this.onDownstreamSide(focusId) && this.graph.hasNode(focusId)
          && (finding.column_flow.length > 0 || focusId === this.originNodeId || this.currentReturnTargets().length > 0)) {
          const links = stagedColumnEdges.map(edge => ({ from: key(edge.from_node, edge.from_col), to: key(edge.to_node, edge.to_col) }));
          const outputs = new Map<string, { node: string; col: string }>();
          const terminalColumns = new Set<string>();
          for (const [index, entry] of finding.column_flow.entries()) {
            if (entrySides && !entrySides.some(side => side.index === index && side.downstream)) continue;
            if (focusId !== this.originNodeId && entry.upstream_columns.length === 0) {
              terminalColumns.add(this.columnKey(entry.out_col));
              continue;
            }
            const resolved = resolveColumnFlowTarget(entry, focusId, this.nodeMap, this.model.identifierCaseSensitive);
            if (!resolved) continue;
            const output = { node: resolved.attributionTo, col: resolved.attributionCol };
            const outputKey = key(output.node, output.col);
            if (flowingDownstream.has(outputKey) || affected.has(outputKey)) outputs.set(outputKey, output);
          }
          const mappedInputs = new Set(links.map(link => link.from));
          for (const ref of downstreamRefs) {
            const endpoint = key(ref.node, ref.col);
            if (!mappedInputs.has(endpoint) && !terminalColumns.has(this.columnKey(ref.col)) && flowingDownstream.has(endpoint)) {
              outputs.set(endpoint, ref);
            }
          }
          const continuation = [...outputs.values()];
          const names = (refs: typeof continuation) => refs.map(ref => `${ref.node}.${ref.col}`).join(', ');
          const flows = names(continuation.filter(ref => !affected.has(key(ref.node, ref.col))));
          const effects = names(continuation.filter(ref => affected.has(key(ref.node, ref.col))));
          for (const nid of this.graph.outNeighbors(focusId)) {
            if (!this.onDownstreamSide(nid)) continue;
            for (const ref of continuation) addCarry(nid, ref, 'downstream');
            if (continuation.length > 0) {
              flowQuestionByNode.set(nid, [
                flows && `Trace downstream use of ${flows}; record any output mapping from its SQL.`,
                effects && buildEffectQuestion(effects),
              ].filter(Boolean).join(' '));
            }
          }
        }
      }
      this.checkColumnCoverage(focusId, routes, routeContexts);
      for (const [nid, question] of flowQuestionByNode) {
        if (requested.has(nid) || prunePaths.has(nid) || !this.nodeMap.has(nid) || this.isDone(nid, carryByNode.get(nid)) || this.removedSet.has(nid)) continue;
        requested.add(nid);
        routeRequests.push({ nodeId: nid, question });
      }
      // A queued function may owe a second caller even though no new traversal is required.
      for (const nid of focusNeighborIds) {
        if (!this._agenda.has(nid) || requested.has(nid) || prunePaths.has(nid)) continue;
        if (this.neighborCarryFor(nid, carryByNode).kind !== 'scalar_return') continue;
        requested.add(nid);
        routeRequests.push({ nodeId: nid, question: '' });
      }
      // Behind a CT focus without a column there is nothing to trace.
      const endsHere = this.tracer !== null && focusId !== this.originNodeId && !this.hasColumn(focusId, stagedColumnEdges);
      for (const nid of endsHere ? [] : this.requiredNeighborIds(focusId)) {
        if (requested.has(nid) || prunePaths.has(nid)) continue;
        requested.add(nid);
        routeRequests.push({ nodeId: nid, question: '' });
        this.log?.debug(`[Agenda] open neighbor hop=${this.hopCount} focus=${focusId} id=${nid} — routed, not pruned`);
      }
      // Protected and out-of-scope targets were handled during validation. Never apply those votes.
      const inapplicable = new Set(invalidRoutes.flatMap(route => (route.kind === 'prune_inapplicable' || route.kind === 'prune_noop_outside' ? [route.id] : [])));
      const pruneNotices: InvalidRoute[] = [];
      for (const target of pruneTargets) {
        const id = target.resolved;
        // An unresolved id is a rejection of the route check, never a notice.
        if (!id || inapplicable.has(id)) continue;
        if (this.removedSet.has(id)) pruneNotices.push(routeFault({ kind: 'prune_noop_removed', id, path: target.path }));
        else prunedNeighborNids.add(id);
      }

      for (const req of routeRequests) {
        const nid = req.nodeId;
        const nNode = this.nodeMap.get(nid);
        if (!nNode) continue;
        const { admitted, border, depthBreach } = this.admitsRoute(nid, nNode, focusId);
        if (!admitted) {
          const reason = border.kind === 'in_border' ? 'depth' : border.kind;
          routeOutcomes.push({ nodeId: nNode.id, accepted: false, reason });
          this.log?.debug(`[Agenda] route ignore hop=${this.hopCount} id=${nNode.id} ← ${focusId} reason=${reason}`
            + (reason === 'depth' ? ` depth=${depthBreach} cap=up:${this.depthLimits.upstream}/down:${this.depthLimits.downstream}` : ''));
          continue;
        }

        acceptedNids.add(nid);
        routeOutcomes.push({ nodeId: nNode.id, accepted: true });
        if (!this.scopeNodeIds.has(nid)) scopeAddNids.add(nid);
        this.log?.debug(`[Agenda] route accept hop=${this.hopCount} id=${nNode.id} ← ${focusId} subq=${trunc(req.question, 80)}`);
      }

      const stagedSections: ValidatedHop['stagedSections'] = finding.sections ?? [];
      const stagedDetailChars = stagedSections.reduce((sum, s) => sum + (s.text?.length ?? 0), 0);
      const stagedSummaryChars = finding.summary?.length ?? 0;

      if (this.tracer && finding.column_flow) {
        for (const entry of finding.column_flow) {
          const resolved = resolveColumnFlowTarget(entry, focusId, this.nodeMap, this.model.identifierCaseSensitive);
          const target = resolved ? [{ node: resolved.attributionTo, col: resolved.attributionCol }] : [];
          for (const { node, col } of [...target, ...entry.upstream_columns]) {
            const nodeId = resolveModelNodeId(node, this.nodeMap, this.model.identifierCaseSensitive);
            if (nodeId && !SCRIPT_TYPES.has(this.nodeMap.get(nodeId)!.type)) stagedCarrierColumns.push({ nodeId, col });
          }
        }
      }

      if (this.tracer) {
        const submittedFlow = finding.column_flow ?? [];
        const unaccountedColumns = submittedFlow.length === 0 && focusId !== this.originNodeId && this.currentReturnTargets().length === 0
          ? [] : this.tracer.unaccountedActiveColumns(submittedFlow, traceDirection);
        if (unaccountedColumns.length > 0) {
          this.log?.debug(`[Admit] guard=ct_completeness phase=active focus=${focusId} reason=unaccounted columns=[${unaccountedColumns.join(', ')}] — left to the model, not rejected`);
        } else {
          this.log?.debug(`[Admit] guard=ct_completeness phase=active focus=${focusId} reason=all_accounted active=${this.tracer.activeColumns.length}`);
        }
      }

      const fatalRoutes = invalidRoutes.filter(isFatalRoute);
      if (fatalRoutes.length > 0) {
        const routeRejection = buildRouteValidationRejection(fatalRoutes);
        this.lastRoutedRejected = fatalRoutes.length;
        return heldRejection([...sectionFaults, routeRejection]);
      }
      if (sectionFaults.length > 0) return heldRejection(sectionFaults);

      const notices = [...pruneNotices, ...invalidRoutes.filter(r => !isFatalRoute(r))];
      for (const notice of notices) {
        this.memory.recordRejection(notice.id, notice.reason, this.hopCount);
        this.log?.debug(`[Notice] hop=${this.hopCount} id=${notice.id} kind=${notice.kind}`);
      }

      return this.applyValidatedHop({
        focusId, finding, routeRequests, routeOutcomes, acceptedNids, scopeAddNids, prunedNeighborNids,
        carryByNode, routeContexts, stagedSections, stagedDetailChars, stagedSummaryChars, stagedColumnEdges, stagedCarrierColumns,
        stagedColumnFlowEntries,
      });
    } catch (err: unknown) {
      this.log?.error('engine', err);
      this._status = 'error';
      return makeRejection({ fault: { code: REJECTION_CODES.engineCrash } });
    }
  }

  /** Whether `nodeId` sits on the approved downstream side of the origin (the origin counts). */
  private onDownstreamSide(nodeId: string): boolean {
    if (this.effectiveDirection() === 'upstream') return false;
    if (nodeId === this.originNodeId) return true;
    return this.directedDepthsFor(nodeId)?.downstream !== undefined;
  }

  /** Takes a removed node out of the agenda and completes its tasks: a removed node gets no hop. */
  private dropQueued(nodeId: string): void {
    const queued = this._agenda.remove(nodeId);
    if (queued) this.completeTasks(queued.taskIds);
  }

  /**
   * Removes the open nodes the latest removals left without a directed path to the origin; a
   * surviving directed origin route on an approved leg protects a join. The shared graph policy
   * computes the cut before any mutation.
   *
   * @param cutNodeId - Node whose hop made the removals, recorded as `viaNodeId`.
   */
  private cutUnreachable(cutNodeId: string, removal: RemovalAnalysis): void {
    const dropped = removal.cutIds;
    for (const id of dropped) {
      this.removedSet.add(id);
      this.pruneBallots.delete(id);
      this.dropQueued(id);
      this.markNodeState(id, 'prune', 'engine', 'bb_prune_neighbor', { viaNodeId: cutNodeId, atHop: this.hopCount });
      const node = this.nodeMap.get(id);
      if (node && SCRIPT_TYPES.has(node.type) && this.scopeNodeIds.has(id)) {
        this._totalNodes--;
        this.planHopsPruned++;
      }
    }
    if (dropped.length > 0) {
      this.log?.debug(`[Cut] hop=${this.hopCount} via=${cutNodeId} dropped=[${dropped.join(', ')}] (total → ${this._totalNodes})`);
    }
  }

  /**
   * Commits a kept hop whose submission passed every validation guard: scope
   * growth, neighbour prunes and their cut, the focus verdict and the enqueued neighbours, each
   * exactly once.
   */
  private applyValidatedHop(staged: ValidatedHop): SubmitResult {
    const {
      focusId, finding, routeRequests, routeOutcomes, acceptedNids, scopeAddNids, prunedNeighborNids,
      carryByNode, routeContexts, stagedSections, stagedDetailChars, stagedSummaryChars, stagedColumnEdges, stagedCarrierColumns,
      stagedColumnFlowEntries,
    } = staged;
    let lineageQuestionsByNode: Map<string, string[]> | undefined;
    this.beginHopCommit(stagedColumnFlowEntries);

    for (const nid of scopeAddNids) {
      this.scopeNodeIds.add(nid);
      const focusDepth = this.depthFromOrigin.get(focusId) ?? 0;
      if (!this.depthFromOrigin.has(nid)) {
        this.depthFromOrigin.set(nid, this.directedDepthFromOrigin(nid)?.depth ?? focusDepth + 1);
      }
      this.budgetExpansions.push({ nodeId: nid, depth: focusDepth + 1, atHop: this.hopCount });
      this.log?.debug(`[Depth] auto-add beyond initial scope id=${nid} depth=${focusDepth + 1} hop=${this.hopCount}`);
    }

    for (const nid of prunedNeighborNids) this.recordBallot(nid, focusId, 'prune');
    this.tryResolvePrunes([...prunedNeighborNids]);
    this.memory.storeDetail(
      this.nodeMap.get(focusId)!,
      stagedSections,
      finding.summary,
      {
        reason_for_visit: this.currentFocusQuestion || undefined,
        exec_calls: this.execCalls(focusId),
      },
    );
    this.lastHopDetailChars = stagedDetailChars;
    this.lastHopSummaryChars = stagedSummaryChars;
    this.archiveChars += this.lastHopDetailChars + this.lastHopSummaryChars;

    if (this.tracer && stagedColumnEdges.length > 0) {
      this.tracer.edges.push(...stagedColumnEdges);
      lineageQuestionsByNode = this.tracer.getColumnLineageQuestionsByNode(focusId, this.hopCount, this.columnRoots(), this.columnClosureDirection());
      this.log?.debug(`[CT] column_flow hop=${this.hopCount} focus=${focusId} entries=${this.lastHopColumnFlowEntries} total_edges=${this.tracer.edges.length} active_cols=${this.tracer.activeColumns.join(',')}`);
    }

    for (const { nodeId, col } of stagedCarrierColumns) {
      this.markNodeState(nodeId, 'passthrough', 'engine', 'non_bodied_passthrough', { columns: [col], viaNodeId: focusId, atHop: this.hopCount });
    }

    this.memory.recordVerdict(finding.verdict);
    this.lastHopVerdict = finding.verdict;
    this.markNodeState(
      focusId,
      finding.verdict,
      'ai',
      finding.verdict === 'analyze' ? 'submitted_analyze' : 'submitted_passthrough',
      {
        columns: this.tracer?.activeColumns,
        atHop: this.hopCount,
      },
    );
    this.completeTasks(this.currentFocusTaskIds);

    const freshlyExpandedIds = new Set<string>(scopeAddNids);
    for (const req of routeRequests) {
      const nid = req.nodeId;
      if (!acceptedNids.has(nid)) continue;
      if (this.removedSet.has(nid)) {
        const i = routeOutcomes.findIndex(o => o.nodeId === nid && o.accepted);
        if (i >= 0) routeOutcomes[i] = { nodeId: nid, accepted: false, reason: 'already_pruned' };
        continue;
      }

      const agendaSizeBefore = this._agenda.length;
      const targetNode = this.nodeMap.get(nid);
      const targetIsBodied = !!targetNode && SCRIPT_TYPES.has(targetNode.type);
      const wasAlreadyVisited = this.visited.has(nid);
      const isFreshExpansion = freshlyExpandedIds.delete(nid);
      const columnQuestions = lineageQuestionsByNode?.get(nid);
      const dispositions = new Map<string, RouteSkipDisposition>();
      // A ref names an endpoint inside the active scope; a written destination the depth or border
      // left out is not an input to carry.
      const legs = (routeContexts.get(nid) ?? [undefined]).map(leg => leg && { ...leg, sourceRefs: leg.sourceRefs.filter(ref => this.scopeNodeIds.has(ref.node)) });
      for (const leg of legs) {
        const legCarry = leg ? new Map([[nid, new Set(leg.sourceRefs.map(ref => ref.col))]]) : carryByNode;
        this.enqueueHop(nid, req.question, 0, 2, {
          dispositions,
          carry: this.neighborCarryFor(nid, legCarry, req.callerContext),
          sourceRefs: leg?.sourceRefs,
          traversalSide: leg?.traversalSide,
          parentTaskId: req.callerContext?.callerTaskId,
          ...(req.callerContext ? { callerContext: req.callerContext } : {}),
          lineageQuestions: columnQuestions,
          freshScopeExpansion: isFreshExpansion,
          admitContractedBodiedTarget: !targetIsBodied,
        });
      }
      const added = this._agenda.length - agendaSizeBefore;
      this.lastRoutedNew += Math.max(0, added);

      const settled = [...dispositions].filter((entry): entry is [string, SettledRouteReason] => entry[1] !== 'not_enqueued');
      for (const [skippedId, reason] of settled) {
        if (skippedId === nid || skippedId === focusId) continue;
        if (routeOutcomes.some(o => o.nodeId === skippedId)) continue;
        routeOutcomes.push({ nodeId: skippedId, accepted: false, reason });
      }
      const directSkip = dispositions.get(nid);
      const carrierSettled = added === 0 && !targetIsBodied && !wasAlreadyVisited
        && settled.length > 0 && settled.length === dispositions.size;
      const correctedReason: RouteOutcome['reason'] | undefined = directSkip && directSkip !== 'not_enqueued' && added === 0
        ? directSkip
        : carrierSettled
          ? (settled.some(([, reason]) => reason === 'already_visited') ? 'already_visited' : 'already_pruned')
          : undefined;
      for (let i = routeOutcomes.length - 1; i >= 0; i--) {
        if (routeOutcomes[i].nodeId !== nid || !routeOutcomes[i].accepted) continue;
        if (correctedReason) {
          routeOutcomes[i] = { nodeId: nid, accepted: false, reason: correctedReason };
        } else if (added === 0 && !targetIsBodied && !wasAlreadyVisited) {
          routeOutcomes[i] = { nodeId: nid, accepted: false, reason: 'non_bodied_passthrough' };
        }
        break;
      }
    }

    for (const o of routeOutcomes) {
      if (o.accepted) continue;
      this.log?.debug(`[Agenda] route outcome hop=${this.hopCount} focus=${focusId} id=${o.nodeId} accepted=false reason=${o.reason ?? 'none'}`);
    }
    this.finishHopCommit();
    const outcomes = routeOutcomes.length > 0 ? { route_outcomes: routeOutcomes } : {};

    return { ok: true, ...outcomes };
  }

  private beginHopCommit(columnFlowEntries: number): void {
    this.lastRoutedNew = 0;
    this.lastRoutedRejected = 0;
    this.lastHopColumnFlowEntries = columnFlowEntries;
    this._pendingLineageQuestions = [];
  }

  private finishHopCommit(): void {
    this.resolvePendingPrunes();
    this._status = 'exploring';
    this.heldFindingDraft.clear();
  }

  /**
   * Measures the scope for the exploration admission check: total nodes, rounds and distinct
   * starting trace columns. Rounds are the hops the run takes: those already taken, one per
   * unvisited procedure, view or function, and one per queued table.
   */
  public measureAdmissionScope(): ProposedScope {
    const ids = this.scopeNodeIds;
    let rounds = this.hopCount;
    for (const nid of ids) {
      const n = this.nodeMap.get(nid);
      if (!n) continue;
      const takesHop = SCRIPT_TYPES.has(n.type) ? !this.visited.has(nid) && !this.removedSet.has(nid) : this._agenda.has(nid);
      if (takesHop) rounds++;
    }
    return { nodes: ids.size, rounds, columns: new Set(this.currentTargetColumns ?? []).size };
  }

  /**
   * Calculates the approximate number of DDL characters required by the scope.
   *
   * @returns The total character count.
   */
  private estimateScopeDdlChars(): number {
    let total = 0;
    for (const nid of this.scopeNodeIds) {
      const ddl = getNodeDdl(nid, this.nodeMap, this.store ?? undefined);
      if (ddl) total += ddl.length;
    }
    return total;
  }

  /**
   * Breadth-first reachability for initializing the traversal scope. Walks to {@link depthLimits}
   * as resolved by `init()` (exact side finite or `Infinity` for `'all'`, `levels: 0` is `0`, open
   * approximate side `Infinity`), so the dry-run preview sees the same full reach the approval
   * would admit.
   *
   * @returns Node ids reachable within the depth parameters.
   */
  private computeBfsScope(
    startId: string,
    direction: 'upstream' | 'downstream' | 'bidirectional',
  ): Set<string> {
    const seen = new Set<string>();
    this.depthFromOrigin.clear();
    this.directedDepths.clear();
    this.directedDepthsFilled = false;

    const limit = (side: 'upstream' | 'downstream'): number => this.depthLimits[side];
    const hasFilters = this.excludedTypes.size > 0 || this.excludedSchemas.size > 0 || this.excludedNodeIds.size > 0;
    const walk = (mode: 'inbound' | 'outbound', maxDepth: number): void => {
      bfsFromNode(this.graph, startId, (key, _attr, depth) => {
        if (hasFilters && key !== startId) {
          const node = this.nodeMap.get(key);
          if (node && this.checkBorder(key, node, 'seed_bfs').kind !== 'in_border') return true;
        }
        seen.add(key);
        const prior = this.depthFromOrigin.get(key);
        if (prior === undefined || depth < prior) this.depthFromOrigin.set(key, depth);
        return depth >= maxDepth;
      }, { mode });
    };
    if (direction === 'upstream' || direction === 'bidirectional') walk('inbound', limit('upstream'));
    if (direction === 'downstream' || direction === 'bidirectional') walk('outbound', limit('downstream'));

    return seen;
  }

  private directionalNeighbors(nodeId: string, direction: 'upstream' | 'downstream' | 'bidirectional'): string[] {
    if (direction === 'upstream') return this.graph.inNeighbors(nodeId);
    if (direction === 'downstream') return this.graph.outNeighbors(nodeId);
    return this.graph.neighbors(nodeId);
  }

  /**
   * The note graph the agenda schedules over, read from current engine state. `u ⇒ v` when a note
   * written at `u`'s hop can reach `v`: upstream, `u` reads what `v` writes; downstream, `v` reads
   * what `u` writes. A node's sides are the {@link directedDepthsFor} entries the approved
   * direction allows (the origin holds every allowed side) and an edge follows only a side both
   * ends share, as in {@link isReachableInApprovedDirection}, so no edge crosses between origin
   * sides. Distance is the directed distance from the origin, else the entry's recorded depth.
   */
  private worklistView(): WorklistView {
    const allowed = this.allowedNoteSides();
    return {
      successors: nodeId => this.noteSuccessors(nodeId, allowed),
      distance: entry => this.directedDepthFromOrigin(entry.nodeId)?.depth ?? entry.depth,
    };
  }

  /**
   * The note-graph sides the active direction allows ({@link worklistView}, {@link liveSenders}).
   */
  private allowedNoteSides(): ReadonlyArray<'upstream' | 'downstream'> {
    const direction = this.effectiveDirection();
    return direction === 'bidirectional' ? ['upstream', 'downstream'] : [direction];
  }

  /** Object expansion stays on a directed leg that reaches the current node from the origin. */
  private objectRouteDirection(nodeId: string): ReturnType<NavigationEngine['effectiveDirection']> | undefined {
    const direction = this.effectiveDirection();
    if (direction !== 'bidirectional' || nodeId === this.originNodeId) return direction;
    const sides = this.directedDepthsFor(nodeId);
    const upstream = sides?.upstream !== undefined && sides.upstream <= this.depthLimits.upstream;
    const downstream = sides?.downstream !== undefined && sides.downstream <= this.depthLimits.downstream;
    if (upstream && downstream) return 'bidirectional';
    if (upstream) return 'upstream';
    return downstream ? 'downstream' : undefined;
  }

  private objectRouteNeighbors(nodeId: string): string[] {
    const direction = this.objectRouteDirection(nodeId);
    return direction ? this.directionalNeighbors(nodeId, direction) : [];
  }

  /** Whether `nodeId` lies on the other side of the origin than `focusId`, linked to it or not. */
  private crossesObjectLeg(focusId: string, nodeId: string): boolean {
    if (this.effectiveDirection() !== 'bidirectional' || nodeId === this.originNodeId) return false;
    const side = this.objectRouteDirection(focusId);
    return side !== 'bidirectional' && (side === undefined || this.directedDepthsFor(nodeId)?.[side] === undefined);
  }

  /**
   * Unfinished note-graph successors of `nodeId` ({@link worklistView}) or, reversed, the
   * unfinished nodes that can still reach it as a receiver ({@link liveSenders}). A non-bodied,
   * non-origin, unqueued neighbor is a carrier walked through on the same side (the bipartite
   * contraction of {@link enqueueHop}); a removed carrier ends the walk. Any other node is a
   * receiver: returned when unfinished (queued, or in scope and neither visited nor removed) and
   * never walked through.
   */
  private noteWalk(nodeId: string, allowed: ReadonlyArray<'upstream' | 'downstream'>, reversed: boolean): string[] {
    if (!this.graph.hasNode(nodeId)) return [];
    const out = new Set<string>();
    for (const side of this.sidesInsideBorder(nodeId, allowed)) {
      const followsInNeighbors = reversed ? side === 'downstream' : side === 'upstream';
      const step = (id: string) => (followsInNeighbors ? this.graph.inNeighbors(id) : this.graph.outNeighbors(id));
      const carriers = new Set<string>();
      const stack = step(nodeId);
      while (stack.length > 0) {
        const id = stack.pop()!;
        if (id === nodeId) continue;
        const node = this.nodeMap.get(id);
        if (!node) continue;
        const queued = this._agenda.has(id);
        if (queued || id === this.originNodeId || SCRIPT_TYPES.has(node.type)) {
          const unfinished = queued
            || (this.scopeNodeIds.has(id) && !this.visited.has(id) && !this.removedSet.has(id));
          if (unfinished && this.sidesInsideBorder(id, allowed).includes(side)) out.add(id);
          continue;
        }
        if (carriers.has(id) || this.removedSet.has(id)) continue;
        carriers.add(id);
        stack.push(...step(id));
      }
    }
    return Array.from(out);
  }

  /** Unfinished note-graph successors of `nodeId` ({@link worklistView}). */
  private noteSuccessors(nodeId: string, allowed: ReadonlyArray<'upstream' | 'downstream'>): string[] {
    return this.noteWalk(nodeId, allowed, false);
  }

  /**
   * Unfinished nodes whose hop could still cast a neighbor-prune vote (or a keep) on the edge into
   * `nodeId`: the {@link worklistView} walk in the reverse direction. A prune
   * ({@link recordBallot}) resolves once this is empty. A sender reachable only through `nodeId`
   * itself (a cycle) is never dispatched while the vote is pending; {@link getHopContext} resolves
   * such a vote when the agenda empties.
   */
  private liveSenders(nodeId: string): string[] {
    return this.noteWalk(nodeId, this.allowedNoteSides(), true);
  }

  /**
   * Records `focusId`'s ballot on the edge into `nodeId` and attempts resolution. One ballot per
   * sender: a later vote from the same sender replaces its earlier one. A vote is not a removal;
   * `nodeId` is cut only once {@link tryResolvePrunes} finds no live sender left that could still
   * name it.
   */
  private castBallot(nodeId: string, focusId: string, vote: 'prune' | 'keep'): void {
    if (this.recordBallot(nodeId, focusId, vote)) this.tryResolvePrunes([nodeId]);
  }

  /** Stores one sender's ballot without resolving it; false when `nodeId` is already removed. */
  private recordBallot(nodeId: string, focusId: string, vote: 'prune' | 'keep'): boolean {
    if (this.removedSet.has(nodeId)) return false;
    let ballots = this.pruneBallots.get(nodeId);
    if (!ballots) { ballots = new Map(); this.pruneBallots.set(nodeId, ballots); }
    ballots.set(focusId, vote);
    if (vote === 'prune') this.log?.debug(`[Prune] vote hop=${this.hopCount} via=${focusId} id=${nodeId}`);
    return true;
  }

  /**
   * Records the current focus's keep on `nodeId` ({@link castBallot}). It supersedes that sender's
   * own earlier prune vote, never a different sender's standing vote, which
   * `tryResolvePrunes` reads fresh from every ballot.
   */
  private resolveKept(nodeId: string): void {
    const focusId = this.currentFocusNodeId;
    // Only a hop being committed is a sender's decision; scheduling outside a commit is not, so the
    // status is the evidence that a sender is deciding; the focus alone is not.
    if (!focusId || this._status !== 'awaiting_findings' || !this.visited.has(focusId)) return;
    this.castBallot(nodeId, focusId, 'keep');
  }

  /**
   * Removes every node of `nodeIds` whose live senders have finished and whose ballots all read
   * `'prune'` ({@link castBallot}), as ONE removal proposal so the removed set depends on the set
   * of resolved prunes, never their order. A settled prune is final: the node is removed whatever
   * it supports, and `cutUnreachable` drops the open nodes that lose their path with it, here and
   * not at vote time ({@link removalSupport}).
   *
   * @param runEnded - The agenda is empty, so no remaining sender can be dispatched; the vote
   *   resolves on the ballots cast and unheard senders are logged.
   */
  private tryResolvePrunes(nodeIds: readonly string[], runEnded = false): void {
    const ready: Array<{ nodeId: string; voters: string[] }> = [];
    for (const nodeId of nodeIds) {
      const ballots = this.pruneBallots.get(nodeId);
      if (!ballots || ballots.size === 0) continue;
      if (this.removedSet.has(nodeId) || this.visited.has(nodeId)) {
        this.pruneBallots.delete(nodeId);
        continue;
      }
      const unheard = this.liveSenders(nodeId);
      if (unheard.length > 0) {
        if (!runEnded) continue;
        this.log?.debug(`[Prune] resolve at run end id=${nodeId} unheard=[${trunc(unheard.join(', '), LOG_TRUNC_CONTENT)}] — agenda empty, no sender left to dispatch`);
      }
      const voters = Array.from(ballots.keys());
      const pruneVoters = voters.filter(id => ballots.get(id) === 'prune');
      if (pruneVoters.length < voters.length) {
        // A keep is final: its ballots stay and a later prune loses; only the losing prunes settle.
        if (pruneVoters.length > 0) {
          for (const id of pruneVoters) ballots.delete(id);
          this.log?.debug(`[Prune] resolve id=${nodeId} kept votes=${pruneVoters.length}/${voters.length}`);
        }
        continue;
      }
      ready.push({ nodeId, voters });
    }
    if (ready.length === 0) return;
    const removal = this.removalSupport(this.removedSet, new Set([...this.removedSet, ...ready.map(r => r.nodeId)]));
    if (removal.rejection) {
      this.log?.debug(`[Prune] skipped invalid removal: ${removal.rejection}`);
      return;
    }
    for (const { nodeId } of ready) this.pruneBallots.delete(nodeId);
    const first = [...ready].sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1))[0];
    for (const { nodeId, voters } of ready) {
      this.removedSet.add(nodeId);
      this.dropQueued(nodeId);
      this.markNodeState(nodeId, 'prune', 'ai', 'bb_prune_neighbor', { viaNodeId: voters.at(-1) ?? nodeId, atHop: this.hopCount });
      if (!this.visited.has(nodeId) && SCRIPT_TYPES.has(this.nodeMap.get(nodeId)!.type) && this.scopeNodeIds.has(nodeId)) {
        this._totalNodes--;
        this.planHopsPruned++;
        this.log?.debug(`[Prune] prune_neighbor ${nodeId} — bodied scope node (total −1 → ${this._totalNodes})`);
      }
      this.log?.debug(`[Prune] resolve id=${nodeId} removed votes=${voters.length}/${voters.length}`);
    }
    this.cutUnreachable(first.voters.at(-1) ?? first.nodeId, removal);
  }

  /**
   * Re-attempts resolution for every neighbor prune still pending — the end of each hop, and once
   * more when the agenda empties ({@link tryResolvePrunes} `runEnded`).
   */
  private resolvePendingPrunes(runEnded = false): void {
    this.tryResolvePrunes(Array.from(this.pruneBallots.keys()), runEnded);
  }

  /**
   * Single funnel for all writes to the agenda. Enforces the bipartite agenda rule: only bodied
   * nodes (view/procedure/function) enter; non-bodied nodes are contracted, forwarding the authored
   * question to their bodied neighbors. `visitedRefs` guards against reference cycles.
   *
   * @param question - Authored reason for the visit; preserved verbatim when forwarded.
   * @param priority - Agenda priority (2 = routed, 3 = origin or follow-up).
   * @param opts - An options object by design: two flags are adjacent same-typed booleans with
   *   different semantics, and a positional transposition would compile silently while corrupting
   *   hop accounting. `carry` is required.
   */
  private enqueueHop(
    targetId: string,
    question: string,
    depth: number,
    priority: number,
    opts: {
      /**
       * The per-neighbor column decision for this hop (column-trace mode); BB tasks must not carry
       * any columns. Every caller states one explicitly — there is no "no opinion" carry.
       */
      readonly carry: ColumnCarry;
      /**
       * CT chain-continuation questions opened for `targetId` by the committing hop's
       * `column_flow` edges — carried onto the agenda entry itself so `<lineage_questions>`
       * renders only when this exact node is dispatched.
       */
      readonly lineageQuestions?: string[];
      /** Internal cycle guard for the recursive contraction step. */
      readonly visitedRefs?: Set<string>;
      /** Best depth already expanded for each carried context in this contraction walk. */
      readonly contractedContexts?: Map<string, number>;
      /**
       * Whether `targetId` was absent from {@link scopeNodeIds} before the caller's own mutations
       * this call (callers that pre-add to scope before enqueueing MUST pass this explicitly; the
       * live default only holds for callers that never touch scope themselves).
       */
      readonly freshScopeExpansion?: boolean;
      /** Existing task to attach instead of creating a new task. */
      readonly callerContext?: FunctionCallerContext;
      /** Source-qualified input context retained without asserting a local output mapping. */
      readonly sourceRefs?: readonly ScalarReturnTarget[];
      /** The accepted task's read/write leg; dual-role carriers never choose a side by guessing. */
      readonly traversalSide?: 'upstream' | 'downstream';
      readonly existingTaskId?: string;
      readonly parentTaskId?: string;
      /** Table that forwarded this task, the start table included. */
      readonly passthroughFromNodeId?: string;
      /** Set when a non-bodied carrier forwarded this task with no question of its own. */
      readonly forwardedWithoutQuestion?: true;
      /**
       * Whether this call is the bodied leaf of an accepted route through a non-bodied carrier
       * (a routed table contracts to its bodied writers) and may therefore extend the initial
       * seed after filter checks. Shared walk machinery — BB and CT behave alike.
       */
      readonly admitContractedBodiedTarget?: boolean;
      /**
       * Every node this call (and its contraction recursion) left un-enqueued, keyed by id:
       * `already_visited`/`already_pruned` for the visit-once skip, `not_enqueued` for an
       * out-of-scope or depth-limited contraction. The route commit turns settled entries into
       * `route_outcomes`, so a route with no effect is stated, never left `accepted:true`.
       */
      readonly dispositions?: Map<string, RouteSkipDisposition>;
    },
  ): void {
    const {
      carry,
      lineageQuestions,
      visitedRefs = new Set<string>(),
      contractedContexts = new Map<string, number>(),
      freshScopeExpansion = !this.scopeNodeIds.has(targetId),
      existingTaskId,
      callerContext,
      sourceRefs,
      traversalSide,
      parentTaskId,
      passthroughFromNodeId,
      forwardedWithoutQuestion,
      admitContractedBodiedTarget = false,
      dispositions,
    } = opts;
    if (!this.scopeNodeIds.has(targetId) && priority !== 3) {
      if (!admitContractedBodiedTarget || !this.canAdmitSqlNode(targetId, 'contraction')) {
        dispositions?.set(targetId, 'not_enqueued');
        this.log?.debug(`[Disposition] enqueue drop ${targetId} — out-of-scope target (priority=${priority}) via focus=${this.currentFocusNodeId ?? this.originNodeId ?? '(none)'}`);
        return;
      }
      const contractionBreach = this.depthBorderBreach(targetId, depth);
      if (contractionBreach !== null) {
        const via = this.currentFocusNodeId ?? this.originNodeId;
        this.log?.debug(`[Depth] contraction skipped hop=${this.hopCount} id=${targetId} ← ${via ?? '(none)'} `
          + `depth=${contractionBreach} cap=up:${this.depthLimits.upstream}/down:${this.depthLimits.downstream}`,
        );
        dispositions?.set(targetId, 'not_enqueued');
        return;
      }
      const admittedDepth = this.directedDepthFromOrigin(targetId)?.depth ?? depth;
      this.admitToScope(targetId, admittedDepth);
      this.log?.debug(`[Depth] contraction add beyond initial scope id=${targetId} depth=${admittedDepth} hop=${this.hopCount}`);
    }
    if (this.isDone(targetId, carry.kind === 'carry' ? carry.columns : undefined) || this.removedSet.has(targetId)) {
      const removed = this.removedSet.has(targetId);
      this.log?.debug(`[Disposition] enqueue skip ${targetId} — already ${removed ? 'removed' : 'visited'} via focus=${this.currentFocusNodeId ?? this.originNodeId ?? '(none)'} hop=${this.hopCount}`);
      dispositions?.set(targetId, removed ? 'already_pruned' : 'already_visited');
      return;
    }
    this.resolveKept(targetId);
    const node = this.nodeMap.get(targetId);
    if (!node) {
      this.log?.debug(`[Disposition] enqueue drop ${targetId} — absent from the loaded graph model`);
      return;
    }

    const activeColumns = carry.kind === 'carry' ? carry.columns.filter(Boolean) : carry.kind === 'scalar_return' ? [...new Set(carry.outputs.map(target => target.col))] : undefined;
    if (!this.tracer && activeColumns?.length) {
      throw new Error('BB agenda tasks must not carry active columns');
    }

    const pushAgenda = (task: { readonly id: string }): void => {
      this._agenda.push({ taskIds: [task.id], nodeId: targetId, priority, depth, activeColumns: this.agendaColumnsFor(carry, activeColumns), ...(this.carryToRecord(carry)), ...(lineageQuestions?.length ? { lineageQuestions } : {}) });
    };

    if (SCRIPT_TYPES.has(node.type)) {
      if (this.tracer && node.type === 'function' && !activeColumns?.length && !getNodeColumns(node.id, this.nodeMap, this.store ?? undefined)?.length) {
        question = `${question}${question ? '\n' : ''}No declared scalar caller output binding is available for this function. This visit does not resolve a caller's column contribution; do not invent function columns or return destinations.`;
      }
      const task = this.ensureExecutableTask(targetId, question, priority, activeColumns, existingTaskId, parentTaskId, carry.kind === 'scalar_return' ? carry.outputs : undefined, callerContext, sourceRefs, traversalSide, passthroughFromNodeId, forwardedWithoutQuestion);
      const alreadyQueued = this._agenda.has(targetId);
      pushAgenda(task);
      if (!alreadyQueued && freshScopeExpansion) {
        this._totalNodes++;
        this.log?.debug(`[Agenda] enqueue ${targetId} — out-of-scope expansion (total +1 → ${this._totalNodes})`);
      }
      return;
    }

    if (priority === 3) {
      const task = this.ensureExecutableTask(targetId, question, priority, activeColumns, existingTaskId, parentTaskId, carry.kind === 'scalar_return' ? carry.outputs : undefined, callerContext, sourceRefs, traversalSide);
      const alreadyQueued = this._agenda.has(targetId);
      pushAgenda(task);
      if (!alreadyQueued) {
        this._totalNodes++;
        this.log?.debug(`[Agenda] enqueue ${targetId} — non-bodied direct push (total +1 → ${this._totalNodes})`);
      }
      return;
    }

    if (visitedRefs.has(targetId)) return;
    const contextKey = JSON.stringify([
      targetId, carry.kind,
      carry.kind === 'carry' ? carry.columns.map(col => this.columnKey(col)).sort()
        : carry.kind === 'scalar_return' ? carry.outputs : [],
      question, parentTaskId, callerContext, traversalSide, sourceRefs, lineageQuestions,
    ]);
    const expandedDepth = contractedContexts.get(contextKey);
    if (expandedDepth !== undefined && expandedDepth <= depth) return;
    contractedContexts.set(contextKey, depth);
    visitedRefs.add(targetId);
    const ctCarried = this.tracer
      ? ((traversalSide ?? this.columnTraceDirection()) === 'downstream' ? this.agendaColumnsFor(carry, activeColumns) ?? [] : this.resolveActiveColumnsForNode(targetId, this.agendaColumnsFor(carry, activeColumns)) ?? [])
      : undefined;
    const carried = ctCarried ?? activeColumns;
    const forwardedCarry: ColumnCarry = { kind: 'carry', columns: carried ?? [] };
    // The carrier resolves the carried names to its own columns; an arrival whose column the
    // carrier does not hold is not an input of the bodied neighbour behind it, so its source ref
    // narrows with the columns.
    const carriedKeys = new Set((carried ?? []).map(col => this.columnKey(col)));
    const carriedRefs = sourceRefs?.filter(ref => carriedKeys.has(this.columnKey(ref.col)));
    this.markNodeState(targetId, 'passthrough', 'engine', 'non_bodied_passthrough', {
      columns: carried,
      viaNodeId: this.currentFocusNodeId ?? this.originNodeId ?? undefined,
      atHop: this.hopCount,
    });
    // An indirect column ends at its table (how/05); a question of the AI still goes on.
    if (this.tracer && !carried?.length && !question.trim()) return;
    const side = traversalSide ?? (this.tracer && carried?.length ? this.columnTraceDirection() : undefined);
    const atOrigin = targetId === this.originNodeId;
    // A bidirectional origin has no arriving side: each neighbour continues on every side it lies
    // on (a writer that also reads gets both).
    const bothSidesOfOrigin = !!side && !traversalSide && atOrigin && this.effectiveDirection() === 'bidirectional';
    const columnContinuation = side && !bothSidesOfOrigin ? new Set(this.directionalNeighbors(targetId, side)) : null;
    // Keep the downstream read task first when a delete-only writer is on both origin sides.
    const legs: Array<[string, typeof side]> = bothSidesOfOrigin
      ? (['downstream', 'upstream'] as const).flatMap(leg => this.directionalNeighbors(targetId, leg).map((nid): [string, typeof side] => [nid, leg]))
      : (atOrigin && traversalSide ? this.directionalNeighbors(targetId, traversalSide) : this.objectRouteNeighbors(targetId)).map(nid => [nid, side]);
    const startTable = atOrigin && node.type === 'table';
    for (const [nid, nidSide] of legs) {
      const neighbor = this.nodeMap.get(nid);
      // Only a walk toward the writers reaches `nid` through its delete: downstream, the same node
      // is a reader of `targetId`.
      const deleteOnly = !!this.tracer && (nidSide ?? this.columnTraceDirection()) === 'upstream' && this.isDeleteOnlyWrite(nid, targetId);
      const continues = !deleteOnly && (columnContinuation === null || columnContinuation.has(nid));
      const needsReAnchor = continues && neighbor && SCRIPT_TYPES.has(neighbor.type);
      // A table origin forwards the user's question. A relevance check is only for a table passed
      // through later, or for a delete-only writer reached through one.
      const forwardsReAnchor = needsReAnchor && !atOrigin && !this.bbDeleteOnlyPassthrough(nid, targetId);
      const reAnchor = deleteOnly && !startTable
        ? buildDeleteOnlyRelevanceCheck(targetId, nid, carried ?? [])
        : forwardsReAnchor
          ? buildPassthroughReAnchor(
            targetId, nid, Boolean(carried?.length), question.trim().length > 0,
            this.outputDefinitions?.(),
          )
          : '';
      if (!continues) {
        this.log?.debug(`[Agenda] ${deleteOnly ? 'delete-only relevance check' : 'question not forwarded'} hop=${this.hopCount} id=${nid} ← ${targetId} reason=${deleteOnly ? 'delete_only' : 'other_side'}`);
      }
      // Off the carried side a CT hop has no column to trace. A delete-only writer receives the
      // columns for recording its predicate as an indirect filter.
      if (!continues && !deleteOnly) continue;
      const forwarded = continues ? `${question}${reAnchor}` : startTable ? question : reAnchor;
      this.enqueueHop(nid, forwarded, depth + 1, priority, {
        carry: forwardedCarry, lineageQuestions: continues ? lineageQuestions : undefined,
        visitedRefs: new Set(visitedRefs), contractedContexts, parentTaskId, callerContext, sourceRefs: carriedRefs?.length ? carriedRefs : undefined,
        traversalSide: continues ? nidSide : undefined, admitContractedBodiedTarget, dispositions,
        passthroughFromNodeId: node.type === 'table' ? targetId : undefined,
        forwardedWithoutQuestion: forwardsReAnchor && !question.trim() ? true : undefined,
      });
    }
  }

  /** A BB writer needs one relevance check per mid-walk table, even with multiple questions. */
  public bbDeleteOnlyPassthrough(writerId: string, tableId: string): boolean {
    return !this.tracer && tableId !== this.originNodeId && this.nodeMap.get(tableId)?.type === 'table' && this.isDeleteOnlyWrite(writerId, tableId)
      && this.objectRouteDirection(tableId) !== 'downstream';
  }

  /**
   * Whether `writerId` writes `targetId` only by DELETE or TRUNCATE (the engine's `deleteOnly` edge
   * mark): the write removes rows and supplies no column data, so it owes no source for any column
   * of `targetId`. The node stays reachable and is analysed for its business logic.
   */
  private isDeleteOnlyWrite(writerId: string, targetId: string): boolean {
    this.deleteOnlyWrites ??= new Set(this.model.edges.filter(edge => edge.deleteOnly).map(edge => `${edge.source}→${edge.target}`));
    return this.deleteOnlyWrites.has(`${writerId}→${targetId}`);
  }

  /**
   * The tables a node writes: in CT the non-bodied carriers whose committed column ends it owes at
   * dispatch (a column a `column_flow` edge attributed to a carrier is answered by its producer); a
   * focus's set also selects the neighbor lines that carry column facts. Empty when the node writes
   * none.
   */
  private writtenCarrierIds(nodeId: string): Set<string> {
    const carriers = new Set<string>();
    if (!this.graph.hasNode(nodeId)) return carriers;
    for (const nid of this.graph.outNeighbors(nodeId)) {
      const neighbor = this.nodeMap.get(nid);
      if (neighbor && !SCRIPT_TYPES.has(neighbor.type)) carriers.add(nid);
    }
    return carriers;
  }

  /**
   * Resolves an authenticated local binding or keeps the qualified unresolved arrival; never a
   * restart.
   */
  private columnsForEntry(entry: AgendaEntry): string[] {
    const columns = entry.activeColumns ?? [];
    if (!this.tracer) return [];
    const tasks = entry.taskIds.flatMap(id => this.taskLedger.getTask(id) ?? []);
    const sides = this.arrivingSides(tasks);
    const [side] = sides;
    const direction = sides.size === 1 && side !== undefined
      ? side
      : this.effectiveDirection() === 'downstream' ? 'downstream' : 'upstream';
    if (direction === 'downstream') return [...columns];
    const refs = tasks.flatMap(task => task.kind === 'column_lineage' ? task.sourceRefs ?? [] : []);
    const carriers = this.writtenCarrierIds(entry.nodeId);
    const key = columnEndpointKeyFactory(this.nodeMap, this.identifierCaseSensitive);
    const wanted = new Set((refs.length ? refs : [entry.nodeId, ...carriers].flatMap(node => columns.map(col => ({ node, col })))).map(ref => key(ref.node, ref.col)));
    const bound = this.tracer.edges.filter(edge => edge.from_node === entry.nodeId
      && (wanted.has(key(edge.from_node, edge.from_col)) || wanted.has(key(edge.to_node, edge.to_col))))
      .map(edge => edge.from_col);
    return bound.length ? this.resolveActiveColumnsForNode(entry.nodeId, [...new Set(bound)]) ?? [...new Set(bound)] : [...columns];
  }

  /**
   * Derives one neighbor's continuation solely from the accepted flow or a qualified scalar
   * obligation. Routing prose and historical evidence cannot reactivate a terminal arrival.
   */
  private neighborCarryFor(nodeId: string, carryByNode: ReadonlyMap<string, ReadonlySet<string>>, callerContext?: FunctionCallerContext): ColumnCarry {
    if (!this.tracer) return { kind: 'carry', columns: [] };
    if (callerContext && !getNodeColumns(nodeId, this.nodeMap, this.store ?? undefined)?.length && this.validFunctionCallerContext(nodeId, callerContext)) {
      return { kind: 'scalar_return', outputs: [{ node: callerContext.node, col: callerContext.col }] };
    }
    const endpoints = [
      ...this.incomingColumnRefs(),
      ...(this.currentFocusNodeId ? this.tracer.activeColumns.map(col => ({ node: this.currentFocusNodeId!, col })) : []),
    ];
    const outputs = uniqueScalarReturnTargets(endpoints.flatMap(target => {
      if (!this.scopeNodeIds.has(target.node)) return [];
      const bound = resolveScalarReturnTarget(nodeId, target, this.nodeMap, this.store, this.model.identifierCaseSensitive);
      return bound ? [bound] : [];
    }), this.model.identifierCaseSensitive);
    if (outputs.length) return { kind: 'scalar_return', outputs };
    const byKey = new Map<string, string>();
    for (const col of carryByNode.get(nodeId) ?? []) if (!byKey.has(this.columnKey(col))) byKey.set(this.columnKey(col), col);
    const columns = [...byKey.values()];
    return { kind: 'carry', columns };
  }

  /**
   * Projects the authored carry onto an agenda entry when one is worth persisting. BB entries never
   * record one: the mode has no column channel and the snapshot schema refuses the field on a BB
   * agenda.
   */
  private carryToRecord(carry: ColumnCarry): { columnCarry?: ColumnCarry } {
    if (!this.tracer) return {};
    return { columnCarry: carry.kind === 'carry' ? { kind: 'carry', columns: [...carry.columns] } : { kind: 'scalar_return', outputs: carry.outputs.map(target => ({ ...target })) } };
  }

  /**
   * Projects the agenda entry's persisted `activeColumns` for one CT hop. With no caller column
   * opinion the entry still carries the tracer's non-empty target columns, copied (never by
   * reference) so one hop's edit cannot rewrite the frozen target set the CT target-column
   * invariant compares against.
   */
  private agendaColumnsFor(carry: ColumnCarry, activeColumns: string[] | undefined): string[] | undefined {
    if (!this.tracer) return undefined;
    if (carry.kind === 'scalar_return') return [...new Set(carry.outputs.map(target => target.col))];
    if (activeColumns !== undefined) return activeColumns;
    const fallback = this.tracer.targetColumns;
    return fallback ? [...fallback] : undefined;
  }

  /** Creates the typed task attached to a concrete agenda hop. */
  private ensureExecutableTask(
    nodeId: string,
    question: string,
    priority: number,
    activeColumns: string[] | undefined,
    existingTaskId?: string,
    parentTaskId: string | undefined = this.currentFocusTaskIds[0],
    returnTargets?: readonly ScalarReturnTarget[],
    callerContext?: FunctionCallerContext,
    sourceRefs?: readonly ScalarReturnTarget[],
    traversalSide?: 'upstream' | 'downstream',
    passthroughFromNodeId?: string,
    forwardedWithoutQuestion?: true,
  ): InvestigationTask {
    const existing = existingTaskId ? this.taskLedger.getTask(existingTaskId) : undefined;
    if (existing) return existing;
    return this.taskLedger.ensureTask(this.taskInputFor({
      source: priority === 2 ? 'model' : 'engine',
      question,
      nodeId,
      parentTaskId,
      createdHop: this.hopCount,
      ...(callerContext ? { callerContext } : {}),
      ...(traversalSide ? { traversalSide } : {}),
      ...(passthroughFromNodeId ? { passthroughFromNodeId } : {}),
      ...(forwardedWithoutQuestion ? { forwardedWithoutQuestion } : {}),
    }, 'analytical', activeColumns, returnTargets, sourceRefs));
  }

  /** Neighboring node attributes for hop routing, derived from `focusId`'s connections. */
  private buildNeighborList(focusId: string): HopNeighborDisclosure[] {
    const ids = Array.from(new Set([...this.graph.inNeighbors(focusId), ...this.graph.outNeighbors(focusId)]));
    const edgesByNeighbor = new Map<string, { primary: HopNeighborEdge; edges: HopNeighborEdge[] }>();
    for (const e of this.model.edges) {
      if (e.source !== focusId && e.target !== focusId) continue;
      const downstream = e.source === focusId;
      const other = downstream ? e.target : e.source;
      const edge: HopNeighborEdge = {
        edge_direction: downstream ? 'downstream' : 'upstream',
        edge_type: edgeApiType(e, this.nodeMap.get(e.source)?.type ?? ''),
      };
      const relations = edgesByNeighbor.get(other);
      if (!relations) {
        edgesByNeighbor.set(other, { primary: edge, edges: [edge] });
        continue;
      }
      const existing = relations.edges.find(candidate =>
        candidate.edge_direction === edge.edge_direction && candidate.edge_type === edge.edge_type);
      if (!existing) relations.edges.push(edge);
      // Keep the primary mutation or call paired with its own side, even if the node is also read.
      if (edge.edge_type !== 'read') relations.primary = existing ?? edge;
    }
    const originWrites = this.originWrittenCarrierIds();
    const focusWrites = this.writtenCarrierIds(focusId);
    return ids.map((nid): HopNeighborDisclosure => {
      const n = this.nodeMap.get(nid)!;
      const relations = edgesByNeighbor.get(nid);
      if (!relations) throw new Error('Hop neighbor has no model edge');
      const additionalEdges = relations.edges.filter(edge => edge !== relations.primary);
      // A table has no hop of its own, so this line is the only place its column facts reach the
      // model: the table the focus writes in BB and CT, a folded (visited) one in CT.
      const table = !SCRIPT_TYPES.has(n.type);
      const writtenTable = focusWrites.has(nid);
      const factsTable = writtenTable || (!!this.tracer && table && this.visited.has(nid));
      const columns = getNodeColumns(nid, this.nodeMap, this.store ?? undefined);
      const cols = this.tracer || writtenTable
        ? columns?.map(c => factsTable ? presentColumnCompact(c) : c.name)
        : undefined;
      const keys = table
        ? presentKeys(columns, n.uniqueKeys, (n.fks ?? []).filter(fk => {
          const referenced = resolveModelNodeId(`${quoteIdentifier(fk.refSchema)}.${quoteIdentifier(fk.refTable)}`, this.nodeMap, this.model.identifierCaseSensitive);
          return referenced === focusId || (referenced !== null && ids.includes(referenced));
        }), this.model.dbPlatform)
        : {};
      const attributedColumns = this.tracer
        ? this.tracer.determineActiveColumnsForCandidate(nid, this.columnTraceDirection(), this.columnRoots(), this.columnClosureDirection())
        : [];
      return {
        id: nid, s: n.schema, n: n.name, t: n.type,
        ...relations.primary,
        ...(additionalEdges.length ? { additional_edges: additionalEdges } : {}),
        ...(cols?.length ? { cols } : {}),
        ...keys,
        ...this.neighborCapabilities(focusId, nid),
        ...(this.visited.has(nid) ? { already_visited: true } : {}),
        ...(this.removedSet.has(nid) ? { already_removed: true } : {}),
        ...(attributedColumns.length ? { attributed_columns: attributedColumns } : {}),
        in_approved_scope: this.isInApprovedScope(focusId, nid, originWrites),
      };
    });
  }

  /** The approval-contract limit that holds an object outside the approved scope. */
  private outsideLimit(nodeId: string, focusId: string): 'excluded_schema' | 'excluded_type' | 'excluded_node' | 'out_of_direction' | 'depth_limit' {
    const { border } = this.admitsRoute(nodeId, this.nodeMap.get(nodeId)!, focusId);
    if (border.kind === 'excluded') return border.axis === 'schema' ? 'excluded_schema' : border.axis === 'type' ? 'excluded_type' : 'excluded_node';
    return border.kind === 'out_of_direction' ? 'out_of_direction' : 'depth_limit';
  }

  /** The served `in_approved_scope` flag. */
  private isInApprovedScope(focusId: string, nodeId: string, originWrites: ReadonlySet<string>): boolean {
    return this.outsideAdmission(nodeId, this.nodeMap.get(nodeId)!, focusId, originWrites)?.admitted ?? true;
  }

  /** An unvisited, unremoved neighbor the router admits: the only target of a question. */
  private isOpenRoutable(focusId: string, nodeId: string): boolean {
    const node = this.nodeMap.get(nodeId);
    return !!node && !this.visited.has(nodeId) && !this.removedSet.has(nodeId) && this.admitsRoute(nodeId, node, focusId).admitted;
  }

  /** Pruning needs an open, routable neighbor that is not queued, noted, origin or carrier. */
  private neighborCapabilities(focusId: string, nodeId: string): Pick<HopNeighborDisclosure, 'can_prune'> {
    return {
      can_prune: this.isOpenRoutable(focusId, nodeId)
        && !this._agenda.has(nodeId) && !this.memory.notedNodeIds.includes(nodeId)
        && nodeId !== this.originNodeId && !this.isCarrierInto(nodeId, focusId),
    };
  }

  /**
   * Column-edge endpoints the render does not hold, e.g. a read source or write target one hop past
   * the border. The sink disposition only iterates the render, so it never sees these. Empty in BB
   * (no tracer).
   */
  private columnEndpointsOutsideRender(render: ReadonlySet<string>): Set<string> {
    const outside = new Set<string>();
    for (const edge of this.tracer?.edges ?? []) {
      if (!render.has(edge.from_node)) outside.add(edge.from_node);
      if (!render.has(edge.to_node)) outside.add(edge.to_node);
    }
    return outside;
  }

  /**
   * Selects nodes no hop dispositioned that the render reaches only as a write sink. Scope admits a
   * node; only a hop dispositions one. Such a node was never analyzed, routed, contracted through
   * or pruned (BFS reached it). If it supplies nothing the render keeps (every edge into it is
   * written-to or EXEC'd) it is a side-effect sink. Peeling is iterative, so a sink chain goes as a
   * unit; a node that supplies a rendered node stays (a passthrough carrying the only path is
   * restored).
   *
   * @param columnBorder - Endpoints outside the render ({@link columnEndpointsOutsideRender}),
   *   classified by the same contract with two differences: an engine-written
   *   `non_bodied_passthrough` on a committed edge is not retention evidence, and border membership
   *   bypasses `removedSet`, so a pruned node still named on a committed edge is routed through the
   *   sink check here. Off the border every in-scope node is inside the approved schema set, so a
   *   schema opened through `excludeSchemas` is classified like one the GUI filter ticked.
   * @returns Ids to drop; reachable ones leave the render, border ones leave the delivered chain.
   */
  private undispositionedSinkIds(reachable: ReadonlySet<string>, columnBorder: ReadonlySet<string>): Set<string> {
    const candidates: string[] = [];
    for (const id of [...reachable, ...columnBorder]) {
      if (id === this.originNodeId) continue;
      const state = this.nodeStates.get(id);
      const onBorder = columnBorder.has(id);
      const engineRecord = onBorder && state?.source === 'engine' && state.reason === 'non_bodied_passthrough';
      const borderPruned = onBorder && state?.action === 'prune';
      if (state !== undefined && !engineRecord && !borderPruned) continue;
      if (this.taskLedger.investigationTasks.some(task => task.nodeId === id)) continue;
      if (!onBorder && this.tracer?.edges.some(edge =>
        edge.from_node === id || edge.to_node === id || edge.hop_node === id)) continue;
      candidates.push(id);
    }
    if (candidates.length === 0) return new Set();

    const render = new Set(reachable);
    const sinks = new Set<string>();
    for (let peeled = true; peeled;) {
      peeled = false;
      for (const id of candidates) {
        if (sinks.has(id)) continue;
        if (this.model.edges.some(e => e.source === id && render.has(e.target))) continue;
        sinks.add(id);
        render.delete(id);
        peeled = true;
      }
    }

    let stranded: string[] = [];
    for (let pass = sinks.size; pass >= 0; pass--) {
      const kept = bfsReachable(this.graph, this.originNodeId!, new Set([...this.removedSet, ...sinks]), undefined, this.scopeNodeIds);
      stranded = Array.from(reachable).filter(id => !sinks.has(id) && !kept.has(id));
      if (stranded.length === 0) return sinks;
      for (const id of stranded) for (const nid of this.graph.neighbors(id)) sinks.delete(nid);
    }
    this.log?.debug(`[Disposition] sink trim abandoned — ${stranded.length} node(s) still stranded (${trunc(stranded.join(', '), 200)})`);
    return new Set();
  }

  /**
   * Packages exploration records into the final presentation topology.
   *
   * @throws When the exploration is not `complete`: a result exists only once no agenda entry and
   *   no focus is left.
   */
  public getResult(): SmResult {
    if (this._status !== 'complete') {
      throw new Error(`Exploration result requested in status '${this._status}': a result exists only for a complete exploration.`);
    }
    const mem = this.memory.getResult();

    const reachableNodeIds = bfsReachable(this.graph, this.originNodeId!, this.removedSet, undefined, this.scopeNodeIds);
    const finalNodeIds = new Set<string>(reachableNodeIds);
    finalNodeIds.add(this.originNodeId!);

    const columnBorder = this.columnEndpointsOutsideRender(finalNodeIds);
    const undispositioned = this.undispositionedSinkIds(finalNodeIds, columnBorder);
    const borderSinks = new Set<string>();
    for (const id of columnBorder) if (undispositioned.delete(id)) borderSinks.add(id);
    this.renderDroppedIds = new Set(undispositioned);
    if (borderSinks.size > 0) {
      this.log?.debug(`[Disposition] getResult withholds ${borderSinks.size} column-chain endpoint(s) — ${trunc(Array.from(borderSinks).join(', '), 200)} (past the render border, never analyzed, routed, contracted or pruned, and supplying nothing the render keeps)`);
    }
    if (undispositioned.size > 0) {
      for (const id of undispositioned) finalNodeIds.delete(id);
      this.log?.debug(`[Disposition] getResult drops ${undispositioned.size} undispositioned sink node(s) — ${trunc(Array.from(undispositioned).join(', '), 200)} (in scope, never analyzed, routed, contracted or pruned, and supplying nothing the render keeps)`);
    }

    // A column trace shows an object only with a delivered column. The origin always stays.
    const columnAspect = this.tracer?.deliveredState(borderSinks, this.columnRoots(), this.columnClosureDirection(), this.log, finalNodeIds) ?? null;
    const columnless = columnAspect ? [...finalNodeIds].filter(id => id !== this.originNodeId && !columnAspect.edges.some(edge => [edge.from_node, edge.to_node, edge.hop_node].includes(id))) : [];
    if (columnless.length > 0) {
      for (const id of columnless) { finalNodeIds.delete(id); undispositioned.add(id); this.renderDroppedIds.add(id); }
      this.log?.debug(`[Disposition] getResult leaves out ${columnless.length} node(s) without a delivered column — ${trunc(columnless.join(', '), 200)}`);
    }

    const orphaned = Array.from(this.scopeNodeIds).filter(
      id => !finalNodeIds.has(id) && !this.removedSet.has(id) && !undispositioned.has(id));
    if (orphaned.length > 0) {
      for (const id of orphaned) this.renderDroppedIds.add(id);
      this.log?.debug(`[Disposition] getResult drops ${orphaned.length} scope node(s) unreachable from origin under removedSet — ${trunc(orphaned.join(', '), 200)} (orphaned by a prune; never dispositioned themselves)`);
    }

    const droppedSlots = mem.detail_slots.filter(slot => !finalNodeIds.has(slot.nodeId) && !undispositioned.has(slot.nodeId));
    if (droppedSlots.length > 0) {
      this.log?.debug(`[Disposition] getResult drops ${droppedSlots.length} analyzed detail slot(s) unreachable from origin under removedSet/scope — ${trunc(droppedSlots.map(s => s.nodeId).join(', '), 200)} (conservation delta; expected empty)`);
    }

    const finalEdges: Array<[string, string, string]> = [];
    const outsideWriters: Record<string, string[]> = {};
    const outsideReaders: Record<string, string[]> = {};
    const prunedWriters: Record<string, string[]> = {};
    for (const e of this.model.edges) {
      if (!this.graph.hasEdge(e.source, e.target)) continue;
      const kind = edgeApiType(e, this.nodeMap.get(e.source)?.type ?? '');
      if (finalNodeIds.has(e.source) && finalNodeIds.has(e.target)) {
        finalEdges.push([e.source, e.target, kind]);
      } else if (!carriesData(kind)) {
        continue;
      } else if (finalNodeIds.has(e.target)) {
        const writers = this.scopeNodeIds.has(e.source) ? prunedWriters : outsideWriters;
        (writers[e.target] ??= []).push(e.source);
      } else if (finalNodeIds.has(e.source)) {
        // The entry alone says a reader exists: one on an upstream side or in scope stays unnamed.
        const named = (outsideReaders[e.source] ??= []);
        if (!this.scopeNodeIds.has(e.target) && this.onDownstreamSide(e.source)) named.push(e.target);
      }
    }
    for (const writers of [outsideWriters, outsideReaders, prunedWriters]) {
      for (const [id, ids] of Object.entries(writers)) {
        writers[id] = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
      }
    }

    const symmetrizedEdges: Array<[string, string, string]> = [];
    for (const [s, t, ty] of finalEdges) { symmetrizedEdges.push([s, t, ty], [t, s, ty]); }
    const depthMap = bfsDepthMap(symmetrizedEdges, this.originNodeId!);
    const sortedIds = Array.from(finalNodeIds).sort((a, b) => (depthMap.get(a) ?? 999) - (depthMap.get(b) ?? 999));

    const sections: Array<{ label: string; node_ids: string[] }> = [];
    const maxDepth = Math.max(...Array.from(depthMap.values()), 0);
    for (let i = 0; i <= maxDepth; i++) {
      const idsAtDepth = sortedIds.filter(id => depthMap.get(id) === i);
      if (idsAtDepth.length > 0) {
        sections.push({ label: i === 0 ? 'Origin' : `Stage ${i}`, node_ids: idsAtDepth });
      }
    }

    const targets = new Set(this.tracer?.targetColumns.map(name => this.columnKey(name)));
    const origin = this.nodeMap.get(this.originNodeId!);
    const catalogTargets = new Set(this.tracer?.targetColumns.map(name => this.identifierKey(name)));
    const isComputed = (col: ColumnDef) => origin?.type === 'table' && col.extra === 'COMPUTED';
    const originColumns = catalogTargets.size ? getNodeColumns(this.originNodeId!, this.nodeMap, this.store ?? undefined) : undefined;
    const hierarchyTargets = new Set(originColumns?.filter(col => col.type.toLowerCase() === 'hierarchyid'
      && catalogTargets.has(this.identifierKey(col.name))).map(col => this.identifierKey(col.name)));
    const name = `(?:${ANY_IDENT.source}|"(?:""|[^"])+")`;
    const nonValueFirstArg = 'DATEADD|DATEDIFF|DATEDIFF_BIG|DATENAME|DATEPART|DATETRUNC|DATE_BUCKET|(?:TRY_)?CONVERT';
    const noColumn = `(?:${nonValueFirstArg})\\s*\\(\\s*${name}|AS\\b\\s*${name}`;
    const call = `(?<call>(?:${name}\\s*\\.\\s*)*${name})\\s*\\((?<emptyArgs>\\s*\\))?`;
    const identRe = new RegExp(`${noColumn}|${call}|${PASS1_CLEANSE_RE.source}|${name}`, 'giu');
    const usesTarget = (col: ColumnDef) => {
      for (const match of joinSqlLines(col.computedExpression ?? '').matchAll(identRe)) {
        const calledName = match.groups?.call;
        if (!calledName) {
          if (targets.has(this.columnKey(match[0]))) return true;
          continue;
        }
        // SQL Server's hierarchyid.GetLevel() is instance-only, zero-argument and case-sensitive.
        // SQL Server rejects the call as ambiguous when a like-named scalar function also exists.
        if (!hierarchyTargets.size || !match.groups?.emptyArgs) continue;
        const parts = splitSqlName(calledName).map(part => stripBrackets(part.trim()));
        if (parts.length !== 2 || parts[1] !== 'GetLevel' || !hierarchyTargets.has(this.identifierKey(parts[0]))) continue;
        const functionId = `${quoteIdentifier(parts[0])}.${quoteIdentifier(parts[1])}`;
        if (this.nodeMap.get(this.identifierKey(functionId))?.type === 'function') continue;
        const functionBound = col.expressionDependencies?.some(dep => {
          if (dep.externalSource !== undefined) return false;
          const ref = splitSqlName(dep.reference).map(part => this.identifierKey(stripBrackets(part)));
          return ref.length === 2 && ref[0] === this.identifierKey(parts[0]) && ref[1] === this.identifierKey(parts[1]);
        });
        if (!functionBound) return true;
      }
      return false;
    };
    const usesTargetColumn = (col: ColumnDef) => {
      if (!origin || !isComputed(col) || this.effectiveDirection() === 'upstream') return false;
      // Older DMV results may identify only the referenced object. Such rows do not say
      // which local columns occur in its arguments. Keep the text fallback for that shape.
      let hasColumnReferences = false;
      for (const dep of col.expressionDependencies ?? []) {
        const parts = splitSqlName(dep.reference).map(part => this.identifierKey(stripBrackets(part)));
        if (dep.externalSource !== undefined || parts.length !== 3) continue;
        hasColumnReferences = true;
        if (parts[0] === this.identifierKey(origin.schema) && parts[1] === this.identifierKey(origin.name)
          && catalogTargets.has(parts[2])) return true;
      }
      return !hasColumnReferences && usesTarget(col);
    };
    const targetColumnDefaults = originColumns?.filter(col => catalogTargets.has(this.identifierKey(col.name))
      ? col.defaultExpression || isComputed(col)
      : usesTargetColumn(col))
      .map(col => [presentColumnCompact(col), isComputed(col) && col.computedExpression].filter(Boolean).join(' AS '));
    return {
      status: 'complete',
      ...(targetColumnDefaults?.length ? { targetColumnDefaults } : {}),
      originNodeId: this.originNodeId!,
      direction: this.effectiveDirection(),
      fullNodes: Array.from(finalNodeIds).map(id => {
        const n = this.nodeMap.get(id)!;
        // A table has no hop, so synthesis learns its row grain from these keys. An object trace
        // only prints the computed columns, so it keeps their catalog spelling.
        const keys = SCRIPT_TYPES.has(n.type) ? undefined : presentKeys(
          getNodeColumns(id, this.nodeMap, this.store ?? undefined), n.uniqueKeys, [], this.model.dbPlatform);
        return { id: n.id, s: n.schema, n: n.name, t: n.type, keys, computed: computedColumns(n, !columnAspect || this.model.identifierCaseSensitive) };
      }),
      edges: finalEdges,
      ...(Object.keys(outsideWriters).length > 0 ? { outsideWriters } : {}),
      ...(Object.keys(outsideReaders).length > 0 ? { outsideReaders } : {}),
      ...(Object.keys(prunedWriters).length > 0 ? { prunedWriters } : {}),
      suggested_sections: sections,
      detail_slots: mem.detail_slots.filter(slot => finalNodeIds.has(slot.nodeId)),
      node_states: Array.from(this.nodeStates.values()),
      columnAspect,
    };
  }

  /** Saves the dispatch counters only for resumption, keeping ordinary run records unchanged. */
  public toCheckpoint(): SmState {
    const snapshot = this.toJSON();
    if ((this._status !== 'awaiting_findings' && this._status !== 'complete') || snapshot.engineInternals.heldFinding) {
      throw new InvalidEngineCheckpointError(['status']);
    }
    snapshot.engineInternals.progress = {
      planHopsPruned: this.planHopsPruned,
      hopStart: this.hopStart && { ...this.hopStart },
      lastHopDelta: { ...this.lastHopDelta },
    };
    return snapshot;
  }

  /**
   * Restores a dispatched focus or a finished walk. The caller must authorize the same model,
   * filter and scope before supplying a trusted checkpoint, then bind the session classification.
   */
  public restoreCheckpoint(input: unknown): void {
    const parsed = NavigationCheckpointSchema.safeParse(input);
    if (!parsed.success) throw new InvalidEngineCheckpointError(['snapshot']);
    const state = parsed.data;
    const saved = state.engineInternals;
    const finished = state.status === 'complete';
    const noHops = finished && state.hopCount === 0;
    // A final self-prune clears the live focus. Its committed disposition identifies that hop.
    const selfPruned = finished && saved.lastHopVerdict === 'prune';
    const focus = noHops ? saved.originNodeId : selfPruned
      ? state.nodeStates.find(node => node.reason === 'submitted_prune' && node.atHop === state.hopCount)?.nodeId
      : state.currentFocusNodeId;
    if (this._status !== 'created' || (!finished && !state.hopCount)
      || state.identifierCaseSensitive !== this.identifierCaseSensitive
      || (saved.progress.hopStart === null) !== noHops
      || (noHops && (state.currentFocusNodeId !== null || saved.lastHopVerdict !== null
        || !saved.investigationTasks.length
        || saved.investigationTasks.some(task => task.status !== 'resolved' || task.resolvedHop !== 0)))
      || saved.initSnapshot.origin !== saved.originNodeId
      || (saved.initSnapshot.analysisMode === 'ct') !== !!state.columnAspect
      || !focus || !state.visited.includes(focus)
      || (selfPruned && (state.currentFocusNodeId !== null || !state.removedSet.includes(focus)))
      || state.scopeNodeIds.some(id => !this.nodeMap.has(id))) {
      throw new InvalidEngineCheckpointError(['engineInternals']);
    }

    // Rebuild both task indexes with the same identity rules as a live walk.
    const ledger = new TaskLedger(this.identifierCaseSensitive);
    for (const task of saved.investigationTasks) {
      if (ledger.getTask(task.id) || ledger.ensureTask(task).id !== task.id) {
        throw new InvalidEngineCheckpointError(['engineInternals.investigationTasks']);
      }
      ledger.setTaskStatus(task.id, task.status, task.resolvedHop);
    }
    const scope = new Set(state.scopeNodeIds);
    if (state.scopeSize !== scope.size || state.agendaSize !== state.agenda.length
      || !scope.has(focus) || (saved.currentFocusTaskIds.length === 0) !== noHops
      || (finished && state.agendaSize !== 0)
      || saved.currentFocusTaskIds.some(id => ledger.getTask(id)?.status !== (finished ? 'resolved' : 'active'))
      || new Set(state.agenda.map(entry => entry.nodeId)).size !== state.agendaSize
      || state.agenda.some(entry => !scope.has(entry.nodeId)
        || entry.taskIds.some(id => !ledger.getTask(id)))) {
      throw new InvalidEngineCheckpointError(['agenda']);
    }

    this.taskLedger = ledger;
    for (const entry of state.agenda) this._agenda.push(entry);
    this.memory.restoreFromJSON(state.memory);
    this.initSnapshot = saved.initSnapshot;
    this.originNodeId = saved.originNodeId;
    this._direction = saved.direction;
    this.scopeNodeIds = scope;
    this.visited = new Set(state.visited);
    this.removedSet = new Set(state.removedSet);
    this.nodeStates = new Map(state.nodeStates.map(node => [node.nodeId, node]));
    this.pruneBallots = new Map(saved.pruneBallots.map(({ nodeId, votes }) =>
      [nodeId, new Map(votes.map(({ senderId, vote }) => [senderId, vote]))]));
    this.depthBudget = saved.depthBudget;
    this.depthEnforcement = saved.depthEnforcement;
    this.depthLimits = {
      upstream: saved.depthLimits.upstream ?? Infinity,
      downstream: saved.depthLimits.downstream ?? Infinity,
    };
    this.depthFromOrigin = new Map(saved.depthFromOrigin);
    this.budgetExpansions = saved.budgetExpansions;
    this._bodiedScopeSize = saved.bodiedScopeSize;
    this._totalNodes = saved.totalNodes;
    this.sessionAllowedSchemas = new Set(saved.sessionAllowedSchemas);
    this.excludedTypes = new Set(saved.excludedTypes);
    this.excludedSchemas = new Set(saved.excludedSchemas);
    this.excludedNodeIds = new Set(saved.excludedNodeIds);
    this.currentFocusNodeId = state.currentFocusNodeId;
    this.currentFocusQuestion = saved.currentFocusQuestion;
    this._pendingLineageQuestions = state.lineageQuestionsLastHop ?? [];
    this.currentFocusTaskIds = saved.currentFocusTaskIds;
    this._discoverySummary = saved.discoverySummary;
    this.hopCount = state.hopCount;
    this.planHopsPruned = saved.progress.planHopsPruned;
    this.hopStart = saved.progress.hopStart;
    this.lastHopDelta = saved.progress.lastHopDelta;
    this.archiveChars = saved.archiveChars;
    this.lastHopDetailChars = saved.lastHopDetailChars;
    this.lastHopSummaryChars = saved.lastHopSummaryChars;
    this.lastHopVerdict = saved.lastHopVerdict;
    this.lastHopColumnFlowEntries = saved.lastHopColumnFlowEntries;
    this.lastRoutedNew = saved.lastRoutedNew;
    this.lastRoutedRejected = saved.lastRoutedRejected;
    if (state.columnAspect) {
      this.graph = columnTraceGraph(this.modelGraph, this.model);
      this.tracer = new ColumnTracer(state.columnAspect.target_columns, state.columnAspect,
        this.identifierCaseSensitive);
    }
    this._status = state.status;
  }

  /**
   * Emits the serializable active map state used by diagnostics and the presentation artifact's run
   * record.
   *
   * @returns Plain object suitable for JSON output routines.
   */
  public toJSON(): SmState {
    const snapshot: SmState = {
      identifierCaseSensitive: this.identifierCaseSensitive,
      snapshotVersion: this.taskLedger.investigationTasks.some(task => task.kind === 'column_lineage' && task.returnTargets) || this._agenda.entries.some(entry => entry.columnCarry?.kind === 'scalar_return') ? 2 : 1,
      columnAspect: this.tracer?.state ?? null,
      status: this._status,
      hopCount: this.hopCount,
      scopeSize: this.scopeNodeIds.size,
      scopeNodeIds: Array.from(this.scopeNodeIds),
      visited: Array.from(this.visited),
      removedSet: Array.from(this.removedSet),
      nodeStates: Array.from(this.nodeStates.values()),
      agendaSize: this._agenda.length,
      agenda: this._agenda.entries.map(cloneAgendaEntry),
      currentFocusNodeId: this.currentFocusNodeId,
      memory: this.memory.toJSON(),
      engineInternals: this.serializeInternals(),
      ...(this.renderDroppedIds.size > 0 ? { renderDroppedNodeIds: Array.from(this.renderDroppedIds) } : {}),
      ...(this.tracer ? { lineageQuestionsLastHop: [...this._pendingLineageQuestions] } : {}),
    };
    try {
      return parseNavigationSnapshot(snapshot);
    } catch (err) {
      if (err instanceof InvalidEngineCheckpointError) {
        this.log?.error('engine', err);
      }
      throw err;
    }
  }

  /**
   * Flattens the engine's private working state into a serializable projection (maps and sets
   * become arrays); the companion to {@link toJSON}'s top-level fields.
   */
  private serializeInternals(): EngineInternalsSnapshot {
    const heldFinding = this.heldFindingDraft.get();
    const heldAuth = this.heldFindingDraft.getAuthorization();
    return {
      originNodeId: this.originNodeId,
      direction: this._direction,
      depthBudget: this.depthBudget,
      depthEnforcement: this.depthEnforcement,
      depthLimits: {
        upstream: Number.isFinite(this.depthLimits.upstream) ? this.depthLimits.upstream : null,
        downstream: Number.isFinite(this.depthLimits.downstream) ? this.depthLimits.downstream : null,
      },
      depthFromOrigin: Array.from(this.depthFromOrigin.entries()),
      budgetExpansions: this.budgetExpansions.map(b => ({ ...b })),
      bodiedScopeSize: this._bodiedScopeSize,
      totalNodes: this._totalNodes,
      userSchemas: Array.from(this.userSchemas),
      sessionAllowedSchemas: Array.from(this.sessionAllowedSchemas),
      excludedTypes: Array.from(this.excludedTypes),
      excludedSchemas: Array.from(this.excludedSchemas),
      excludedNodeIds: Array.from(this.excludedNodeIds),
      guiHiddenTypes: Array.from(this.guiHiddenTypes),
      currentFocusQuestion: this.currentFocusQuestion,
      currentFocusTaskIds: [...this.currentFocusTaskIds],
      discoverySummary: this._discoverySummary,
      archiveChars: this.archiveChars,
      lastHopDetailChars: this.lastHopDetailChars,
      lastHopSummaryChars: this.lastHopSummaryChars,
      lastHopVerdict: this.lastHopVerdict,
      lastHopColumnFlowEntries: this.lastHopColumnFlowEntries,
      lastRoutedNew: this.lastRoutedNew,
      lastRoutedRejected: this.lastRoutedRejected,
      investigationTasks: this.taskLedger.investigationTasks.map(task => ({ ...task })),
      initSnapshot: this.initSnapshot,
      continuationVersion: 1,
      pruneBallots: [...this.pruneBallots].map(([nodeId, votes]) => ({ nodeId, votes: [...votes].map(([senderId, vote]) => ({ senderId, vote })) })),
      heldFinding: heldFinding && heldAuth ? {
        focusId: heldAuth.focusId, hop: heldAuth.hop, mode: heldAuth.mode,
        failed: [...heldAuth.failed],
        finding: structuredClone(heldFinding),
      } : null,
    };
  }
}
