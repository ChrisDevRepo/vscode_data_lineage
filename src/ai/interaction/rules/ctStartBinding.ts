/**
 * Provenance binding for a CT start claim: the classifier designates start spans in the verbatim
 * user text; this boundary verifies each claim resolves to exactly one table or view before a card
 * is stored. It accepts or refuses, never infers a designation from a mention and never repairs.
 */
import { normalizeNodeReferenceText } from '../../../engine/shared/nodeIdResolution';
import { normalizeColName, schemaKey, splitSqlName, stripBrackets } from '../../../utils/sql';
import type { AiSession } from '../../session/session';
import { getNodeColumns, buildNodeMap } from '../../support/graphUtils';
import { resolveModelNodeId } from '../../support/inputNormalization';
import { NAME_TOKEN } from './startExplorationRules';

export interface StartObjectSpan {
  readonly text: string;
  readonly occurrence: number;
}

export interface CtStartBinding {
  readonly sessionId: string;
  readonly round: number;
  readonly model: AiSession['model'];
  readonly revision: number | undefined;
  readonly prompt: string | null;
  readonly origin: string | null;
  readonly columns: readonly string[] | null;
  readonly refinementText?: string;
}

/** The turn's binding before any designation: no origin is authorized until a claim resolves. */
export function turnCtStartBinding(session: AiSession, prompt: string | null): CtStartBinding {
  return { sessionId: session.id, round: session.currentRoundId, model: session.model,
    revision: session.pendingExploration?.revision, prompt, origin: null, columns: null };
}

/** Whether a binding still describes this session's current turn, catalog and held revision. */
export function currentCtStartBinding(binding: CtStartBinding, session: AiSession): boolean {
  return binding.sessionId === session.id && binding.round === session.currentRoundId && binding.model === session.model &&
    binding.revision === session.pendingExploration?.revision && binding.prompt === session.currentTurnPrompt;
}

/** A separately authored structured origin is already an explicit start designation. */
export function resolveCtExplicitOrigin(session: AiSession, text: string): string | null {
  const { model } = session;
  if (!model) return null;
  const nodes = buildNodeMap(model);
  const canonical = resolveModelNodeId(text, nodes, model.identifierCaseSensitive);
  const node = canonical === null ? undefined : nodes.get(canonical);
  return node?.type === 'table' || node?.type === 'view' ? canonical : null;
}

/** Resolve only the classifier's designated start spans from the original user text. */
function resolveCtStartSpans(session: AiSession, prompt: string, spans: readonly StartObjectSpan[]): string | null {
  const model = session.model;
  if (!model || spans.length === 0) return null;
  const nodes = buildNodeMap(model);
  const cs = model.identifierCaseSensitive;
  const ownersOf = (name: string): string[] => {
    const parts = splitSqlName(name);
    if (parts.length === 1) {
      const key = schemaKey(stripBrackets(parts[0]), cs);
      return model.nodes.filter(node => schemaKey(node.name, cs) === key).map(node => node.id);
    }
    const canonical = resolveModelNodeId(name, nodes, cs);
    return canonical === null ? [] : [canonical];
  };

  // Formatting characters are insignificant to identifier identity, as in the mention guard.
  const referenceText = normalizeNodeReferenceText(prompt);
  const offsets = new Map<string, number>();
  for (const [text] of referenceText.matchAll(NAME_TOKEN)) offsets.set(text, (offsets.get(text) ?? 0) + 1);
  const origins = new Set<string>();
  for (const { text: rawText, occurrence } of spans) {
    const text = normalizeNodeReferenceText(rawText);
    if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > (offsets.get(text) ?? 0)) return null;
    const names = new Set(ownersOf(text));
    const segments = splitSqlName(text);
    if (segments.length > 1) {
      const column = normalizeColName(segments[segments.length - 1], cs);
      for (const owner of ownersOf(segments.slice(0, -1).join('.'))) {
        if (getNodeColumns(owner, nodes, session.columnStore)?.some(def => normalizeColName(def.name, cs) === column)) names.add(owner);
      }
    }
    if (names.size !== 1) return null;
    const [origin] = names;
    const node = nodes.get(origin);
    if (node?.type !== 'table' && node?.type !== 'view') return null;
    origins.add(origin);
  }
  return origins.size === 1 ? origins.values().next().value ?? null : null;
}

/** A new claim replaces earlier authority even when its spans fail to resolve. */
export function bindCtStartClaim(binding: CtStartBinding, session: AiSession, prompt: string, spans: readonly StartObjectSpan[]): CtStartBinding {
  return { ...binding, origin: currentCtStartBinding(binding, session) ? resolveCtStartSpans(session, prompt, spans) : null };
}

/** Compare against the same declared column names the engine uses, including names with dots. */
export function matchesCtStartColumns(session: AiSession, origin: string, expected: readonly string[], actual: readonly string[]): boolean {
  const { model } = session;
  if (!model) return false;
  const normalize = (column: string | undefined) => normalizeColName(column ?? '', model.identifierCaseSensitive);
  const declared = new Set(getNodeColumns(origin, buildNodeMap(model), session.columnStore)?.map(column => normalize(column.name)));
  const expectedKeys = new Set(expected.map(column => declared.has(normalize(column))
    ? normalize(column) : normalize(splitSqlName(column).at(-1))));
  const actualKeys = new Set(actual.map(normalize));
  return expectedKeys.size === actualKeys.size && [...expectedKeys].every(column => actualKeys.has(column));
}