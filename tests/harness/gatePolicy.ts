/** The simulated consent gate of a headless turn: its rounds, stated cards and card receipts. */
import { z } from 'zod';
import type { PendingExplorationProposal } from '../../src/ai/session/session';

/**
 * How one gate round is answered: the harness answers via `resumeGate`, like the panel's gate
 * decision. The `--gate` JSON array is a list of these.
 *
 * @remarks
 * Round *N* answers the run's *N*-th card, counted across its turns; a card past the list has no
 * answer. The one Change that corrects a card (`StatedCardSchema`) is no round.
 */
export const GateRoundSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approve') }),
  z.strictObject({ kind: z.literal('deny') }),
  z.strictObject({ kind: z.literal('refine'), instruction: z.string().trim().min(1) }),
]);
export type GateRoundPolicy = z.infer<typeof GateRoundSchema>;

const DepthSideSchema = z.strictObject({
  levels: z.union([z.int().min(0), z.literal('all')]),
  exactness: z.enum(['exact', 'approximate']),
});

const StatedFieldsSchema = z.strictObject({
  origin: z.string().min(1),
  analysisMode: z.enum(['ct', 'bb']),
  targetColumns: z.array(z.string()),
  direction: z.enum(['upstream', 'downstream', 'bidirectional']),
  depthIntent: z.strictObject({ upstream: DepthSideSchema, downstream: DepthSideSchema }).partial(),
  excludeTypes: z.array(z.string()),
  excludeSchemas: z.array(z.string()),
  excludeNodeIds: z.array(z.string()),
  caseSensitive: z.boolean(),
}).partial();

/**
 * The card a turn is expected to show; a field or depth side left out is not compared. The
 * `--expect-cards` JSON array holds one per turn, `null` for a turn that states none.
 * `caseSensitive` compares names as written, for a database that tells them apart by case.
 * `afterChange` holds the whole card expected after the turn's 1st, 2nd, … declared Change.
 */
export const StatedCardSchema = StatedFieldsSchema.extend({ afterChange: z.array(StatedFieldsSchema).optional() });
export type StatedCard = z.infer<typeof StatedCardSchema>;

/**
 * The workload dimensions of a proposed card, as the user sees them before deciding; prose is
 * excluded so two cards compare by what they would cost. Read by `runTurn` for the gate receipt.
 */
export function approvalWorkload(proposal: Pick<PendingExplorationProposal, 'classification' | 'init'>) {
  const init = proposal.init;
  const sorted = (values: readonly string[] | undefined) => [...new Set(values ?? [])].sort();
  return {
    classification: proposal.classification,
    origin: init.origin,
    analysisMode: init.analysisMode ?? (init.targetColumns?.length ? 'ct' : 'bb'),
    targetColumns: sorted(init.targetColumns),
    direction: init.direction ?? 'bidirectional',
    depthIntent: structuredClone(init.depthIntent),
    excludeTypes: sorted(init.excludeTypes),
    excludeSchemas: sorted(init.excludeSchemas),
    excludeNodeIds: sorted(init.excludeNodeIds),
  };
}

export type ApprovalWorkload = ReturnType<typeof approvalWorkload>;

/** A shown card, and the Change that corrected it. */
export interface CardReceipt {
  /** The workload of the card as it was answered: the revised card after a correction. */
  readonly approval: { readonly actual: ApprovalWorkload };
  /**
   * The one Change sent because the first card was not the stated one, and whether a card came back
   * for it (`revised`). Without one, `approval` holds the first card.
   */
  readonly correction?: { readonly fields: readonly string[]; readonly instruction: string; readonly revised: boolean };
}
