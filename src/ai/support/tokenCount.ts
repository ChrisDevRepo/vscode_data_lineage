/**
 * The one token counter: the bundled `o200k_base` encoder times a safety margin. The scope bundle's
 * DDL estimate and the discovery token budget it is checked against count with it, so a definition
 * is never "small" to one and "large" to the other. Kept apart from `tokenBudget.ts`, which the
 * regex-search worker bundles, so the 2 MB rank table stays out of the worker.
 */
import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import { checkScopeTokens, type DiscoveryBudgetRejection, type TurnTokenBudget } from './tokenBudget';

/**
 * Start factor on every token count, until a model's own usage calibrates its {@link TokenMargin}.
 * The counter is OpenAI's `o200k_base`; other models tokenize SQL and identifiers into more tokens,
 * and a 32k window has no room for the difference.
 */
const TOKEN_COUNT_MARGIN = 1.2;

/** Smallest request, in `o200k_base` tokens, whose usage calibrates: below it fixed overhead dominates. */
const CALIBRATION_MIN_TOKENS = 5_000;

/** Provider input below this share of the request's `o200k_base` count: the provider dropped part of it. */
const TRUNCATION_SHARE = 0.9;

/**
 * One model's factor from `o200k_base` tokens to its provider's tokens:
 * {@link TOKEN_COUNT_MARGIN} until a request of at least {@link CALIBRATION_MIN_TOKENS} reports its
 * input usage, then the largest provider-to-`o200k_base` ratio observed. A truncated request
 * measures the provider's trim, not its tokenizer, so it calibrates nothing.
 */
export class TokenMargin {
  private calibrated: number | undefined;

  public get value(): number {
    return this.calibrated ?? TOKEN_COUNT_MARGIN;
  }

  /**
   * Records one request's provider-reported input against its `o200k_base` count.
   * @returns `truncated` when the provider counted under {@link TRUNCATION_SHARE} of the request.
   */
  public observe(inputTokens: number, requestTokens: number): 'calibrated' | 'too-small' | 'truncated' {
    if (inputTokens < requestTokens * TRUNCATION_SHARE) return 'truncated';
    if (requestTokens < CALIBRATION_MIN_TOKENS) return 'too-small';
    this.calibrated = Math.max(this.calibrated ?? 0, inputTokens / requestTokens);
    return 'calibrated';
  }
}

let encoder: Tiktoken | undefined;

/** Unscaled `o200k_base` token count of `text`. */
export function rawTokens(text: string): number {
  encoder ??= new Tiktoken(o200kBase);
  return encoder.encode(text).length;
}

/**
 * Tokens `text` takes: the `o200k_base` count times `margin` (defaults to
 * {@link TOKEN_COUNT_MARGIN}), rounded up.
 */
export function countTokens(text: string, margin = TOKEN_COUNT_MARGIN): number {
  return Math.ceil(rawTokens(text) * margin);
}

/**
 * The discovery budget check for a request whose payload is `text` (a serialized reply or a
 * definition): its tokens are counted with {@link countTokens}, the counter the model port trims
 * with.
 */
export function checkScopeText(
  budget: TurnTokenBudget,
  requestedNodes: number,
  text: string,
): DiscoveryBudgetRejection | null {
  return checkScopeTokens(budget, requestedNodes, countTokens(text), text.length);
}
