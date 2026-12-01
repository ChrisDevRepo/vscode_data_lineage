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
import { START_TOKEN_MARGIN, checkScopeTokens, type DiscoveryBudgetRejection, type TurnTokenBudget } from './tokenBudget';

let encoder: Tiktoken | undefined;

/** Unscaled `o200k_base` token count of `text`. */
export function rawTokens(text: string): number {
  encoder ??= new Tiktoken(o200kBase);
  return encoder.encode(text).length;
}

/**
 * Tokens `text` takes: the `o200k_base` count times `margin` (defaults to
 * {@link START_TOKEN_MARGIN}), rounded up.
 */
export function countTokens(text: string, margin = START_TOKEN_MARGIN): number {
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
