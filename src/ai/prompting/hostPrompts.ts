/**
 * Per-phase system-prompt composition for the **host** agent runtime: the single place the
 * grounded, phase-aware prompt is assembled, composing the shared pure builders in
 * `./prompts` ({@link buildGeneralSystemPrompt} + {@link buildPhasePrompt}) so grounding
 * rules, routing and phase protocol stay single-sourced and no chat surface builds its own prompt.
 * Omits the YAML stage template and SM-protocol blocks needed for `active`/`synthesis` formatting;
 * `agent/stagePrompts.ts` layers those in. VS Code-free.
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

/**
 * The grounding context surfaced in the system prompt's `## Context` block, derived from the loaded
 * model and active filter so every phase gets the same counts and platform metadata. Same shape as
 * `GeneralPromptContext` in `./prompts`, the one-directional source, plus the synthesis-only
 * `capturedSql`.
 */
export type StagePromptContext = GeneralPromptContext & {
  /**
   * Synthesis only: whether `detail_slots` carries a captured SQL block, set by the caller that
   * holds the captured slots. `false` drops the sentences that cite a block by its id; absent means
   * not known and they ship.
   */
  readonly capturedSql?: boolean;
};

/**
 * Derives the {@link StagePromptContext} from the loaded model + active filter. `visibleNodes`
 * counts what the view shows (the count `lineage_get_context` serves); `filterHides` is set when
 * the view's filters hide an object. With no model it degrades to zeros so
 * discovery still renders; `dbPlatform` stays platform-typed rather than carrying a "no model"
 * sentence, since it renders under a `- Platform:` label where a non-platform value reads as a
 * category error and the zero counts already say nothing is loaded.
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
 * @param analysisMode - Hop or session mode forwarded to {@link buildPhasePrompt} so active and
 *   synthesis compose CT as BB plus a column rider.
 */
export function buildHostStageSystemPrompt(
  phase: PromptPhase,
  ctx: StagePromptContext,
  analysisMode: 'bb' | 'ct' = 'bb',
): string {
  const base = buildGeneralSystemPrompt(ctx);
  const phaseSpecific = buildPhasePrompt(phase, analysisMode, ctx.filterHides !== undefined, ctx.capturedSql !== false);
  return [base, phaseSpecific].filter(Boolean).join('\n\n');
}

/**
 * System prompt for the code-driven **entry detector** (one structured pre-loop call). Classifies
 * semantic intent for discovery, including whether to offer the preview tool.
 */
export function buildEntryDetectorSystemPrompt(ctx: StagePromptContext): string {
  return [
    'Classify the latest user message of a SQL data-lineage chat into one entry route. Earlier turns only resolve what it refers to.',
    '- column_trace: the user explicitly asks to trace, follow or walk one or more named columns as a new lineage request; put those names in targetColumns.',
    '- visual_render: the user explicitly asks to render, draw, preview or open a lineage graph, diagram or panel.',
    '- discovery: everything else, and whenever in doubt — including a follow-up that mentions a column already named, a question about what is on screen, or a bare "trace"/"explore" with no column. The user can still switch to a column trace at the approval step.',
    '',
    `Context: platform ${ctx.dbPlatform}; ${ctx.totalSchemaCount} schemas; ${ctx.visibleNodes} of ${ctx.totalNodes} objects visible.`,
    ...(ctx.screen ? buildScreenStateSlot(ctx.screen) : []),
  ].join('\n');
}

/**
 * Directive system prompt for the restricted **SM-entry** turn, paired with a 4-tool registry
 * (`lineage_get_screen_state`, `lineage_search_objects`, `lineage_get_object_detail`,
 * `lineage_start_exploration`) under automatic tool choice: `lineage_start_exploration` opens the
 * `confirm_sm_start` gate. When `discoveryBudget` is false, a text-only reply ends the turn as
 * its answer; when `discoveryBudget` is true, `lineage_start_exploration` is required
 * (`requiredTerminalTool`) and text-only replies are rejected and repaired. For a column trace
 * the detected columns are surfaced so the model passes them as `targetColumns`.
 *
 * @param targetColumns - Columns to trace when the entry route is `column_trace`; omitted
 *   otherwise.
 * @param discoveryBudget - True when entered via a `discovery_budget` reroute, where
 *   `lineage_start_exploration` is required and the text-only ambiguity branch is omitted.
 * @param resolvedOrigin - Canonical node id the host resolved from a `/trace` command; it replaces
 *   the search-and-resolve rule, since there is nothing left to resolve.
 * @param entry - The origin and goal a completed follow-up handed over; they seed the proposal.
 */
export function buildSmEntrySystemPrompt(
  ctx: StagePromptContext,
  targetColumns?: string[],
  discoveryBudget = false,
  resolvedOrigin?: string | null,
  entry?: EntryTask | null,
): string {
  const base = buildGeneralSystemPrompt(ctx);
  const ctLine = targetColumns?.length
    ? `Column trace: analysisMode "ct", targetColumns [${targetColumns.map((c) => `"${escapePromptText(c)}"`).join(', ')}].`
    : '';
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
  const base = buildGeneralSystemPrompt(ctx);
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
 * committed hop; the thread then holds this message alone. Per-hop task, focus context and
 * `<short_term_memory>` ride the following worker message, hop protocol and session memo stay in
 * the stable `system`. The anchor keeps the conversation leading with a `user` turn (strict
 * providers reject a leading assistant turn), so it stays a one-line continuation directive, not
 * per-hop task config. The incomplete-stop path keeps the last tool pair instead
 * (`extractShortTermMemory`).
 */
export function buildActiveContinuationAnchor(): string {
  return 'Analyze `focus_node`.';
}
