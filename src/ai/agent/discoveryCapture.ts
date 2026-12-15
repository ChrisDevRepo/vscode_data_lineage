/** Detects a multi-object discovery walk from accepted graph-owned tool observations. */
import { z } from 'zod';
import { normalizeNodeReferenceText } from '../../engine/shared/nodeIdResolution';
import { normalizeName } from '../../engine/shared/sqlIdentifier';
import { mentionedObjects, NAME_TOKEN } from '../interaction/rules/startExplorationRules';
import type { ToolAttemptObservation } from './toolAttempt';
import type { AiSession } from '../session/session';
import { REJECTION_CODES } from '../support/rejectionCodes';
import type { ToolRejection } from '../support/toolErrorEnvelope';
import type { TurnTokenBudget } from '../support/tokenBudget';

/** The captured walk used to seed the SM-offer pill / `lineage_start_exploration`. */
interface DiscoveryWalk {
  /** Distinct objects inspected via `lineage_get_object_detail` (≥ 2 to qualify). */
  readonly walkCount: number;
  /** The first inspected node id — the SM-offer origin. */
  readonly origin: string;
  /** The AI's final discovery answer (markdown), for the deeper-analysis seed prompt. */
  readonly answer: string;
}

const OBJECT_DETAIL_TOOL = 'lineage_get_object_detail';

const NodeCountsView = z.object({ nodes: z.number() }).loose();

/**
 * The over-budget refusal as any catalog tool serves it: the rejection (`detail.counts`,
 * `detail.scope_proposal`).
 */
const OverBudgetResultView = z.object({
  code: z.literal(REJECTION_CODES.overDiscoveryBudget),
  detail: z.object({
    counts: NodeCountsView.optional(),
    scope_proposal: z.object({ origin: z.string().trim().min(1) }).loose().optional(),
  }).loose().optional(),
}).loose();

const ObjectDetailIdView = z.object({ id: z.string().trim().min(1) }).loose();

const UniqueSearchView = z.object({
  name_match: z.object({ status: z.literal('unique'), ids: z.tuple([z.string()]) }),
});

/** Reuse one accepted lookup matching both the user's sole named object and the scope guard. */
export function resolvedDiscoveryOrigin(
  observations: readonly ToolAttemptObservation[],
  refusal: ToolRejection | null,
  prompt: string,
  model: AiSession['model'],
): string | null {
  const origin = OverBudgetResultView.safeParse(refusal).data?.detail?.scope_proposal?.origin;
  if (!model || !origin) return null;
  const searches = observations.filter(o => o.toolName === 'lineage_search_objects');
  if (searches.length !== 1 || UniqueSearchView.safeParse(searches[0].data).data?.name_match.ids[0] !== origin) return null;
  // Require a complete qualified identifier. A partial name in a longer path or a guessed
  // schema for a bare name does not authorize skipping the search.
  const expected = normalizeName(origin, model.identifierCaseSensitive);
  const text = normalizeNodeReferenceText(prompt);
  for (const match of text.matchAll(NAME_TOKEN)) {
    if (normalizeName(match[0], model.identifierCaseSensitive) !== expected) continue;
    // Whitespace can split a longer SQL path across tokens. A sentence-ending
    // period followed by prose still ends the reference.
    const suffix = text.slice(match.index + match[0].length);
    if (text.slice(0, match.index).trimEnd().endsWith('.') || /^\s+\.|^\.\s*["\[]/u.test(suffix)) return null;
    const mentions = mentionedObjects(prompt, model, 'discovery');
    return mentions.size === 1 && mentions.has(origin) ? origin : null;
  }
  return null;
}

/**
 * Extracts a discovery walk from accepted provider-neutral observations (successful graph-owned
 * read results of the discovery phase) and the accepted final answer; the walk exists when at least
 * two distinct object-detail results were observed.
 *
 * @param onMalformed - Observable failure policy for canonical output that fails the Zod view.
 */
export function captureDiscoveryWalkFromObservations(
  observations: readonly ToolAttemptObservation[],
  answer: string,
  onMalformed?: (toolName: string, callId: string) => void,
): DiscoveryWalk | null {
  const inspected: string[] = [];
  for (const observation of observations) {
    if (observation.toolName !== OBJECT_DETAIL_TOOL) continue;
    const view = ObjectDetailIdView.safeParse(observation.data);
    if (!view.success) {
      onMalformed?.(observation.toolName, observation.callId);
      continue;
    }
    inspected.push(view.data.id.trim());
  }
  const distinct = new Set(inspected);
  if (distinct.size < 2) return null;
  return { walkCount: distinct.size, origin: inspected[0], answer };
}

/** A parsed `over_discovery_budget` rejection from any catalog tool; drives the user notice. */
interface OverBudgetNotice {
  /** Tool whose result carried the rejection envelope. */
  readonly toolName: string;
  /** Projected node count from the envelope, when the emitting guard provided one. */
  readonly nodes: number | null;
}

/**
 * Reads an `over_discovery_budget` rejection from any tool: the rejection of whichever tool carried
 * it. `null` for anything else.
 */
function readOverBudgetNotice(toolName: string, rejection: ToolRejection): OverBudgetNotice | null {
  const view = OverBudgetResultView.safeParse(rejection);
  if (!view.success) return null;
  return { toolName, nodes: view.data.detail?.counts?.nodes ?? null };
}

/**
 * Queues the user-visible discovery-budget notice for the turn's closing markdown, once per turn.
 * The envelope is model-facing, so without this notice a budget rejection is silent to the user
 * whenever the model does not mention it; it is recoverable, so it renders inline with the answer
 * rather than claiming the turn's error presentation.
 *
 * A result a phase honored as a control (the scope bundle's `reroute` in discovery: the mechanical
 * reroute into the consent-gated exploration path, whose approval gate is the signal) is no error
 * and queues no notice, which would announce an inline answer the turn will not give. A follow-up
 * refuses the scope without a reroute, so its notice is queued.
 *
 * @param budget - The turn's budget; names the settings the notice points to.
 * @param isError - The result ended the call as a rejection.
 */
export function queueDiscoveryBudgetNotice(session: Pick<AiSession, 'queueClosingNotice'>, budget: Pick<TurnTokenBudget, 'settingName'>, toolName: string, isError: boolean, rejection: ToolRejection | null): void {
  if (!isError) return;
  const notice = rejection && readOverBudgetNotice(toolName, rejection);
  if (!notice) return;
  const scope = notice.nodes !== null && notice.nodes > 0 ? ` (${notice.nodes} projected nodes)` : '';
  session.queueClosingNotice(
    'discovery_budget',
    `**Discovery budget reached** — \`${notice.toolName}\` was rejected${scope}: the requested scope is more than a quick answer loads (\`${budget.settingName('ai.discoveryNodeCap')}\`, \`${budget.settingName('ai.discoveryTokenBudget')}\`). Ask for a detailed analysis to cover it.`,
  );
}
