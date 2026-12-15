/**
 * Composes the discovery-to-exploration handoff memo: the one-shot, no-tool LM round that turns the
 * user's discovery Q/A into the `<discovery_summary>` stable-prefix field every later hop and
 * synthesis prompt reads as established fact. Called once per reviewable proposal at proposal-build
 * time (`startExploration.ts`), never at approval; the text is cached on the revision-bound
 * proposal and approval reuses that exact string via `NavigationEngine.setDiscoverySummary`.
 */
import type { ModelPort } from '../../model/modelPort';
import { modelUserMessage } from '../../model/modelPort';
import { compileInstructionPlan, executeInstructionPlan, explorationFacts } from '../../agent/instructionPlan';
import { buildDiscoverySummaryComposePrompt } from '../../prompting/prompts';
import { BUNDLED_OUTPUT_DEFINITIONS, type OutputDefinitions } from '../../prompting/outputDefinitions';
import type { NavigationEngine } from '../../sm/smBase';
import type { ClassificationValue } from '../../session/classification';
import type { Logger } from '../../../utils/log';

/**
 * Composes the memo in one request, or returns `undefined` on an ordinary degrade (a blank reply,
 * or a non-abort provider failure) so the caller shows the approval card without a memo instead of
 * blocking an otherwise valid proposal. Brevity (2-4 sentences) is a prompt target, never a cap.
 *
 * @param model - Text-completion capability only; never dispatches tools.
 * @param signal - Host cancellation signal; an abort re-throws so the caller's cancellation path
 *   surfaces a clean cancel instead of a silently degraded memo.
 * @param logger - Optional diagnostic sink; a lost memo is WARN (degraded result), its rejection
 *   prose DEBUG, a thrown compose call ERROR (implementation/provider failure).
 * @param engine - The unpublished preview engine already initialized from the proposal being
 *   reviewed.
 */
export async function composeDiscoverySummaryText(
  model: Pick<ModelPort, 'generateStructured' | 'completeText'>,
  signal: AbortSignal | undefined,
  logger: Logger | undefined,
  lastDiscoveryQuestion: string,
  lastDiscoveryAnswer: string,
  classification: ClassificationValue,
  engine: NavigationEngine,
  definitions: OutputDefinitions = BUNDLED_OUTPUT_DEFINITIONS,
): Promise<string | undefined> {
  try {
    const scope = engine.getScopeSummary();
    const filters = scope.activeFilters;
    const analysisMode = engine.currentAnalysisMode;
    const targetColumns = analysisMode === 'ct' ? (engine.currentTargetColumns ?? undefined) : undefined;
    const contractSummary = [
      `- origin: ${engine.currentOrigin ?? '(unset)'}`,
      `- scope: ${scope.scopeCount} nodes`,
      `- direction: ${engine.currentDirection}`,
      `- analysisMode: ${analysisMode}`,
      ...(analysisMode === 'ct' ? [`- targetColumns: ${(targetColumns ?? []).join(', ')}`] : []),
      `- excludeTypes: ${filters.types.length ? filters.types.join(', ') : '(none)'}`,
      `- excludeSchemas: ${filters.schemas.length ? filters.schemas.join(', ') : '(none)'}`,
      `- excludeNodeIds: ${filters.nodeIds.length ? filters.nodeIds.join(', ') : '(none)'}`,
      `- passNodeIds: ${filters.passNodeIds.length ? filters.passNodeIds.join(', ') : '(none)'}`,
      `- classification: ${classification}`,
    ].join('\n');
    const memo = await executeInstructionPlan(model, compileInstructionPlan({
      kind: 'text',
      phase: 'compose',
      system: definitions.discovery_summary_system,
      facts: explorationFacts(analysisMode, targetColumns, {
        classification,
        memorySections: ['discovery_question', 'discovery_answer', 'approved_contract'],
      }),
      messages: [modelUserMessage(buildDiscoverySummaryComposePrompt(
        lastDiscoveryQuestion, lastDiscoveryAnswer, contractSummary, definitions,
      ))],
      signal,
    }));
    if (!memo) {
      logger?.warn('[DiscoveryHandoff] status=degraded reason=blank_summary');
      return undefined;
    }
    logger?.debug(`[DiscoveryHandoff] status=composed chars=${memo.length}`);
    return memo;
  } catch (err) {
    if (signal?.aborted) throw err;
    logger?.error('[DiscoveryHandoff] compose failed unexpectedly', err);
    return undefined;
  }
}
