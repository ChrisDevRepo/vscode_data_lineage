/**
 * Token budget: the single source of truth for AI delivery-mode decisions. Pure functions, no VS
 * Code imports. Discovery caps (`ai.discoveryNodeCap`, `ai.discoveryTokenBudget`) reject an
 * over-budget request with `over_discovery_budget`; no tool response is ever truncated. Exploration
 * admission limits live in {@link checkScopeAdmission}.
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
 * calibrates it. Other tokenizers spend more tokens on SQL, and a 32k window has no room for that.
 */
const START_TOKEN_MARGIN = 1.2;

/** Smallest request (`o200k_base` tokens) whose usage calibrates; below it overhead dominates. */
const CALIBRATION_MIN_TOKENS = 5_000;

/**
 * Provider input below this share of the message tokens (tools excluded) means the provider
 * dropped part of it. Tool JSON overstates the provider's own tool rendering, so it is excluded.
 */
const TRUNCATION_SHARE = 0.9;

/**
 * One model's factor from `o200k_base` tokens to provider tokens: {@link START_TOKEN_MARGIN} until
 * a request of at least {@link CALIBRATION_MIN_TOKENS} reports usage, then the largest ratio seen.
 * A truncated request measures the provider's trim, not its tokenizer, so it calibrates nothing.
 */
export class TokenMargin {
  private calibrated: number | undefined;

  public get value(): number {
    return this.calibrated ?? START_TOKEN_MARGIN;
  }

  /** Records one request's provider input. @returns `true` when the input was truncated. */
  public observe(inputTokens: number, requestTokens: number, toolTokens: number): boolean {
    if (inputTokens < (requestTokens - toolTokens) * TRUNCATION_SHARE) return true;
    if (requestTokens >= CALIBRATION_MIN_TOKENS) this.calibrated = Math.max(this.calibrated ?? 0, inputTokens / requestTokens);
    return false;
  }
}

/** Token budgets one turn runs under, fixed when the turn starts. */
export interface TurnTokenBudget {
  /** Input window of the model the turn selected, for the trace only; 0 when none is reported. */
  readonly modelWindowTokens: number;
  /** Pre-consent catalog-request caps. */
  readonly discovery: PhaseScopeBudget;
  /** Limits an exploration proposal is admitted under, read once per turn. */
  readonly exploration: ExplorationLimits;
  /** The selected model entry's {@link TokenMargin}; every count of the turn reads it. */
  readonly tokenMargin: TokenMargin;
  /** The host's name for a setting key, for the refusal text that tells the user which to raise. */
  readonly settingName: (key: string) => string;
}

/**
 * Discovery scope budget check, run before the catalog handler on each scope-expanding request.
 * On overflow the whole request is refused, never truncated. In discovery an oversized
 * `lineage_get_scope_bundle` reroutes to SM entry (the consent gate opens there); a follow-up on a
 * presented result, and a turn with an approval card held, get it as a correction. Counts use
 * `countTokens` (`tokenCount.ts`), so the check and the request's own figure share one counter.
 *
 * @returns `null` when the request fits both caps; otherwise the rejection.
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

/** A discovery-budget refusal carrying the request's counts and the caps. */
export type DiscoveryBudgetRejection = ToolRejection & {
  detail: {
    counts: { nodes: number; ddl_bytes: number };
    limits: { node_cap: number; token_budget: number };
  };
};


/**
 * Smallest input window a Copilot subscription model may report and still be offered. Applies
 * only to models with known windows; zero means unknown. A too-large request is not refused here:
 * the provider's error passes through.
 */
export const MIN_OFFERED_WINDOW_TOKENS = 32_000;


/**
 * One turn's immutable budget. Settings arrive validated from `readTurnSettings`, with no defaults
 * here. A non-positive window is carried as 0: no limit is sized from it, so the provider's own
 * too-large error passes through.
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
  /** Hops the run takes: one per procedure, view or function, and per queued table. */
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
 * The one exploration admission check, run on the dry-run proposal and on a scope change. Columns
 * tracked hop by hop are never counted. A refusal is the user's to act on; the model never narrows
 * a scope to fit.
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
