/**
 * Deterministic slash-command routing. `/trace` and `/search` state intent through command syntax,
 * so no model picks their route; the structured entry detector reads a `/trace` start the syntax
 * alone does not settle, and all free prose. Keyword matching never selects a route.
 */
import { stripBrackets } from '../../utils/sql';
import type { AgentEntryRoute, AgentExecutionTrigger } from './state';

/** A pinned entry route for a recognized deterministic command/intent. */
interface SlashRoute {
  /** Entry route pinned by the command. */
  readonly entry: AgentEntryRoute;
  /** Mechanical command source; separate from the semantic route. */
  readonly trigger: AgentExecutionTrigger;
  /** Columns parsed from a `/trace [schema].[table].[column]` request; `null` when none. */
  readonly targetColumns: string[] | null;
  /**
   * Object ids the command names, in bracket form and first-seen order: a 3+ part chain minus its
   * column, a 2-part id whole.
   */
  readonly origins: string[];
}

const SLASH_RE = /^\s*\/(trace|search)\b[ \t]*/i;
/** `/clear` and its alias `/new`, as the whole message. */
const CLEAR_RE = /^\s*\/(?:clear|new)\s*$/i;
/** One bracketed identifier; `]]` inside is an escaped `]`. */
export const BRACKET_IDENTIFIER = String.raw`\[(?:[^\]]|\]\])+\]`;
const BRACKET_TOKEN_RE = new RegExp(BRACKET_IDENTIFIER, 'g');
/**
 * One contiguous dot-joined bracket chain of 2+ parts, e.g. `[schema].[table]` or
 * `[schema].[table].[column]`.
 */
const BRACKET_CHAIN_RE = new RegExp(`(?:${BRACKET_IDENTIFIER}\\.)+${BRACKET_IDENTIFIER}`, 'g');

/**
 * Whether the message is the host `/clear` (alias `/new`). The host handles it with no model call,
 * so it never reaches {@link detectSlashRoute}. Only the whole message counts.
 */
export function isClearCommand(prompt: string): boolean {
  return CLEAR_RE.test(prompt);
}

/**
 * Pins an entry route for a leading `/trace` or `/search`; the graph may ask for a `/trace` start.
 * `/trace` carries `column_trace` only when the text names a fully-qualified column; otherwise it
 * stays `discovery`, so the command trigger (not a fabricated visual verdict) opens BB SM.
 *
 * @returns The pinned route, or `null` when no recognized command leads the prompt (the caller
 *   then runs the LLM entry detector).
 */
export function detectSlashRoute(prompt: string): SlashRoute | null {
  const match = SLASH_RE.exec(prompt);
  if (!match) return null;
  if (match[1].toLowerCase() === 'search') {
    return { entry: 'discovery', trigger: 'free_text', targetColumns: null, origins: [] };
  }
  const { columns, origins } = parseTraceNames(prompt.slice(match[0].length).trimStart());
  return { entry: columns ? 'column_trace' : 'discovery', trigger: 'slash_trace', targetColumns: columns, origins };
}

/**
 * Extracts the names a `/trace` text carries from each contiguous dot-joined bracket chain. A chain
 * of 3+ parts (`[schema].[table].[column]`) contributes its last token as a column and the rest as
 * an object id; a 2-part `[schema].[object]` is an object id whole, no column; a bare `[X]` is
 * neither. Two ids named separately in one sentence never combine into a fabricated chain.
 * `columns` is `null` when none were named.
 */
function parseTraceNames(text: string): { columns: string[] | null; origins: string[] } {
  const columns: string[] = [];
  const origins = new Set<string>();
  for (const chainMatch of text.matchAll(BRACKET_CHAIN_RE)) {
    const tokens = [...chainMatch[0].matchAll(BRACKET_TOKEN_RE)].map(m => m[0]);
    const hasColumn = tokens.length >= 3;
    const origin = (hasColumn ? tokens.slice(0, -1) : tokens).join('.');
    if (hasColumn) columns.push(stripBrackets(tokens[tokens.length - 1]).trim());
    origins.add(origin);
  }
  return { columns: columns.length > 0 ? columns : null, origins: [...origins] };
}
