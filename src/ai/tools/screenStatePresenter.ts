/**
 * Projects the user's screen into the `lineage_get_screen_state` payload. Pure and VS Code-free.
 * Session buffers can be seeded by non-bridge writers, so every read is defensive: a malformed
 * section is omitted, not thrown. The payload answers "what is on screen", never "what is in the
 * model" (that stays with `lineage_get_context`).
 */
import {
  TRACE_ALL_LEVELS,
  type RenderStateSnapshot,
  type ScreenStateExtras,
} from '../../engine/shared/bridgeContract';
import { isRecord } from '../../utils/isRecord';
import { hashDdl, UNKNOWN_DDL_HASH, type StoredAiRun, type StoredRunReader } from '../session/runStore';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { makeRejection, type ToolRejection } from '../support/toolErrorEnvelope';
import { normalizeNodeIds } from '../support/inputNormalization';
import { WHOLE_CHAIN_DEPTH } from './toolSchemas';

/** Inputs the presenter reads; the two passthrough buffers stay `unknown` by contract. */
export interface ScreenStateInput {
  /** Latest `filter-changed` ui-state buffer. */
  readonly uiState: unknown;
  /** Latest `render-state` buffer. */
  readonly renderState: unknown;
  readonly graphMode: 'full' | 'overview';
  /** Objects the user filter shows, derived from the model (the count the host prompt states). */
  readonly visibleNodes: number;
  /** Node count of the loaded model. */
  readonly totalNodes: number;
  /** Resolver for the AI run behind an applied AI-authored bookmark. */
  readonly getStoredRun?: StoredRunReader;
  /** The session's completed run, shown as `ai_run` when no AI bookmark is applied. */
  readonly liveRun?: StoredAiRun;
  /** Node ids of the live run's preview, the set `lineage_present_result` edits. */
  readonly previewIds?: readonly string[];
  /** Resolver for an object's current DDL text; drives the staleness comparison. */
  readonly getDdl?: (id: string) => string | undefined;
  /**
   * Model edges among the applied bookmark's objects, as `[source, target, type]`;
   * `undefined` when no bookmark is applied.
   */
  readonly bookmarkEdges: readonly (readonly [string, string, string])[] | undefined;
  /** Origin and planned objects of the proposal awaiting approval; `undefined` if none is held. */
  readonly pending?: { readonly origin: string; readonly nodeIds?: readonly string[] };
}

/** Inputs of one stored-run recall query. */
export interface RunRecallInput {
  /** Latest `filter-changed` ui-state buffer, read for the applied bookmark. */
  readonly uiState: unknown;
  /** Resolver for the AI run behind an applied AI-authored bookmark. */
  readonly getStoredRun?: StoredRunReader;
  /** The session's completed run, recalled when no AI bookmark is applied. */
  readonly liveRun?: StoredAiRun;
  /** Node ids of the live run's preview, the set `lineage_present_result` edits. */
  readonly previewIds?: readonly string[];
  /** The stored-run query: recalled objects (`recall_ids`) or a class of the run's objects. */
  readonly target: 'recall_ids' | 'pruned' | 'stale';
  /** Canonical object ids to recall; empty unless `target` is `recall_ids`. */
  readonly ids: readonly string[];
  /** Resolver for an object's current DDL text. */
  readonly getDdl?: (id: string) => string | undefined;
  /** Predicate telling whether an id still exists in the loaded model. */
  readonly isInModel?: (id: string) => boolean;
  /** Debug sink for identifier normalization under the selected historical run's policy. */
  readonly onIdNormalized?: (raw: string, canonical: string) => void;
  /** Whether the session holds an exploration proposal awaiting approval or refinement. */
  readonly hasPendingProposal?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

/** Reads the ui-state buffer down to its `screenState` extras section, both defensively typed. */
function screenStateParts(uiState: unknown): { ui: Record<string, unknown> | null; extras: Record<string, unknown> | null } {
  const ui = asRecord(uiState);
  return { ui, extras: asRecord(ui?.screenState) };
}

function asLevel(value: unknown): number | null {
  if (value === 'all') return WHOLE_CHAIN_DEPTH;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Decodes the unbounded trace sentinel. `TRACE_ALL_LEVELS` is finite, so `asCount` would report it
 * as a literal depth; it is served as `WHOLE_CHAIN_DEPTH`, the value the model sends.
 */
function asTraceLevel(value: unknown): number {
  const level = asCount(value);
  return level === TRACE_ALL_LEVELS ? WHOLE_CHAIN_DEPTH : level;
}

/**
 * Reports a stored run's depth per side as the run bound it (`depthIntent`, see
 * `explorationDepthContract.ts`). A finite `levels` is reported only when the persisted
 * `depthLimits` ceiling for that side bound the run; a `null` ceiling means the count never became
 * a border (approximate side, or a legacy checkpoint's seeded default), so it reads as `null`.
 */
function presentDepth(
  init: Record<string, unknown> | null,
  internals: Record<string, unknown> | null,
): { upstream: number | null; downstream: number | null } {
  const intent = asRecord(init?.depthIntent);
  const limits = asRecord(internals?.depthLimits);
  const sideValue = (side: 'upstream' | 'downstream'): number | null => {
    const sideIntent = asRecord(intent?.[side]);
    if (!sideIntent) return null;
    const level = asLevel(sideIntent.levels);
    return level !== null && level !== WHOLE_CHAIN_DEPTH && limits !== null && limits[side] === null ? null : level;
  };
  let upstream = sideValue('upstream');
  let downstream = sideValue('downstream');
  const direction = asString(init?.direction);
  if (direction === 'upstream') downstream = 0;
  if (direction === 'downstream') upstream = 0;
  return { upstream, downstream };
}

function storedHashes(run: StoredAiRun): Record<string, string> {
  const hashes = asRecord(run.ddlHashes);
  return hashes ? (hashes as Record<string, string>) : {};
}

function staleIds(run: StoredAiRun, getDdl: ((id: string) => string | undefined) | undefined): string[] {
  if (!getDdl) return [];
  const hashes = storedHashes(run);
  return Object.keys(hashes).filter(id => {
    const stored = hashes[id];
    if (typeof stored !== 'string' || stored === UNKNOWN_DDL_HASH) return false;
    return hashDdl(getDdl(id)) !== stored;
  });
}

function presentRunSections(run: StoredAiRun): Array<{ label: string; node_ids: string[] }> {
  return run.sections?.map(sec => ({ label: sec.label, node_ids: [...sec.node_ids] })) ?? [];
}

function presentAiRun(
  run: StoredAiRun | undefined,
  getDdl: ((id: string) => string | undefined) | undefined,
  previewIds: readonly string[] | undefined,
): Record<string, unknown> | null {
  const snapshot = asRecord(run?.snapshot);
  if (!run || !snapshot) return null;
  const internals = asRecord(snapshot.engineInternals);
  const init = asRecord(internals?.initSnapshot);
  const nodeStates = Array.isArray(snapshot.nodeStates) ? snapshot.nodeStates : [];
  const countAction = (action: string) =>
    nodeStates.filter(entry => asRecord(entry)?.action === action).length;
  return {
    run_id: run.runId,
    question: asString(init?.question),
    origin: asString(init?.origin) ?? run.origin,
    depth: presentDepth(init, internals),
    scope: asStringList(snapshot.scopeNodeIds).length,
    ...presentAnalyzedSet(run, previewIds),
    sections: presentRunSections(run),
    pruned: countAction('prune'),
    stale_objects: staleIds(run, getDdl).length,
  };
}

function presentTrace(uiTrace: Record<string, unknown> | null, scope: RenderStateSnapshot['traceScope']): Record<string, unknown> | null {
  const mode = asString(scope?.mode) ?? asString(uiTrace?.mode);
  if (!mode || mode === 'none') return null;
  const traced = asStringList(scope?.tracedNodeIds);
  return {
    origin: asString(scope?.origin) ?? asString(uiTrace?.selectedNodeId),
    upstream: asTraceLevel(uiTrace?.upstreamLevels),
    downstream: asTraceLevel(uiTrace?.downstreamLevels),
    mode,
    nodes: traced.length,
    added_by_user: asStringList(scope?.manualAddedNodeIds),
    pruned_by_user: asStringList(scope?.manualPrunedNodeIds),
  };
}

function presentAnalysis(analytics: ScreenStateExtras['analytics']): Record<string, unknown> | null {
  const type = asString(analytics?.type);
  if (!type) return null;
  const groups = Array.isArray(analytics?.groups) ? analytics.groups : [];
  const activeId = asString(analytics?.activeGroupId);
  const active = groups.find(group => asRecord(group)?.id === activeId);
  const activeIds = asStringList(asRecord(active)?.nodeIds);
  const rows = groups.flatMap(group => {
    const entry = asRecord(group);
    const label = asString(entry?.label);
    return label === null ? [] : [{ label, nodes: asStringList(entry?.nodeIds).length }];
  });
  return {
    type,
    active_group: asString(asRecord(active)?.label),
    active_group_node_ids: activeIds,
    group_count: rows.length,
    groups: rows,
  };
}

function presentBookmark(
  bookmark: ScreenStateExtras['bookmark'],
  edges: readonly (readonly [string, string, string])[] | undefined,
): Record<string, unknown> | null {
  const entry = asRecord(bookmark);
  const name = asString(entry?.name);
  if (!entry || name === null) return null;
  const nodeIds = asStringList(entry.allowlistNodeIds);
  return {
    name,
    source: asString(entry.source),
    nodes: nodeIds.length,
    node_ids: nodeIds,
    ...(edges && { edges }),
  };
}

/**
 * The objects of the bookmark applied on screen, or `undefined` when none is. It is not the user's
 * filter: tools mark objects `in_user_filter`, and no tool limits a walk to the bookmark.
 */
export function appliedBookmarkNodeIds(uiState: unknown): ReadonlySet<string> | undefined {
  const entry = asRecord(screenStateParts(uiState).extras?.bookmark);
  return entry ? new Set(asStringList(entry.allowlistNodeIds)) : undefined;
}

/**
 * Renders what the user currently sees: the active trace, graph analysis, applied bookmark, the AI
 * run behind the graph (the applied AI bookmark's, else the session's completed one) and view
 * level; absent sections render `null`. A held proposal adds `exploration_awaiting_approval`,
 * omitted when none is.
 */
export function presentScreenState(input: ScreenStateInput): { screen: Record<string, unknown> } {
  const { ui, extras } = screenStateParts(input.uiState);
  const renderState = asRecord(input.renderState);
  const screen = {
    trace: presentTrace(
      asRecord(ui?.trace),
      asRecord(renderState?.traceScope) as RenderStateSnapshot['traceScope'],
    ),
    analysis: presentAnalysis(asRecord(extras?.analytics) as ScreenStateExtras['analytics']),
    bookmark: presentBookmark(asRecord(extras?.bookmark) as ScreenStateExtras['bookmark'], input.bookmarkEdges),
    ai_run: presentAiRun(resolveAppliedRun(input), input.getDdl, livePreviewIds(input)),
    ...(input.pending && { exploration_awaiting_approval: { origin: input.pending.origin, node_ids: input.pending.nodeIds } }),
    view: {
      level: input.graphMode === 'overview' ? 'overview' : 'object',
      visible_nodes: asCount(input.visibleNodes),
      total_nodes: asCount(input.totalNodes),
    },
  };
  return { screen };
}

function definedOnly(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

function optionalString(value: unknown): string | undefined {
  return asString(value) ?? undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function resolveAppliedRun(input: Pick<RunRecallInput, 'uiState' | 'getStoredRun' | 'liveRun'>): StoredAiRun | undefined {
  const entry = asRecord(screenStateParts(input.uiState).extras?.bookmark);
  const id = asString(entry?.id);
  const bookmarked = entry && id !== null && asString(entry.source) === 'ai' ? input.getStoredRun?.(id) : undefined;
  const run = bookmarked ?? input.liveRun;
  return run && asRecord(run.snapshot) ? run : undefined;
}

/** The preview ids, served only while the live run is on screen (no AI bookmark applied). */
function livePreviewIds(input: Pick<RunRecallInput, 'uiState' | 'getStoredRun' | 'liveRun' | 'previewIds'>): readonly string[] | undefined {
  return input.liveRun && resolveAppliedRun(input) === input.liveRun ? input.previewIds : undefined;
}

function nodeStatesOf(run: StoredAiRun): Record<string, unknown>[] {
  const snapshot = asRecord(run.snapshot);
  const states = Array.isArray(snapshot?.nodeStates) ? snapshot.nodeStates : [];
  return states.flatMap(raw => {
    const state = asRecord(raw);
    return state && asString(state.nodeId) !== null ? [state] : [];
  });
}

/**
 * The objects the stored run analysed, as a count plus the id list, and with a live preview its
 * other nodes (`also_in_preview`) and the analysed ones a follow-up edit removed
 * (`analyzed_not_in_preview`, omitted when none), so each id is listed once.
 */
function presentAnalyzedSet(run: StoredAiRun, previewIds?: readonly string[]): Record<string, unknown> {
  const states = nodeStatesOf(run);
  const analyzed = states
    .filter(state => state.action === 'analyze')
    .map(state => asString(state.nodeId) as string);
  if (!previewIds) return { analyzed: analyzed.length, analyzed_ids: analyzed };
  const analyzedSet = new Set(analyzed);
  const previewSet = new Set(previewIds);
  const reviewedPass = states
    .filter(state => state.reason === 'submitted_passthrough' && previewSet.has(state.nodeId as string))
    .map(state => state.nodeId as string);
  const reviewed = new Set([...analyzedSet, ...reviewedPass]);
  const removed = analyzed.filter(id => !previewSet.has(id));
  return {
    analyzed: analyzed.length,
    analyzed_ids: analyzed,
    ...(reviewedPass.length > 0 ? { reviewed_passthrough_ids: reviewedPass } : {}),
    also_in_preview: previewIds.filter(id => !reviewed.has(id)),
    ...(removed.length > 0 ? { analyzed_not_in_preview: removed } : {}),
  };
}

function recallIds(run: StoredAiRun, input: RunRecallInput): Record<string, unknown>[] {
  const states = new Map(nodeStatesOf(run).map(state => [asString(state.nodeId) as string, state]));
  const snapshot = asRecord(run.snapshot);
  const slots = asRecord(asRecord(snapshot?.memory)?.detailSlots) ?? {};
  const hashes = storedHashes(run);
  const historicalIds = new Map([...states.keys(), ...Object.keys(slots), ...Object.keys(hashes)].map(id => [id, undefined]));
  const stale = new Set(staleIds(run, input.getDdl));
  const { input: { ids }, normalizations } = normalizeNodeIds({ ids: input.ids }, ['ids.*'], historicalIds, snapshot?.identifierCaseSensitive === true);
  for (const { from, to } of normalizations) input.onIdNormalized?.(from, to);
  return ids.map(id => {
    const state = states.get(id);
    const slot = asRecord(slots[id]);
    if (!state && !slot && hashes[id] === undefined) return { id, decision: 'not_in_run' };
    const sections = (Array.isArray(slot?.sections) ? slot.sections : [])
      .flatMap(raw => {
        const text = asString(asRecord(raw)?.text);
        return text === null ? [] : [text];
      })
      .join('\n\n');
    return definedOnly({
      id,
      decision: optionalString(state?.action) ?? 'not_in_run',
      reason: optionalString(state?.reason),
      via: optionalString(state?.viaNodeId),
      hop: optionalNumber(state?.atHop),
      summary: optionalString(slot?.summary),
      section: sections.length > 0 ? sections : undefined,
      stale: stale.has(id),
      in_current_model: input.isInModel ? input.isInModel(id) : undefined,
    });
  });
}

function recallPruned(run: StoredAiRun): Record<string, unknown>[] {
  return nodeStatesOf(run)
    .filter(state => state.action === 'prune')
    .map(state => definedOnly({
      id: asString(state.nodeId),
      reason: optionalString(state.reason),
      via: optionalString(state.viaNodeId),
      hop: optionalNumber(state.atHop),
    }));
}

function recallStale(run: StoredAiRun, getDdl: ((id: string) => string | undefined) | undefined): Record<string, unknown>[] {
  const hashes = storedHashes(run);
  return staleIds(run, getDdl).map(id => ({ id, stored_hash_known: hashes[id] !== UNKNOWN_DDL_HASH }));
}

/**
 * Answers one recall query against the stored run of the applied bookmark, with no budget check.
 * Precedence: the applied AI bookmark's run, then the session's completed run; `no_run_memory`
 * only when neither exists.
 */
export function presentRunRecall(input: RunRecallInput): Record<string, unknown> | ToolRejection {
  const run = resolveAppliedRun(input);
  if (!run) {
    const fault = { code: REJECTION_CODES.noRunMemory, variant: input.hasPendingProposal ? 'pending' as const : undefined };
    return makeRejection({ fault });
  }
  const head = { run_id: run.runId, saved_at: run.savedAt, ...presentAnalyzedSet(run, livePreviewIds(input)) };
  const payload: Record<string, unknown> = input.target === 'recall_ids' ? { ...head, objects: recallIds(run, input) }
    : input.target === 'pruned' ? { ...head, pruned: recallPruned(run) }
    : { ...head, stale: recallStale(run, input.getDdl) };
  return payload;
}

/**
 * One prompt-context phrase for what is on screen, so a bare "explain this" can reach
 * `lineage_get_screen_state`. Names each surface by identity only; contents stay behind the call.
 *
 * @param uiState - Latest `filter-changed` ui-state buffer, read defensively.
 * @returns The raw phrase (the prompt slot builder escapes it), or `null` when no trace, analysis
 *   or bookmark is applied.
 */
export function describeScreen(uiState: unknown): string | null {
  const { ui, extras } = screenStateParts(uiState);
  const parts: string[] = [];
  const trace = asRecord(ui?.trace);
  const mode = asString(trace?.mode);
  if (mode && mode !== 'none') {
    const origin = asString(trace?.selectedNodeId);
    parts.push(`a trace${origin ? ` from ${origin}` : ''} (${asTraceLevel(trace?.upstreamLevels)} up, ${asTraceLevel(trace?.downstreamLevels)} down)`);
  }
  const analytics = asRecord(extras?.analytics);
  const type = asString(analytics?.type);
  if (type) {
    const groups = Array.isArray(analytics?.groups) ? analytics.groups : [];
    const active = groups.map(asRecord).find(group => group?.id === asString(analytics?.activeGroupId));
    const label = asString(active?.label);
    parts.push(`a ${type} analysis${label ? ` with group "${label}" selected` : ''}`);
  }
  const bookmark = asRecord(extras?.bookmark);
  const name = asString(bookmark?.name);
  if (name) {
    parts.push(bookmark?.source === 'ai'
      ? `the AI bookmark "${name}" (what its run found about each object, the pruning decisions, and the open questions are stored)`
      : `the bookmark "${name}"`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}
