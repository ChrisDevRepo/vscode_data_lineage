/**
 * Projection of the user's current screen into the `lineage_get_screen_state` payload. Pure and VS
 * Code-free. The bridge validates `uiState` and `render-state`, but the session buffers can be
 * seeded by non-bridge writers, so every read stays defensive: a missing, malformed or
 * foreign-shaped field omits its section instead of throwing. The payload answers "what is on
 * screen", never "what is in the model" (catalog, statistics and filters stay with
 * `lineage_get_context`).
 */
import { createHash } from 'node:crypto';
import {
  SCREEN_STATE_MAX_IDS,
  TRACE_ALL_LEVELS,
  type RenderStateSnapshot,
  type ScreenStateExtras,
} from '../../engine/shared/bridgeContract';
import { isRecord } from '../../utils/isRecord';
import { hashDdl, UNKNOWN_DDL_HASH, type StoredAiRun, type StoredRunReader } from '../session/runStore';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { checkScopeTokens, type TurnTokenBudget } from '../support/tokenBudget';
import { countTokens } from '../support/tokenCount';
import { makeRejection, type ToolRejection } from '../support/toolErrorEnvelope';
import { resolveModelNodeId } from '../../engine/shared/nodeIdResolution';
import { schemaKey } from '../../utils/sql';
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
  /** Zero-based offset of the id-list page to serve; `0` (default) is the first page. */
  readonly offset?: number;
  /** The calling turn's budget, whose session margin sizes the payload's token estimate. */
  readonly budget: TurnTokenBudget;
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
  /** The calling turn's budget, which the recall payload is measured against. */
  readonly budget: TurnTokenBudget;
  /** Canonical object ids to recall; mutually exclusive with {@link RunRecallInput.filter}. */
  readonly ids?: readonly string[];
  /** One class of the stored run to list; mutually exclusive with {@link RunRecallInput.ids}. */
  readonly filter?: 'pruned' | 'open_leads' | 'stale';
  /** Resolver for an object's current DDL text. */
  readonly getDdl?: (id: string) => string | undefined;
  /** Predicate telling whether an id still exists in the loaded model. */
  readonly isInModel?: (id: string) => boolean;
  /** Debug sink for identifier normalization under the selected historical run's policy. */
  readonly onIdNormalized?: (raw: string, canonical: string) => void;
  /** Whether the session holds an exploration proposal awaiting approval or refinement. */
  readonly hasPendingProposal?: boolean;
  /** The previous result's `next_cursor`, valid only with the `ids` it paged; absent starts at the first id. */
  readonly cursor?: string;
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

/** One page of every screen-fact list: the shared offset and whether any list continues past it. */
interface ListPage {
  readonly offset: number;
  more: boolean;
}

/** Slices one list to the page, recording on `page` when items remain beyond it. */
function pageOf<T>(page: ListPage, items: readonly T[]): T[] {
  const end = page.offset + SCREEN_STATE_MAX_IDS;
  if (items.length > end) page.more = true;
  return items.slice(page.offset, end);
}

/** Emits one page of an id list as `<key>`; `page` is marked as continuing when more ids follow. */
function spreadPaged(page: ListPage, key: string, ids: readonly string[]): Record<string, unknown> {
  return { [key]: pageOf(page, ids) };
}

function asLevel(value: unknown): number | null {
  if (value === 'all') return WHOLE_CHAIN_DEPTH;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Renders a rendered-trace depth, decoding the unbounded sentinel: `TRACE_ALL_LEVELS` is finite, so
 * `asCount` would pass it through as a literal depth and report nine quadrillion levels where the
 * banner shows "All". Served as `WHOLE_CHAIN_DEPTH`, the value the model sends.
 */
function asTraceLevel(value: unknown): number {
  const level = asCount(value);
  return level === TRACE_ALL_LEVELS ? WHOLE_CHAIN_DEPTH : level;
}

/**
 * Reports a stored run's depth per side as the run bound it. `depthIntent` is the per-side
 * `{levels, exactness}` record (`explorationDepthContract.ts`). A finite `levels` is reported only
 * when the persisted `depthLimits` ceiling for that side bound the run; a `null` ceiling means the
 * count never became a border (an approximate side, or a legacy checkpoint's seeded default read
 * back as exact), so it reads back as the unstated `null`.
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
  const hashes = storedHashes(run);
  return Object.keys(hashes).filter(id => {
    const stored = hashes[id];
    if (typeof stored !== 'string' || stored === UNKNOWN_DDL_HASH) return false;
    return hashDdl(getDdl?.(id)) !== stored;
  });
}

function presentRunSections(run: StoredAiRun): Array<{ label: string; node_ids: string[] }> {
  return run.sections?.map(sec => ({ label: sec.label, node_ids: [...sec.node_ids] })) ?? [];
}

function presentAiRun(
  page: ListPage,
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
    ...presentAnalyzedSet(run, previewIds, page),
    sections: pageOf(page, presentRunSections(run)),
    pruned: countAction('prune'),
    stale_objects: staleIds(run, getDdl).length,
    open_questions: recallOpenLeads(run).length,
  };
}

function presentTrace(page: ListPage, uiTrace: Record<string, unknown> | null, scope: RenderStateSnapshot['traceScope']): Record<string, unknown> | null {
  const mode = asString(scope?.mode) ?? asString(uiTrace?.mode);
  if (!mode || mode === 'none') return null;
  const traced = asStringList(scope?.tracedNodeIds);
  return {
    origin: asString(scope?.origin) ?? asString(uiTrace?.selectedNodeId),
    upstream: asTraceLevel(uiTrace?.upstreamLevels),
    downstream: asTraceLevel(uiTrace?.downstreamLevels),
    mode,
    nodes: traced.length,
    ...spreadPaged(page, 'added_by_user', asStringList(scope?.manualAddedNodeIds)),
    ...spreadPaged(page, 'pruned_by_user', asStringList(scope?.manualPrunedNodeIds)),
  };
}

function presentAnalysis(page: ListPage, analytics: ScreenStateExtras['analytics']): Record<string, unknown> | null {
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
    ...spreadPaged(page, 'active_group_node_ids', activeIds),
    group_count: rows.length,
    groups: pageOf(page, rows),
  };
}

function presentBookmark(
  page: ListPage,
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
    ...spreadPaged(page, 'node_ids', nodeIds),
    ...(edges && { edges: pageOf(page, edges) }),
  };
}

/**
 * The objects of the bookmark applied on screen, or `undefined` when none is. The bookmark is what
 * the user sees, not their filter: the tools mark each object in or out of the user's filter
 * (`in_user_filter`) and no tool limits a walk to the bookmark.
 */
export function appliedBookmarkNodeIds(uiState: unknown): ReadonlySet<string> | undefined {
  const entry = asRecord(screenStateParts(uiState).extras?.bookmark);
  return entry ? new Set(asStringList(entry.allowlistNodeIds)) : undefined;
}

/**
 * Renders what the user currently sees: the active trace, graph analysis, applied bookmark, the AI
 * run behind the graph (the applied AI bookmark's, else the session's completed one) and view
 * level; absent sections render `null`. Returns the payload with its token estimate.
 */
export function presentScreenState(input: ScreenStateInput): {
  screen: Record<string, unknown>;
  _token_estimate: { chars: number; estimated_tokens: number };
} {
  const { ui, extras } = screenStateParts(input.uiState);
  const renderState = asRecord(input.renderState);
  const page: ListPage = { offset: input.offset ?? 0, more: false };
  const screen = {
    trace: presentTrace(
      page,
      asRecord(ui?.trace),
      asRecord(renderState?.traceScope) as RenderStateSnapshot['traceScope'],
    ),
    analysis: presentAnalysis(page, asRecord(extras?.analytics) as ScreenStateExtras['analytics']),
    bookmark: presentBookmark(page, asRecord(extras?.bookmark) as ScreenStateExtras['bookmark'], input.bookmarkEdges),
    ai_run: presentAiRun(page, resolveAppliedRun(input), input.getDdl, livePreviewIds(input)),
    view: {
      level: input.graphMode === 'overview' ? 'overview' : 'object',
      visible_nodes: asCount(input.visibleNodes),
      total_nodes: asCount(input.totalNodes),
    },
    ...(page.more ? { next_cursor: String(page.offset + SCREEN_STATE_MAX_IDS) } : {}),
  };
  return { screen, _token_estimate: tokenEstimate(input.budget, JSON.stringify(screen)) };
}

/** The size of a serialized reply: its characters and its tokens in the budget's own counter. */
function tokenEstimate(budget: TurnTokenBudget, json: string): { chars: number; estimated_tokens: number } {
  return { chars: json.length, estimated_tokens: countTokens(json, budget.tokenMargin.value) };
}

function withEstimate(
  payload: Record<string, unknown>,
  estimate: { chars: number; estimated_tokens: number },
): Record<string, unknown> {
  return { ...payload, _token_estimate: estimate };
}

/**
 * The rejection `build` makes, with the token estimate of the rejection it makes without one riding
 * in `detail` after any facts already there.
 */
function rejectionWithEstimate(budget: TurnTokenBudget, build: (extra?: Record<string, unknown>) => ToolRejection): ToolRejection {
  return build({ _token_estimate: tokenEstimate(budget, JSON.stringify(build())) });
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

/** The preview ids, served only while the live run is the one on screen (no AI bookmark applied). */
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
 * The objects the stored run analysed, as a count plus the id list, and with a live preview its other
 * nodes (`also_in_preview`) and the analysed ones a follow-up edit removed (`analyzed_not_in_preview`,
 * omitted when none), so each id is listed once. Every list is one page: the card pages the rest with
 * its `next_cursor`; a scoped recall carries the first page only, so a long run or preview never pushes
 * a read over the budget. `analyzed` is the full count of `analyzed_ids`; a cut recall list states its
 * full count as `<list>_total`.
 */
function presentAnalyzedSet(run: StoredAiRun, previewIds?: readonly string[], page?: ListPage, countCuts = false): Record<string, unknown> {
  const analyzed = nodeStatesOf(run)
    .filter(state => state.action === 'analyze')
    .map(state => asString(state.nodeId) as string);
  const list = (ids: readonly string[]) => (page ? pageOf(page, ids) : [...ids]);
  const cut = (key: string, ids: readonly string[]) => ({
    [key]: list(ids),
    ...(countCuts && page && ids.length > SCREEN_STATE_MAX_IDS ? { [`${key}_total`]: ids.length } : {}),
  });
  if (!previewIds) return { analyzed: analyzed.length, analyzed_ids: list(analyzed) };
  const analyzedSet = new Set(analyzed);
  const previewSet = new Set(previewIds);
  const removed = analyzed.filter(id => !previewSet.has(id));
  return {
    analyzed: analyzed.length,
    analyzed_ids: list(analyzed),
    ...cut('also_in_preview', previewIds.filter(id => !analyzedSet.has(id))),
    ...(removed.length > 0 ? cut('analyzed_not_in_preview', removed) : {}),
  };
}

function recallIds(run: StoredAiRun, input: RunRecallInput): Record<string, unknown>[] {
  const states = new Map(nodeStatesOf(run).map(state => [asString(state.nodeId) as string, state]));
  const snapshot = asRecord(run.snapshot);
  const slots = asRecord(asRecord(snapshot?.memory)?.detailSlots) ?? {};
  const hashes = storedHashes(run);
  const historicalIds = new Map([...states.keys(), ...Object.keys(slots), ...Object.keys(hashes)].map(id => [id, undefined]));
  const stale = new Set(staleIds(run, input.getDdl));
  return (input.ids ?? []).map(raw => {
    const id = resolveModelNodeId(raw, historicalIds, snapshot?.identifierCaseSensitive === true) ?? raw;
    if (id !== raw) input.onIdNormalized?.(raw, id);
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

/**
 * Unresolved leads of the run, each marked with whether its object is already on the graph: a lead
 * on an object the graph shows is a deeper look, not an addition, and `on_graph` lets the answer
 * tell the two apart. Resolved, scheduled and dismissed leads are history.
 */
function recallOpenLeads(run: StoredAiRun): Record<string, unknown>[] {
  const snapshot = asRecord(run.snapshot);
  const internals = asRecord(snapshot?.engineInternals);
  const leads = Array.isArray(internals?.pendingLeads) ? internals.pendingLeads : [];
  const identifierKey = (id: string): string => schemaKey(id, snapshot?.identifierCaseSensitive === true);
  const idSet = (value: unknown): Set<string> =>
    new Set((Array.isArray(value) ? value : []).flatMap(item => typeof item === 'string' ? [identifierKey(item)] : []));
  const scope = idSet(snapshot?.scopeNodeIds);
  const offGraph = new Set([...idSet(snapshot?.removedSet), ...idSet(snapshot?.renderDroppedNodeIds)]);
  return leads.flatMap(raw => {
    const lead = asRecord(raw);
    const id = asString(lead?.nodeId);
    const status = optionalString(lead?.status);
    if (id === null || (status !== undefined && status !== 'pending')) return [];
    const key = identifierKey(id);
    return [definedOnly({
      id,
      on_graph: scope.has(key) && !offGraph.has(key),
      from: optionalString(lead?.fromNodeId),
      reason: optionalString(lead?.reason),
      value: optionalString(lead?.valueToUser),
    })];
  });
}

function recallStale(run: StoredAiRun, getDdl: ((id: string) => string | undefined) | undefined): Record<string, unknown>[] {
  const hashes = storedHashes(run);
  return staleIds(run, getDdl).map(id => ({ id, stored_hash_known: hashes[id] !== UNKNOWN_DDL_HASH }));
}

/**
 * One recall payload measured against the discovery budget: served with its estimate, or refused
 * as `refusal`.
 */
function admitRecall(input: RunRecallInput, payload: Record<string, unknown>, refusal: Parameters<typeof checkScopeTokens>[4]): Record<string, unknown> | ToolRejection {
  const json = JSON.stringify(payload);
  const estimate = tokenEstimate(input.budget, json);
  const over = (extra?: Record<string, unknown>) => checkScopeTokens(input.budget, 0, estimate.estimated_tokens, json.length, refusal, extra);
  return over() ? rejectionWithEstimate(input.budget, extra => over(extra)!) : withEstimate(payload, estimate);
}

const CURSOR_CHECK_DIGITS = 6;

/** The `next_cursor` of an ids read: the index of the first id left, then a check of the `ids` list it pages. */
function idsCursor(ids: readonly string[], offset: number): string {
  const check = Number.parseInt(createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 8), 16) % 10 ** CURSOR_CHECK_DIGITS;
  return `${offset}${String(check).padStart(CURSOR_CHECK_DIGITS, '0')}`;
}

/**
 * The index of the first id a cursor continues at: `0` without a cursor. A cursor continues only the
 * ids read that issued it, at an id that read names; any other cursor (a filter read, other ids, a
 * stale form) is rejected.
 */
function recallStart(input: RunRecallInput): number | ToolRejection {
  if (input.cursor === undefined) return 0;
  const offset = Number.parseInt(input.cursor.slice(0, -CURSOR_CHECK_DIGITS), 10);
  if (input.ids !== undefined && offset < input.ids.length && idsCursor(input.ids, offset) === input.cursor) return offset;
  return makeRejection({ fault: { code: REJECTION_CODES.invalidInput, variant: 'cursor', path: ['cursor'], typed: false }, reasonGroup: 'plain' });
}

/**
 * Serves the ids a recall names from `offset` on as the longest run of them the discovery budget
 * admits, with `next_cursor` ({@link idsCursor}) when ids remain, so a read the served `ids` schema
 * admits is answered whole, over as many pages as it takes. One object whose own text exceeds the
 * budget is refused.
 */
function presentRecalledIds(
  input: RunRecallInput,
  ids: readonly string[],
  head: Record<string, unknown>,
  objects: readonly Record<string, unknown>[],
  offset: number,
): Record<string, unknown> | ToolRejection {
  const rest = objects.slice(offset);
  const page = (count: number) => admitRecall(
    input,
    { ...head, objects: rest.slice(0, count), ...(count < rest.length ? { next_cursor: idsCursor(ids, offset + count) } : {}) },
    { variant: 'id', facts: { id: String(rest[0].id) } },
  );
  let served = page(1);
  for (let count = 2; count <= rest.length && !('code' in served); count += 1) {
    const longer = page(count);
    if ('code' in longer) break;
    served = longer;
  }
  return served;
}

/**
 * Answers one recall query against the run stored with the applied bookmark. A filter response over
 * budget hard-rejects with the discovery over-budget envelope and a narrowing hint; an ids response
 * is paged ({@link presentRecalledIds}); the head's id lists are the first page only ({@link presentAnalyzedSet}).
 * An applied AI bookmark's run wins, then the session's completed run; only when neither exists
 * does the call answer `no_run_memory`. Returns the payload or rejection envelope with its token
 * estimate.
 */
export function presentRunRecall(input: RunRecallInput): Record<string, unknown> | ToolRejection {
  const run = resolveAppliedRun(input);
  if (!run) {
    const fault = { code: REJECTION_CODES.noRunMemory, variant: input.hasPendingProposal ? 'pending' as const : undefined };
    return rejectionWithEstimate(input.budget, detail => makeRejection({ fault, detail }));
  }
  const start = recallStart(input);
  if (typeof start !== 'number') return start;
  const head = { run_id: run.runId, saved_at: run.savedAt, ...presentAnalyzedSet(run, livePreviewIds(input), { offset: 0, more: false }, true) };
  if (input.ids) return presentRecalledIds(input, input.ids, head, recallIds(run, input), start);
  const payload: Record<string, unknown> = input.filter === 'pruned' ? { ...head, pruned: recallPruned(run) }
    : input.filter === 'open_leads' ? { ...head, open_leads: recallOpenLeads(run) }
    : { ...head, stale: recallStale(run, input.getDdl) };
  return admitRecall(input, payload, { variant: 'class' });
}

/**
 * Summarises what is on screen in one prompt-context phrase, so a bare "explain this" can reach
 * `lineage_get_screen_state`. Names each surface present with its identity (trace origin and
 * levels, analysis type and selected group label, applied bookmark name), never its contents, which
 * stay behind the tool call.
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
