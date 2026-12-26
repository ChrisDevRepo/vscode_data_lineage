/**
 * Deterministic slash-command routing. `/trace` and `/search` state intent through command syntax,
 * so no model picks their route; whatever follows the command goes to the AI as written. The
 * structured entry detector routes all free prose. Keyword matching never selects a route.
 */
import { BRACKET_IDENT } from '../../engine/shared/sqlRegex';
import { stripBrackets } from '../../utils/sql';
import type { AgentExecutionTrigger } from './state';

/** What the syntax of a recognized command settles. */
interface SlashRoute {
  /** Mechanical command source; separate from the semantic route. */
  readonly trigger: AgentExecutionTrigger;
  /** Columns the text names on {@link origin} as `[schema].[table].[column]`; `null` when none. */
  readonly targetColumns: string[] | null;
  /** The object whose bracketed name opens a `/trace` text, as written; `null` when none does. */
  readonly origin: string | null;
}

const SLASH_RE = /^\s*\/(trace|search)\b[ \t]*/i;
/** `/clear` and its alias `/new`, as the whole message. */
const CLEAR_RE = /^\s*\/(?:clear|new)\s*$/i;
/** One bracketed identifier; `]]` inside is an escaped `]`. */
const BRACKET_TOKEN_RE = new RegExp(BRACKET_IDENT.source, 'g');
/**
 * One contiguous dot-joined bracket chain of 2+ parts, e.g. `[schema].[table]` or
 * `[schema].[table].[column]`.
 */
const BRACKET_CHAIN_RE = new RegExp(`(?:${BRACKET_IDENT.source}\\.)+${BRACKET_IDENT.source}`, 'g');

/**
 * Whether the message is the host `/clear` (alias `/new`). The host handles it with no model call,
 * so it never reaches {@link detectSlashRoute}. Only the whole message counts.
 */
export function isClearCommand(prompt: string): boolean {
  return CLEAR_RE.test(prompt);
}

/**
 * Reads a leading `/trace` or `/search`.
 *
 * @returns The command's route, or `null` when no recognized command leads the prompt (the caller
 *   then runs the LLM entry detector).
 */
export function detectSlashRoute(prompt: string): SlashRoute | null {
  const match = SLASH_RE.exec(prompt);
  if (!match) return null;
  if (match[1].toLowerCase() === 'search') return { trigger: 'free_text', targetColumns: null, origin: null };
  return { trigger: 'slash_trace', ...parseTraceStart(prompt.slice(match[0].length).trimStart()) };
}

/**
 * Reads the start from the contiguous dot-joined bracket chain that opens a `/trace` text. A chain
 * of 3+ parts (`[schema].[table].[column]`) is an object id and its column, a 2-part
 * `[schema].[object]` an object id whole, a bare `[X]` neither. A later chain adds only a column of
 * that same object: what any other name means is the AI's to read.
 */
function parseTraceStart(text: string): Pick<SlashRoute, 'targetColumns' | 'origin'> {
  let origin: string | null = null;
  const columns: string[] = [];
  for (const chain of text.matchAll(BRACKET_CHAIN_RE)) {
    const tokens = [...chain[0].matchAll(BRACKET_TOKEN_RE)].map(m => m[0]);
    const column = tokens.length >= 3 ? tokens.pop() : undefined;
    if (chain.index === 0) origin = tokens.join('.');
    const col = column ? stripBrackets(column).trim() : '';
    if (col && tokens.join('.') === origin) columns.push(col);
  }
  return { targetColumns: columns.length > 0 ? columns : null, origin };
}
