/**
 * Token budget: the single source of truth for AI delivery-mode decisions; pure functions, no VS
 * Code imports. Two discovery caps drive SM escalation: `ai.discoveryNodeCap` (default 10,
 * projected scope nodes) and `ai.discoveryTokenBudget` (default 10000, projected DDL tokens);
 * exceeding either rejects at the tool boundary with `over_discovery_budget`, pointing at
 * `lineage_start_exploration`. No tool response is ever truncated or sliced; an over-budget request
 * is hard-rejected with a hint. The exploration admission limits (`ai.maxRounds`,
 * `ai.maxTraceColumns`) live in {@link checkScopeAdmission}.
 */
import type { TurnSettings } from '../../configCore';
import { REJECTION_CODES } from './rejectionCodes';
import { makeRejection, type TextFault, type ToolRejection } from './toolErrorEnvelope';

/** The discovery phase's (nodeCap, tokenBudget) pair, from the turn's settings. */
interface PhaseScopeBudget {
  /** Maximum scope nodes the phase admits. */
  readonly nodeCap: number;
  /** Maximum estimated DDL tokens the phase admits. */
  readonly tokenBudget: number;
}

/** The limits an exploration proposal is admitted under: rounds and starting trace columns. */
interface ExplorationLimits {
  /** Maximum rounds of one exploration (`ai.maxRounds`); each procedure/view/function takes one. */
  readonly maxRounds: number;
  /** Maximum starting columns one column trace may select (`ai.maxTraceColumns`). */
  readonly maxTraceColumns: number;
}

/**
 * Start factor from `o200k_base` tokens to a provider's tokens, until the model's own usage
 * calibrates its margin. The counter is OpenAI's `o200k_base`; other models tokenize SQL and
 * identifiers into more tokens, and a 32k window has no room for the difference.
 */
const START_TOKEN_MARGIN = 1.2;

/**
 * Smallest request, in `o200k_base` tokens, whose usage calibrates: below it fixed overhead
 * dominates.
 */
const CALIBRATION_MIN_TOKENS = 5_000;

/**
 * Provider input below this share of the request's message tokens (`o200k_base`, without the
 * tools): the provider dropped part of it. A provider counts its own rendering of the tools, which
 * the tools' JSON overstates.
 */
const TRUNCATION_SHARE = 0.9;

/**
 * One model's factor from `o200k_base` tokens to its provider's tokens:
 * {@link START_TOKEN_MARGIN} until a request of at least {@link CALIBRATION_MIN_TOKENS} reports its
 * input usage, then the largest provider-to-`o200k_base` ratio observed. A truncated request
 * measures the provider's trim, not its tokenizer, so it calibrates nothing.
 */
export class TokenMargin {
  private calibrated: number | undefined;

  public get value(): number {
    return this.calibrated ?? START_TOKEN_MARGIN;
  }

  /**
   * Records one request's provider-reported input against its `o200k_base` count.
   * @param toolTokens - The part of `requestTokens` the tools' JSON takes.
   * @returns `true` when the provider counted under {@link TRUNCATION_SHARE} of the request's
   *   message tokens.
   */
  public observe(inputTokens: number, requestTokens: number, toolTokens: number): boolean {
    if (inputTokens < (requestTokens - toolTokens) * TRUNCATION_SHARE) return true;
    if (requestTokens >= CALIBRATION_MIN_TOKENS) this.calibrated = Math.max(this.calibrated ?? 0, inputTokens / requestTokens);
    return false;
  }
}

/**
 * Every token budget one turn runs under, carried by the turn's own objects (the request-scoped
 * model port and the turn's tool services). Every limit is fixed when the turn starts;
 * `tokenMargin` is the model entry's session margin, which the port calibrates.
 */
export interface TurnTokenBudget {
  /** Input window of the model the turn selected, for the trace only; 0 when none is reported. */
  readonly modelWindowTokens: number;
  /** Pre-consent catalog-request caps. */
  readonly discovery: PhaseScopeBudget;
  /** Limits an exploration proposal is admitted under, read once per turn. */
  readonly exploration: ExplorationLimits;
  /**
   * The selected model entry's {@link TokenMargin}: the one margin every count of the turn reads
   * and the model port calibrates from the provider's reported usage.
   */
  readonly tokenMargin: TokenMargin;
  /** The host's name for a setting key, for the refusal text that tells the user which to raise. */
  readonly settingName: (key: string) => string;
}

/**
 * Discovery scope budget check, fired per scope-expanding catalog request and run BEFORE the
 * catalog handler; on overflow the caller returns the structured rejection instead (no truncation,
 * the whole request is refused). In discovery an oversized `lineage_get_scope_bundle` never reaches
 * the model: its `reroute` control makes it a reroute terminal, the turn leaves discovery for
 * SM entry and the consent gate opens there; a follow-up on a presented result gets it as a
 * correction instead (refused, not rerouted). The caller counts the request's DDL tokens
 * (`countTokens` in `tokenCount.ts`), so the check and the request's own token figure share one
 * counter.
 *
 * @param budget - The calling turn's budget.
 * @param requestedNodes - Nodes the request would load (e.g. BFS result size).
 * @param requestedDdlTokens - Tokens the request's DDL takes.
 * @param requestedDdlBytes - The same DDL's length, reported in the rejection's counts.
 * @param refusal - The refusal's variant of the over-budget row, and its text facts.
 * @param extra - Facts the caller adds to `detail` after the counts and limits.
 * @returns `null` when the request fits both caps; otherwise the rejection carrying counts and
 *   limits in `detail` and the AI-facing hint.
 */
export function checkScopeTokens(
  budget: TurnTokenBudget,
  requestedNodes: number,
  requestedDdlTokens: number,
  requestedDdlBytes: number,
  refusal: Partial<Pick<TextFault<typeof REJECTION_CODES.overDiscoveryBudget>, 'variant' | 'facts'>> = {},
  extra: Readonly<Record<string, unknown>> = {},
): DiscoveryBudgetRejection | null {
  const { nodeCap, tokenBudget } = budget.discovery;
  if (!(requestedNodes > nodeCap || requestedDdlTokens > tokenBudget)) return null;
  const detail = {
    counts: { nodes: requestedNodes, ddl_bytes: requestedDdlBytes },
    limits: { node_cap: nodeCap, token_budget: tokenBudget },
    ...extra,
  };
  return makeRejection({ fault: { facts: {}, ...refusal, code: REJECTION_CODES.overDiscoveryBudget, typed: false }, detail }) as DiscoveryBudgetRejection;
}

/**
 * A discovery-budget refusal: the rejection with the request's measured counts and the caps in
 * `detail`.
 */
export type DiscoveryBudgetRejection = ToolRejection & {
  detail: {
    counts: { nodes: number; ddl_bytes: number };
    limits: { node_cap: number; token_budget: number };
  };
};


/**
 * The smallest input window a Copilot subscription model may report and still be offered: a low
 * boundary that keeps mini models out (`hiddenReason`, `vscodeLmTransport.ts`). It applies only
 * when the window is known (a window of 0 stays offered) and never to a BYOK or `ai.models` model.
 * A request too large for a model is not refused here: the provider's error passes through.
 */
export const MIN_OFFERED_WINDOW_TOKENS = 32_000;


/**
 * One turn's immutable budget for a model of `windowTokens` and the turn's settings. The settings
 * come from `readTurnSettings`, which holds each to its manifest range; the budget has no default
 * of them. A non-positive window means the provider reported none and is carried as 0: no
 * limit is sized from the window, so a request too large for the model passes the provider's error
 * through.
 */
export function calibrateTurnBudget(
  windowTokens: number,
  settings: TurnSettings & { readonly tokenMargin?: TokenMargin; readonly settingName?: (key: string) => string },
): TurnTokenBudget {
  const { discoveryNodeCap, discoveryTokenBudget, maxRounds, maxTraceColumns } = settings;
  return Object.freeze({
    modelWindowTokens: Math.max(0, windowTokens),
    discovery: Object.freeze({ nodeCap: discoveryNodeCap, tokenBudget: discoveryTokenBudget }),
    exploration: Object.freeze({ maxRounds, maxTraceColumns }),
    tokenMargin: settings.tokenMargin ?? new TokenMargin(),
    settingName: settings.settingName ?? ((key) => key),
  });
}

/** What the admission check measures of one proposed scope. */
export interface ProposedScope {
  /** Every node in the scope, tables included. */
  readonly nodes: number;
  /**
   * Hops the run takes: hops taken plus one per procedure, view or function, and queued table.
   */
  readonly rounds: number;
  /** Distinct starting columns selected at the origin; 0 for a BB scope. */
  readonly columns: number;
}

/** Which admission limit refused a scope. */
type ScopeRefusalLimit = 'rounds' | 'columns';

/** An over-limit scope: the axis that refused it, the limit reached and the user's way out. */
export interface ScopeRefusal {
  readonly limit: ScopeRefusalLimit;
  readonly reached: string;
  readonly wayOut: string;
}

/**
 * The one exploration admission check, run on the dry-run proposal before the approval card and on
 * a scope change: the run's hops against `ai.maxRounds`, then the trace's starting columns against
 * `ai.maxTraceColumns` (columns tracked hop by hop are never counted). A refusal is the user's to
 * act on; the model never narrows a scope to fit.
 *
 * @returns `null` when the scope is admitted; otherwise the refusal.
 */
export function checkScopeAdmission(budget: TurnTokenBudget, scope: ProposedScope): ScopeRefusal | null {
  const { maxRounds, maxTraceColumns } = budget.exploration;
  if (scope.rounds > maxRounds) {
    return {
      limit: 'rounds',
      reached: `round limit reached (${scope.rounds}/${maxRounds}); each object the analysis reads takes one round`,
      wayOut: `narrow the scope (exclude a schema, one direction, fewer levels) or raise \`${budget.settingName('ai.maxRounds')}\``,
    };
  }
  if (scope.columns > maxTraceColumns) {
    return {
      limit: 'columns',
      reached: `column limit reached (${scope.columns}/${maxTraceColumns}); a column trace follows at most that many starting columns`,
      wayOut: `trace fewer columns or raise \`${budget.settingName('ai.maxTraceColumns')}\``,
    };
  }
  return null;
}

/** Maximum regex query length; input validation against ReDoS (catastrophic backtracking). */
export const REGEX_MAX_LENGTH = 200;
