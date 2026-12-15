import { z } from 'zod';
import { ColumnTransformClassSchema } from '../../engine/shared/bridgeContract';
import { bothSidesClosed } from '../../engine/shared/explorationDepthContract';
import { heldHopFindingSchemaForMode } from '../tools/toolSchemas';
import { FaultLocationSchema } from '../support/toolErrorEnvelope';

/** Stable failure of the navigation-snapshot shape check; engine invariants use error status. */
export class InvalidEngineCheckpointError extends Error {
  public readonly code = 'invalid_engine_checkpoint' as const;
  /** Validation paths safe to include in debug output without checkpoint values. */
  public readonly issuePaths: readonly string[];
  /** Original parser failure retained for internal diagnostics. */
  public readonly cause: unknown;

  public constructor(issuePaths: readonly string[], options?: { readonly cause?: unknown }) {
    super('The saved exploration state is invalid or incompatible. Start a new analysis.');
    this.name = 'InvalidEngineCheckpointError';
    this.issuePaths = [...issuePaths];
    this.cause = options?.cause;
  }

  /** Safe debug detail containing paths only, never persisted checkpoint values. */
  public get diagnostic(): string {
    return this.issuePaths.length > 0 ? this.issuePaths.join(', ') : '(root)';
  }
}

const NonEmptyString = z.string().min(1);
const NonNegativeInt = z.number().int().nonnegative();
const NonEmptyStrings = z.array(NonEmptyString).min(1);
const NonEmptyStringTuple = z.tuple([NonEmptyString], NonEmptyString);
const DepthLevelsSchema = z.union([NonNegativeInt, z.literal('all')]);

const DepthSideValueSchema = z.object({
  levels: DepthLevelsSchema,
  exactness: z.enum(['exact', 'approximate']),
}).strict();

/** Per-side depth record: required, both sides, no "unstated" side. */
const DepthIntentSchema = z.object({
  upstream: DepthSideValueSchema,
  downstream: DepthSideValueSchema,
}).strict().refine(intent => !bothSidesClosed(intent.upstream, intent.downstream), {
  message: 'Depth cannot be 0 in both directions.',
});

const ColumnEdgeSchema = z.object({
  hop_node: NonEmptyString,
  hop: NonNegativeInt,
  from_node: NonEmptyString,
  from_col: NonEmptyString,
  to_node: NonEmptyString,
  to_col: NonEmptyString,
  transforms: z.array(ColumnTransformClassSchema).optional(),
  note: z.string().optional(),
}).strict();

const ColumnAspectSchema = z.object({
  target_columns: NonEmptyStrings,
  active_columns: z.array(NonEmptyString),
  edges: z.array(ColumnEdgeSchema),
}).strict();

const NodeStateSchema = z.object({
  nodeId: NonEmptyString,
  action: z.enum(['analyze', 'passthrough', 'prune']),
  source: z.enum(['ai', 'engine', 'user']),
  reason: z.enum([
    'submitted_analyze',
    'submitted_passthrough',
    'submitted_prune',
    'bb_prune_neighbor',
    'user_pass_filter',
    'non_bodied_passthrough',
  ]),
  columns: z.array(NonEmptyString).optional(),
  viaNodeId: NonEmptyString.optional(),
  atHop: NonNegativeInt.optional(),
}).strict();

const DetailSlotSchema = z.object({
  nodeId: NonEmptyString,
  schema: z.string(),
  name: NonEmptyString,
  type: NonEmptyString,
  sections: z.array(z.object({ angle: z.enum(['business', 'technical']), text: NonEmptyString }).strict()),
  summary: z.string(),
  reason_for_visit: NonEmptyString.optional(),
}).strict();

const MemorySnapshotSchema = z.object({
  userQuestion: z.string(),
  detailSlots: z.record(z.string(), DetailSlotSchema),
  slotCount: NonNegativeInt,
  missionBrief: z.string(),
  scopeNotes: z.array(z.string()).default([]),
  verdictCounts: z.object({
    analyze: NonNegativeInt,
    passthrough: NonNegativeInt,
  }).strict(),
  recentRejections: z.array(z.object({
    nodeId: NonEmptyString.optional(),
    reason: NonEmptyString,
    atHop: NonNegativeInt,
    faults: z.array(FaultLocationSchema).optional(),
  }).strict()).max(8),
}).strict();

const BbTaskSchema = z.object({
  id: NonEmptyString,
  kind: z.enum(['root', 'analytical']),
  source: z.enum(['mission', 'model', 'engine']),
  question: z.string(),
  nodeId: NonEmptyString.optional(),
  parentTaskId: NonEmptyString.optional(),
  traversalSide: z.enum(['upstream', 'downstream']).optional(),
  passthroughFromNodeId: NonEmptyString.optional(),
  forwardedWithoutQuestion: z.literal(true).optional(),
  status: z.enum(['pending', 'active', 'resolved']),
  createdHop: NonNegativeInt,
  resolvedHop: NonNegativeInt.optional(),
  callerContext: z.object({ node: NonEmptyString, col: NonEmptyString, callerTaskId: NonEmptyString, ddlHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();

const ScalarReturnTargetSchema = z.object({ node: NonEmptyString, col: NonEmptyString }).strict();
const ScalarReturnTargetsSchema = z.array(ScalarReturnTargetSchema).min(1);

const CtTaskSchema = z.object({
  id: NonEmptyString,
  kind: z.literal('column_lineage'),
  source: z.enum(['mission', 'model', 'engine']),
  question: z.string(),
  nodeId: NonEmptyString.optional(),
  parentTaskId: NonEmptyString.optional(),
  traversalSide: z.enum(['upstream', 'downstream']).optional(),
  passthroughFromNodeId: NonEmptyString.optional(),
  forwardedWithoutQuestion: z.literal(true).optional(),
  activeColumns: NonEmptyStringTuple,
  sourceRefs: z.array(ScalarReturnTargetSchema).min(1).optional(),
  returnTargets: ScalarReturnTargetsSchema.optional(),
  status: z.enum(['pending', 'active', 'resolved']),
  createdHop: NonNegativeInt,
  resolvedHop: NonNegativeInt.optional(),
  callerContext: z.object({ node: NonEmptyString, col: NonEmptyString, callerTaskId: NonEmptyString, ddlHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();

const InvestigationTaskSchema = z.discriminatedUnion('kind', [BbTaskSchema, CtTaskSchema]);

/** Resolved scope and depth shared by approval proposals and engine snapshots. */
export const InitSnapshotSchema = z.discriminatedUnion('analysisMode', [
  z.object({
    question: z.string(),
    origin: NonEmptyString,
    analysisMode: z.literal('bb'),
    direction: z.enum(['upstream', 'downstream', 'bidirectional']),
    depthIntent: DepthIntentSchema,
    mission_brief: z.string().optional(),
  }).strict(),
  z.object({
    question: z.string(),
    origin: NonEmptyString,
    analysisMode: z.literal('ct'),
    targetColumns: NonEmptyStringTuple,
    direction: z.enum(['upstream', 'downstream', 'bidirectional']),
    depthIntent: DepthIntentSchema,
    mission_brief: z.string().optional(),
  }).strict(),
]);

const ColumnCarrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('carry'), columns: z.array(NonEmptyString) }).strict(),
  z.object({ kind: z.literal('scalar_return'), outputs: ScalarReturnTargetsSchema }).strict(),
]);

const AgendaEntrySchema = z.object({
  taskIds: NonEmptyStrings,
  nodeId: NonEmptyString,
  priority: NonNegativeInt,
  depth: NonNegativeInt,
  activeColumns: z.array(NonEmptyString).optional(),
  columnCarry: ColumnCarrySchema.optional(),
  lineageQuestions: NonEmptyStrings.optional(),
}).strict();

const EngineInternalsSchema = z.object({
  originNodeId: NonEmptyString.nullable(),
  direction: z.enum(['upstream', 'downstream', 'bidirectional']),
  depthBudget: NonNegativeInt.nullable(),
  depthEnforcement: z.enum(['strict', 'silent']),
  depthLimits: z.object({
    upstream: NonNegativeInt.nullable(),
    downstream: NonNegativeInt.nullable(),
  }).strict().optional(),
  depthFromOrigin: z.array(z.tuple([NonEmptyString, NonNegativeInt])),
  budgetExpansions: z.array(z.object({ nodeId: NonEmptyString, depth: NonNegativeInt, atHop: NonNegativeInt }).strict()),
  bodiedScopeSize: NonNegativeInt,
  totalNodes: NonNegativeInt,
  userSchemas: z.array(z.string()),
  sessionAllowedSchemas: z.array(z.string()),
  excludedTypes: z.array(NonEmptyString),
  excludedSchemas: z.array(NonEmptyString),
  excludedNodeIds: z.array(NonEmptyString),
  guiHiddenTypes: z.array(NonEmptyString),
  passNodeIds: z.array(NonEmptyString),
  currentFocusQuestion: z.string().nullable(),
  currentFocusTaskIds: z.array(NonEmptyString),
  discoverySummary: z.string().nullable(),
  archiveChars: NonNegativeInt,
  lastHopDetailChars: NonNegativeInt,
  lastHopSummaryChars: NonNegativeInt,
  lastHopVerdict: z.enum(['analyze', 'passthrough', 'prune']).nullable(),
  lastHopColumnFlowEntries: NonNegativeInt,
  lastRoutedNew: NonNegativeInt,
  lastRoutedRejected: NonNegativeInt,
  investigationTasks: z.array(InvestigationTaskSchema),
  initSnapshot: InitSnapshotSchema.nullable(),
  continuationVersion: z.literal(1).optional(),
  progress: z.object({
    planHopsPruned: NonNegativeInt,
    hopStart: z.object({ pruned: NonNegativeInt, total: NonNegativeInt }).strict().nullable(),
    lastHopDelta: z.object({ pruned: NonNegativeInt, added: NonNegativeInt }).strict(),
  }).strict().optional(),
  pruneBallots: z.array(z.object({ nodeId: NonEmptyString,
    votes: z.array(z.object({ senderId: NonEmptyString, vote: z.enum(['prune', 'keep']) }).strict()).min(1),
  }).strict()).optional(),
  heldFinding: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('bb'), focusId: NonEmptyString, hop: NonNegativeInt, failed: z.array(NonEmptyString), finding: heldHopFindingSchemaForMode('bb') }).strict(),
    z.object({ mode: z.literal('ct'), focusId: NonEmptyString, hop: NonNegativeInt, failed: z.array(NonEmptyString), finding: heldHopFindingSchemaForMode('ct') }).strict(),
  ]).nullable().optional(),
}).strict();

/** Shape of the serialized NavigationEngine projection: the state dump and saved run snapshot. */
export const NavigationSnapshotSchema = z.object({
  snapshotVersion: z.union([z.literal(1), z.literal(2)]),
  identifierCaseSensitive: z.boolean().optional(),
  columnAspect: ColumnAspectSchema.nullable(),
  status: z.enum(['created', 'initialized', 'exploring', 'awaiting_findings', 'complete', 'error']),
  hopCount: NonNegativeInt,
  scopeSize: NonNegativeInt,
  scopeNodeIds: z.array(NonEmptyString),
  visited: z.array(NonEmptyString),
  removedSet: z.array(NonEmptyString),
  nodeStates: z.array(NodeStateSchema),
  agendaSize: NonNegativeInt,
  agenda: z.array(AgendaEntrySchema),
  currentFocusNodeId: NonEmptyString.nullable(),
  memory: MemorySnapshotSchema,
  engineInternals: EngineInternalsSchema,
  lineageQuestionsLastHop: z.array(NonEmptyString).optional(),
  ctPrunedNodeIds: z.array(NonEmptyString).optional(),
  ctDeclaredRouteIds: z.array(NonEmptyString).optional(),
  renderDroppedNodeIds: z.array(NonEmptyString).optional(),
}).strict();

const StoredDepthIntentSchema = z.union([
  DepthIntentSchema,
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('explicit'), levels: z.number().int().positive() }),
    z.strictObject({ kind: z.literal('full_frontier') }),
    z.strictObject({
      kind: z.literal('asymmetric'),
      upstream: DepthLevelsSchema.nullable(),
      downstream: DepthLevelsSchema.nullable(),
    }),
    z.strictObject({ kind: z.literal('default_start') }),
  ]).transform(intent => {
    // Omitted sides used the original start default of three approximate levels.
    const side = (levels: number | 'all' | null): z.output<typeof DepthSideValueSchema> =>
      levels === null ? { levels: 3, exactness: 'approximate' } : { levels, exactness: 'exact' };
    if (intent.kind === 'asymmetric') return { upstream: side(intent.upstream), downstream: side(intent.downstream) };
    const levels = intent.kind === 'explicit' ? intent.levels : intent.kind === 'full_frontier' ? 'all' : null;
    const depth = side(levels);
    return { upstream: depth, downstream: depth };
  }),
]);

/** Read the portion of a version-1 stored run used for bookmark recall. */
export const LegacyRunSnapshotSchema = NavigationSnapshotSchema
  .pick({ snapshotVersion: true, identifierCaseSensitive: true, scopeNodeIds: true })
  .extend({
    nodeStates: z.array(NodeStateSchema.strip()),
    memory: z.object({ detailSlots: z.record(z.string(), DetailSlotSchema.strip()) }),
    engineInternals: EngineInternalsSchema.pick({ depthLimits: true }).extend({
      initSnapshot: z.discriminatedUnion('analysisMode', [
        InitSnapshotSchema.options[0].extend({ depthIntent: StoredDepthIntentSchema }),
        InitSnapshotSchema.options[1].extend({ depthIntent: StoredDepthIntentSchema }),
      ]).nullable(),
    }).strip(),
  }).strip();

/** A resumable walk requires the continuation fields omitted from historical run records. */
export const NavigationCheckpointSchema = NavigationSnapshotSchema.required({ identifierCaseSensitive: true }).extend({
  status: z.enum(['awaiting_findings', 'complete']),
  engineInternals: EngineInternalsSchema.required({
    continuationVersion: true, depthLimits: true, progress: true, pruneBallots: true,
  }).extend({ heldFinding: z.null(), initSnapshot: InitSnapshotSchema }),
});

/** Serialized state-machine projection: the state dump and the saved run's snapshot. */
export type SmState = z.infer<typeof NavigationSnapshotSchema>;

/**
 * Serializable projection of the engine's private working state, the `engineInternals` field of
 * {@link SmState}.
 */
export type EngineInternalsSnapshot = SmState['engineInternals'];

/** Lifecycle stage of an exploration session. */
export type SmStatus = SmState['status'];

/**
 * Process state for one node in the SM traversal; the source of truth for lifecycle state.
 * `DetailSlot` stays the text/evidence bucket, and a node can be `passthrough` without one.
 */
export type SmNodeState = SmState['nodeStates'][number];

/** Engine-owned lifecycle action for a node in an SM result. */
export type SmNodeAction = SmNodeState['action'];

/** Who made the lifecycle decision for a node. */
export type SmNodeStateSource = SmNodeState['source'];

/** Why a node received its lifecycle action. Keeps the public action vocabulary small. */
export type SmNodeStateReason = SmNodeState['reason'];

/** Explicit per-neighbor column demand, as saved on an agenda entry. */
export type ColumnCarry = NonNullable<SmState['agenda'][number]['columnCarry']>;

/** The `init` parameters kept for the refine re-run. */
export type EngineInitSnapshot = NonNullable<EngineInternalsSnapshot['initSnapshot']>;

/** Engine-owned unit of investigation; questions stay structured state, not agenda prose. */
export type InvestigationTask = EngineInternalsSnapshot['investigationTasks'][number];

type NavigationSnapshot = SmState;

/**
 * Validates the engine's serialized projection against the persistence shape without repairing or
 * migrating it.
 *
 * @remarks
 * A version-1 projection never carries an agenda entry for an already visited node, so such an
 * entry is dropped and `agendaSize` follows.
 *
 * @param input - Serialized engine projection to validate.
 * @returns The strictly parsed navigation snapshot.
 * @throws {@link InvalidEngineCheckpointError} when `input` fails schema validation.
 */
export function parseNavigationSnapshot(input: unknown): NavigationSnapshot {
  const result = NavigationSnapshotSchema.safeParse(input);
  if (result.success) {
    if (result.data.snapshotVersion === 1) {
      const visited = new Set(result.data.visited);
      result.data.agenda = result.data.agenda.filter(a => !visited.has(a.nodeId));
      result.data.agendaSize = result.data.agenda.length;
    }
    return result.data;
  }
  const paths = Array.from(new Set(result.error.issues.map(issue => issue.path.join('.') || '(root)'))).slice(0, 3);
  throw new InvalidEngineCheckpointError(paths, { cause: result.error });
}
