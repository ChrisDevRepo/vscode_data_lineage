/**
 * Provenance binding for a CT start claim, which must resolve to exactly one table or view before a
 * card is stored. A turn binds the start it resolves: the spans the classifier designates in the
 * user's verbatim words, the bracketed name that opens a `/trace`, or the discovered object of the
 * deeper-analysis button. A turn that resolves none leaves the start to the AI's proposal, and the
 * user confirms it on the card. It never repairs a claim.
 */
import { normalizeNodeReferenceText, resolveModelNodeId } from '../../../engine/shared/nodeIdResolution';
import { normalizeColName, schemaKey, splitSqlName, stripBrackets } from '../../../utils/sql';
import type { AiSession } from '../../session/session';
import { getNodeColumns } from '../../support/graphUtils';
import { getModelNodeMap } from '../../tools/handlers/toolServices';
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
  /** The entry detector's column-trace verdict for this turn; undefined when no classifier ran. */
  readonly ctEntry?: boolean;
  readonly refinementText?: string;
}

/** The turn's binding before any designation. */
export function turnCtStartBinding(session: AiSession, prompt: string | null): CtStartBinding {
  return { sessionId: session.id, round: session.currentRoundId, model: session.model,
    revision: session.pendingExploration?.revision, prompt, origin: null };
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
  const nodes = getModelNodeMap(model);
  const canonical = resolveModelNodeId(text, nodes, model.identifierCaseSensitive);
  const node = canonical === null ? undefined : nodes.get(canonical);
  return node?.type === 'table' || node?.type === 'view' ? canonical : null;
}

/**
 * What each designated start span names in the user's text: an object id, else the span as written.
 * `[]` when a span is not in that text. A name that is an object is not read as `table.column`.
 */
function designatedStarts(session: AiSession, prompt: string, spans: readonly StartObjectSpan[]): string[] {
  const model = session.model;
  if (!model) return [];
  const nodes = getModelNodeMap(model);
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
  const starts: string[] = [];
  for (const { text: rawText, occurrence } of spans) {
    const text = normalizeNodeReferenceText(rawText);
    if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > (offsets.get(text) ?? 0)) return [];
    const names = new Set(ownersOf(text));
    const segments = splitSqlName(text);
    if (segments.length > 1) {
      const column = normalizeColName(segments[segments.length - 1], cs);
      // A three-part name names its object even with a mistyped column; the column check answers.
      for (const owner of ownersOf(segments.slice(0, -1).join('.')).filter(id => segments.length > 2 || getNodeColumns(id, nodes, session.columnStore)?.some(def => normalizeColName(def.name, cs) === column))) names.add(owner);
    }
    starts.push(names.size === 1 ? [...names][0] : text);
  }
  return starts;
}

/** A new claim replaces earlier authority even when its spans fail to resolve. */
export function bindCtStartClaim(binding: CtStartBinding, session: AiSession, prompt: string, spans: readonly StartObjectSpan[]): CtStartBinding {
  const [origin, ...others] = currentCtStartBinding(binding, session) ? new Set(designatedStarts(session, prompt, spans)) : [];
  return { ...binding, origin: origin && !others.length ? resolveCtExplicitOrigin(session, origin) : null };
}
