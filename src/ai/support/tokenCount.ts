/**
 * The one token counter: the bundled `o200k_base` encoder times a safety margin. The scope DDL
 * estimate and the discovery budget share it, so a definition is never small to one and large to
 * the other. Kept apart so the 2 MB rank table stays out of the regex-search worker.
 */
import { AIMessage } from '@langchain/core/messages';
import { countTokens as countO200kTokens, setMergeCacheSize } from 'gpt-tokenizer/encoding/o200k_base';
import type { ModelMessage } from '../model/modelPort';

// User text may literally contain tokenizer markers, including in SQL strings.
const ordinaryText = { disallowedSpecial: new Set<string>() };
// The encoder's own cache holds full token arrays per piece, so it is disabled.
setMergeCacheSize(0);

/** Counts by text, bounded by characters held; the oldest are dropped first. */
const MAX_CACHED_CHARS = 1_000_000;
const countByText = new Map<string, number>();
let cachedChars = 0;

/** Unscaled `o200k_base` token count of `text`. */
export function rawTokens(text: string): number {
  const cached = countByText.get(text);
  if (cached !== undefined) return cached;
  const count = countO200kTokens(text, ordinaryText);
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
 * A message's countable text: its content plus every tool call (name and arguments). A large
 * payload can sit in `tool_calls` while `content` stays short, and counting content alone would
 * leave it out of the trim and fit budgets.
 */
export function countableText(message: ModelMessage): string {
  const text = message.text;
  const calls = AIMessage.isInstance(message) ? message.tool_calls ?? [] : [];
  return calls.length === 0
    ? text
    : `${text}\n${calls.map((call) => `${call.name}(${JSON.stringify(call.args ?? {})})`).join('\n')}`;
}
