/**
 * The one token counter: the bundled `o200k_base` encoder times a safety margin. The scope bundle's
 * DDL estimate and the discovery token budget it is checked against count with it, so a definition
 * is never "small" to one and "large" to the other. Kept apart from `tokenBudget.ts`, which the
 * regex-search worker bundles, so the 2 MB rank table stays out of the worker.
 */
import { AIMessage } from '@langchain/core/messages';
import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import { messageContentToText, type ModelMessage } from '../model/modelPort';
import { checkScopeTokens, type DiscoveryBudgetRejection, type TurnTokenBudget } from './tokenBudget';

let encoder: Tiktoken | undefined;

/**
 * Counts by text, newest last. Encoding is quadratic on a long run without whitespace (5000 chars
 * about 1.6 s), and the same held transcript text is counted again by every trim and request, so
 * each text is encoded once. Bounded by characters held; the oldest counts are dropped first.
 */
const MAX_CACHED_CHARS = 1_000_000;
const countByText = new Map<string, number>();
let cachedChars = 0;

/** Unscaled `o200k_base` token count of `text`. */
export function rawTokens(text: string): number {
  const cached = countByText.get(text);
  if (cached !== undefined) return cached;
  encoder ??= new Tiktoken(o200kBase);
  const count = encoder.encode(text).length;
  if (text.length <= MAX_CACHED_CHARS) {
    countByText.set(text, count);
    cachedChars += text.length;
    for (const [oldest] of countByText) {
      if (cachedChars <= MAX_CACHED_CHARS) break;
      countByText.delete(oldest);
      cachedChars -= oldest.length;
    }
  }
  return count;
}

/** Tokens `text` takes: the `o200k_base` count times `margin`, rounded up. */
export function countTokens(text: string, margin: number): number {
  return Math.ceil(rawTokens(text) * margin);
}

/**
 * One message's countable text: its own content plus every tool call it carries (name and
 * serialized arguments), since an `AIMessage` can hold a large tool-call payload — a
 * `present_result` draft, a search query — in `tool_calls` while `content` stays short or empty.
 * Counting `content` alone would leave that payload out of the trim and fit budgets entirely.
 */
export function countableText(message: ModelMessage): string {
  const text = messageContentToText(message.content);
  const calls = AIMessage.isInstance(message) ? message.tool_calls ?? [] : [];
  return calls.length === 0
    ? text
    : `${text}\n${calls.map((call) => `${call.name}(${JSON.stringify(call.args ?? {})})`).join('\n')}`;
}

/**
 * The discovery budget check for a request whose payload is `text` (a serialized reply or a
 * definition): its tokens are counted with {@link countTokens} at the budget's session margin, the
 * counter the model port trims with.
 */
export function checkScopeText(
  budget: TurnTokenBudget,
  requestedNodes: number,
  text: string,
): DiscoveryBudgetRejection | null {
  return checkScopeTokens(budget, requestedNodes, countTokens(text, budget.tokenMargin.value), text.length);
}
