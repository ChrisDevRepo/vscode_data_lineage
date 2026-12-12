import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { InstructionPhase } from '../agent/instructionPlan';
import type { LineageRuntimeResult, SegmentResult } from '../runtime/lineageRuntime';
import type { TurnStop } from '../support/text';
import type { RejectionChatGroup } from '../tools/toolProvider';

type LifecycleFact =
  | { type: 'dispatch'; kind: 'structured' | 'tools' | 'text'; strict: boolean }
  | { type: 'strict-refusal' }
  | { type: 'classification-rejected'; category: 'answer_format' }
  | { type: 'correction'; phase: InstructionPhase; level: number;
      categories: readonly RejectionChatGroup[];
      outcome: 'retry' | 'accepted' | 'recovered' | 'exhausted' | 'failed' }
  | { type: 'hop'; completed: number }
  | { type: 'terminal'; outcome: LineageRuntimeResult['outcome'];
      reason: TurnStop['source'] | 'completed' | 'cancelled' };

/**
 * Content-free facts for one run. The opaque turn ID is shared across authorized segments.
 * Dispatch includes the single lenient resend. Correction levels use the graph's reply budget.
 * Categories describe rejected calls in this reply. A mixed reply may end the step (accepted)
 * or resolve a pending correction (recovered) even though a sibling read was rejected.
 */
export type LineageLifecycleEvent = Readonly<LifecycleFact & { turnId: string }>;

type Observer = (event: LineageLifecycleEvent) => void;
type Turn = { turnId: string; observer?: Observer };
const active = new AsyncLocalStorage<Turn | undefined>();

/** Report a fact without propagating observer failures or awaiting delivery. */
export function reportLifecycle(fact: LifecycleFact): void {
  const turn = active.getStore();
  if (!turn?.observer) return;
  try {
    void Promise.resolve(turn.observer({ turnId: turn.turnId, ...fact })).catch(() => {});
  } catch {
    // A synchronous observer has the same isolation as an asynchronous one.
  }
}

/** Scope notifications to the turn, including provider calls across gate suspension. */
export function observeTurn<T extends SegmentResult>(observer: Observer | undefined, run: () => Promise<T>, turnId?: string): Promise<T> {
  if (!observer) return active.run(undefined, run);
  const turn: Turn = { turnId: turnId ?? randomUUID(), observer };
  return active.run(turn, async () => {
    let result: T | undefined;
    try {
      result = await run();
      return result;
    } finally {
      const outcome = result?.outcome ?? 'error';
      const reason = result?.outcome === 'error' ? result.failure.turnStop.source
        : outcome === 'ok' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'internal';
      // A rejected segment never acquired authority to terminate the turn.
      if (outcome !== 'paused' && (result || !turnId)) reportLifecycle({ type: 'terminal', outcome, reason });
      turn.observer = undefined;
    }
  });
}
