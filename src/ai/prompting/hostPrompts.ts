/**
 * Per-phase system-prompt composition for the **host** agent runtime: the one place the grounded,
 * phase-aware prompt is assembled, from the shared builders in `./prompts`, so no chat surface
 * builds its own prompt. The YAML stage template and SM-protocol blocks are layered in by
 * `agent/stagePrompts.ts`.
 */

import {
  buildGeneralSystemPrompt,
  buildPhasePrompt,
  buildScreenStateSlot,
  type GeneralPromptContext,
  type PromptPhase,
} from './prompts';
import { UNKNOWN_DB_PLATFORM, type DatabaseModel } from '../../engine/types';
import { countShownNodes, filterExclusions, userFilterAdmits } from '../../engine/shared/modelFilters';
import type { SerializedFilterState } from '../../engine/projectStore';
import type { AiGateRefine } from '../../engine/shared/bridgeContract';
import { appliedBookmarkNodeIds, describeScreen } from '../tools/screenStatePresenter';
import { escapePromptText } from '../support/text';
import type { EntryTask } from '../tools/registry';
import { BUNDLED_OUTPUT_DEFINITIONS } from './outputDefinitions';

/**
 * The grounding context for the system prompt's `## Context` block: {@link GeneralPromptContext}
 * plus the synthesis-only `capturedSql`.
 */
export type StagePromptContext = GeneralPromptContext & {
  /**
   * Synthesis only: whether `detail_slots` carries a captured SQL block. `false` drops the
   * sentences that cite a block by its id; absent means not known and they ship.
   */
  readonly capturedSql?: boolean;
};

/**
 * Derives the {@link StagePromptContext} from the loaded model and active filter. `visibleNodes`
 * matches the count `lineage_get_context` serves. With no model it degrades to zeros so discovery
 * still renders. `dbPlatform` stays platform-typed: it renders under a `- Platform:` label, where a
 * "no model" sentence would read as a category error.
 *
 * @param uiState - Raw UI-state payload for {@link describeScreen}; absent or unrecognized shapes
 *   omit the `screen` field.
 */
export function deriveStagePromptContext(
  model: DatabaseModel | null,
  filter: SerializedFilterState | null,
  uiState: unknown = null,
): StagePromptContext {
  const screen = describeScreen(uiState);
  if (!model) {
    return { dbPlatform: UNKNOWN_DB_PLATFORM, filterSchemas: [], totalSchemaCount: 0, visibleNodes: 0, totalNodes: 0, ...(screen ? { screen } : {}) };
  }
  const filterSchemas = filter ? filter.schemas : model.schemas.map((s) => s.name);
  const totalNodes = model.nodes.length;
  const visibleNodes = countShownNodes(model, filter, appliedBookmarkNodeIds(uiState));
  const admits = filter ? userFilterAdmits(model, filter) : null;
  const filterHides = filter && admits && model.nodes.some((n) => !admits(n))
    ? {
      types: filterExclusions(model, filter).types,
      namePatterns: filter.exclusionPatterns ?? [],
    }
    : undefined;
  return {
    dbPlatform: model.dbPlatform?.trim() || UNKNOWN_DB_PLATFORM,
    filterSchemas,
    totalSchemaCount: model.schemas.length,
    visibleNodes,
    totalNodes,
    ...(filterHides && { filterHides }),
    ...(model.identifierCaseSensitive && { identifierCaseSensitive: true }),
    ...(screen ? { screen } : {}),
  };
}

/**
 * Composes the host system prompt for a phase: the grounded base + the phase protocol block.
 *
 * @param analysisMode - Hop or session mode forwarded to {@link buildPhasePrompt}: active and
 *   synthesis compose CT as BB plus a column rider; a CT follow-up serves no graph edits.
 */
export function buildHostStageSystemPrompt(
  phase: PromptPhase,
  ctx: StagePromptContext,
  analysisMode: 'bb' | 'ct' = 'bb',
): string {
  const base = buildGeneralSystemPrompt(ctx, phase === 'discover' || phase === 'completed');
  const phaseSpecific = buildPhasePrompt(phase, analysisMode, ctx.filterHides !== undefined, ctx.capturedSql !== false, ctx.definitions);
  return [base, phaseSpecific].filter(Boolean).join('\n\n');
}

/**
 * System prompt for the code-driven **entry detector** (one structured pre-loop call). Classifies
 * semantic intent for discovery, including whether to offer the preview tool.
 */
export function buildEntryDetectorSystemPrompt(ctx: StagePromptContext): string {
  return [
    (ctx.definitions ?? BUNDLED_OUTPUT_DEFINITIONS).entry_detection_guidance,
    '',
    `Context: platform ${ctx.dbPlatform}; ${ctx.totalSchemaCount} schemas; ${ctx.visibleNodes} of ${ctx.totalNodes} objects visible.`,
    ...(ctx.screen ? buildScreenStateSlot(ctx.screen) : []),
  ].join('\n');
}

/**
 * Directive system prompt for the restricted **SM-entry** turn, paired with a 4-tool registry under
 * automatic tool choice: `lineage_start_exploration` opens the `confirm_sm_start` gate. Without
 * `discoveryBudget` a text-only reply ends the turn as its answer; with it,
 * `lineage_start_exploration` is required (`requiredTerminalTool`): the first text-only reply is
 * rejected once, a later one, with no other rejection between, is the answer.
 *
 * @param targetColumns - Columns to trace when the entry route is `column_trace`.
 * @param discoveryBudget - True when entered via a `discovery_budget` reroute, where the
 *   text-only ambiguity branch is omitted.
 * @param resolvedOrigin - Canonical node id already resolved for this turn; replaces the
 *   search-and-resolve rule.
 * @param entry - The origin and goal a completed follow-up handed over; they seed the proposal.
 * @param declaredColumns - The origin's columns, set when `targetColumns` holds an undeclared word.
 */
export function buildSmEntrySystemPrompt(
  ctx: StagePromptContext,
  targetColumns?: string[],
  discoveryBudget = false,
  resolvedOrigin?: string | null,
  entry?: EntryTask | null,
  declaredColumns?: readonly string[],
): string {
  const base = buildGeneralSystemPrompt(ctx, true);
  const quoted = (names: readonly string[]) => names.map((c) => `"${escapePromptText(c)}"`).join(', ');
  const ctLine = !targetColumns?.length ? ''
    : declaredColumns
    ? `Column trace: analysisMode "ct"; the user asked for [${quoted(targetColumns)}], and the object declares [${quoted(declaredColumns)}]. targetColumns takes the matching declared names; when a requested column matches none, reply in text asking which is meant, with no tool call.`
    : `Column trace: analysisMode "ct", targetColumns [${quoted(targetColumns)}]${resolvedOrigin || entry ? '' : '; where the object declares a name differently, send the declared one, from the search result or `lineage_get_object_detail`'}.`;
  const resolutionRule = entry
    ? `The follow-up named \`${escapePromptText(entry.origin)}\`, already resolved: call \`lineage_start_exploration\` once with it as \`origin\`, without searching; its goal "${escapePromptText(entry.missionBrief)}" is the default \`mission_brief\`.`
    : resolvedOrigin
    ? `The user named \`${escapePromptText(resolvedOrigin)}\`, already resolved: call \`lineage_start_exploration\` once with it as \`origin\`, without searching${targetColumns?.length ? '; the targetColumns are columns of that object' : ''}.`
    : discoveryBudget
    ? "Resolve the object the user named with `lineage_search_objects`. When `name_match` is `unique`, call `lineage_start_exploration` once with its id as `origin`; otherwise call it with the matching object id from the results."
    : "Resolve the object the user named with `lineage_search_objects`. When `name_match` is `unique`, call `lineage_start_exploration` once with its id as `origin`; when `ambiguous`, reply in text naming those ids and asking which, with no tool call; without `name_match`, call it with the id of the object the user named.";
  const directive = [
    '## Task: open the exploration',
    `${resolutionRule} Set every other field from the user's own words, as its description says${entry ? '.' : ', including a `mission_brief` stating the goal and what counts as relevant.'}`,
    ctLine,
  ].filter(Boolean).join('\n');
  return [base, directive].join('\n\n');
}

/** Builds the system prompt for a same-turn revision of an already resolved proposal. */
export function buildGateRefineSystemPrompt(ctx: StagePromptContext): string {
  const base = buildGeneralSystemPrompt(ctx, true);
  const directive = [
    '## Refine the pending exploration',
    'Revise the interrupted proposal and call `lineage_start_exploration`.',
    'The current proposal, revision, and requested edit are supplied in the trailing user message.',
    'Do not search for or re-resolve the unchanged origin.',
    'Use `lineage_search_objects` only when the requested edit needs resolution, such as a typo, ambiguous name, name pattern, or newly named object.',
    'Call `lineage_start_exploration` with the current proposalRevision; change only the fields the edit names.',
    'A successful patch re-emits the consent gate. That is expected control flow, not an error to retry around.',
  ].join('\n');
  return [base, directive].join('\n\n');
}

/** Builds the revision-bound user message used only to revise an interrupted approval proposal. */
export function buildGateRefinePrompt(
  scopeSummaryMd: string,
  refine: AiGateRefine,
  proposalRevision: number,
): string {
  return [
    'The user is refining the pending exploration scope. Do not start a new exploration.',
    '',
    'Current candidate scope (post-filter):',
    escapePromptText(scopeSummaryMd),
    '',
    `Requested change: "${escapePromptText(refine.instruction ?? '')}"`,
    '',
    `Call \`lineage_start_exploration\` with proposalRevision:${proposalRevision}; change only the fields the requested edit names.`,
    'mission_brief is kept only when origin, analysisMode, targetColumns and depth are unchanged; otherwise restate it. An analysis constraint that no other `lineage_start_exploration` field expresses goes in `scopeNotes`.',
  ].filter(Boolean).join('\n');
}

/**
 * The leading user anchor the active-phase thread is reseeded to at approval and after every
 * committed hop. It stays a one-line directive: strict providers reject a leading assistant turn,
 * so the anchor keeps the conversation opening with a `user` turn. Per-hop task and focus context
 * ride the worker message.
 */
export function buildActiveContinuationAnchor(): string {
  return 'Analyze `focus_node`.';
}
