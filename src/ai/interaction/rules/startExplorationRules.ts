import { normalizeNodeReferenceText } from '../../../engine/shared/nodeIdResolution';
import { normalizeName } from '../../../engine/shared/sqlIdentifier';
import { ANY_IDENT } from '../../../engine/shared/sqlRegex';
import { quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../../utils/sql';
import { DEFAULT_EXPLORATION_QUESTION } from '../../sm/smTypes';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { makeRejection, type ToolRejection } from '../../support/toolErrorEnvelope';

/** `null` means the rule passed. */
type InteractionRuleResult = ToolRejection | null;

const NAME_PART = `(?:${ANY_IDENT.source}|"(?:[^"]|"")+")`;
const NAME_REFERENCE = new RegExp(`${NAME_PART}(?:\\s*\\.\\s*${NAME_PART})*`, 'gu');
const SINGLE_IDENTIFIER = new RegExp(`^(?:${ANY_IDENT.source})$`, 'u');

/**
 * Complete identifier tokens of a user text, for counting verbatim designation occurrences: a
 * qualified column is one token, so its table prefix is not a separate occurrence, and a name
 * embedded in a longer word never matches. The dot stays strict so a sentence-final period before
 * a capitalized word does not read as a qualifier. Same identifier grammar as NAME_REFERENCE.
 */
export const NAME_TOKEN = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_@$#.\[\]"])${NAME_PART}(?:\.${NAME_PART})*(?![\p{L}\p{M}\p{N}_@$#\[\]"])`,
  'gu',
);

interface MentionCatalog {
  readonly nodes: ReadonlyArray<{ id: string; name: string; type: string }>;
  readonly identifierCaseSensitive?: boolean;
}

/** Only tables and views are eligible column-trace mentions. */
export function mentionedCtObjects(prompt: string, model: MentionCatalog): ReadonlySet<string> {
  return mentionedObjects(prompt, model, 'ct');
}

/**
 * Finds all possible catalog identities named in the current text. Qualified spellings use the
 * loaded catalog, while bare names retain every matching object. A mention by itself grants
 * no start or exclusion role.
 */
export function mentionedObjects(prompt: string, model: MentionCatalog, mode: 'ct' | 'discovery'): ReadonlySet<string> {
  const caseSensitive = model.identifierCaseSensitive;
  const key = (name: string) => schemaKey(name, caseSensitive);
  const byName = new Map<string, string[]>();
  const byQualifiedName = new Map<string, string>();
  for (const node of model.nodes) {
    if (mode === 'ct' && node.type !== 'table' && node.type !== 'view') continue;
    const name = key(node.name);
    const ids = byName.get(name);
    if (ids) ids.push(node.id);
    else byName.set(name, [node.id]);
    byQualifiedName.set(normalizeName(node.id, caseSensitive), node.id);
  }

  const mentions = new Set<string>();
  const referenceText = normalizeNodeReferenceText(prompt);
  for (const [raw] of referenceText.matchAll(NAME_REFERENCE)) {
    const parts = splitSqlName(raw).map(part => stripBrackets(part.trim()));
    let qualified = false;
    for (let index = 1; index < parts.length; index++) {
      const name = `${quoteIdentifier(parts[index - 1])}.${quoteIdentifier(parts[index])}`;
      const id = byQualifiedName.get(normalizeName(name, caseSensitive));
      if (id) { mentions.add(id); qualified = true; }
    }
    if (!qualified) {
      for (const part of parts) for (const id of byName.get(key(part)) ?? []) mentions.add(id);
    }
  }
  // A chat message may use a catalog label with spaces or punctuation without SQL delimiters.
  const normalizedPrompt = key(referenceText);
  for (const [name, ids] of byName) {
    if (!SINGLE_IDENTIFIER.test(name) && normalizedPrompt.includes(name)) {
      for (const id of ids) mentions.add(id);
    }
  }
  return mentions;
}

/**
 * Resolves the canonical user question for an exploration from user-authored text only, never the
 * model's paraphrase (which anchors every hop and synthesis to the wrong text): the retained
 * verbatim discovery prompt covers approve-gate and follow-up flows, and the current turn's
 * verbatim prompt covers direct free-text entry.
 * `pendingInitQuestion` outranks the turn's prompt because callers supply it only while refining a
 * held proposal, where the prompt is the scope change ("skip DimCalendar") and it is the last
 * surviving copy of the question once the sliding-memory wipe removes the original chat turn.
 *
 * @param sources - The candidate question sources in provenance order.
 * @returns The canonical question, or null when no source is available.
 */
export function resolveCanonicalQuestion(sources: {
  lastDiscoveryQuestion: string | null;
  currentTurnPrompt: string | null;
  pendingInitQuestion: string | undefined;
}): string | null {
  const pick = (v: string | null | undefined): string | null =>
    typeof v === 'string' && v.trim().length > 0 && v.trim() !== DEFAULT_EXPLORATION_QUESTION
      ? v
      : null;
  return pick(sources.lastDiscoveryQuestion)
    ?? pick(sources.pendingInitQuestion)
    ?? pick(sources.currentTurnPrompt);
}

/** Rejects named columns inherited into a BB refine without mutating state; `null` if none. */
export function evaluateBbTargetColumnsRule(targetColumns: readonly string[] | null | undefined): InteractionRuleResult {
  if (!targetColumns?.length) return null;
  return makeRejection({ fault: { code: REJECTION_CODES.ctFieldForbiddenInBb, path: ['targetColumns'], typed: false }, reasonGroup: 'plain' });
}

/**
 * Duplicate-start guard for a live engine when no refine loop is active; an error when already
 * started without refining, else null.
 */
export function evaluateAlreadyStartedRule(hasLiveEngine: boolean, isRefining: boolean): InteractionRuleResult {
  if (!(hasLiveEngine && !isRefining)) return null;
  return makeRejection({ fault: { code: REJECTION_CODES.alreadyStarted }, detail: { next_action: 'submit_findings' } });
}

/**
 * Enforces one start_exploration call per LM round (compares the previous start's round id with the
 * current one); an error when called in parallel, else null.
 */
export function evaluateParallelStartRule(
  priorStartRoundId: number | null,
  currentRoundId: number,
): InteractionRuleResult {
  if (priorStartRoundId === null || priorStartRoundId !== currentRoundId) return null;
  return makeRejection({ fault: { code: REJECTION_CODES.parallelCallForbidden } });
}

