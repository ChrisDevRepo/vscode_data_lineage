import type { InstructionPhase } from '../agent/instructionPlan';
import type { LineageRuntimeResult, LineageRuntimeRunInput, SegmentResult } from '../runtime/lineageRuntime';
import type { TurnStop } from '../support/text';
import type { RejectionChatGroup } from '../tools/toolProvider';
import { errorMessage } from '../../utils/errorMessage';
import type { Logger } from '../../utils/log';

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
 * Content-free facts for one run; the opaque turn ID is shared across authorized segments.
 * Dispatch includes the single lenient resend. Correction levels use the graph's reply budget.
 * A mixed reply may end the step (accepted) or resolve a pending correction (recovered) even when
 * a sibling read was rejected.
 */
export type LineageLifecycleEvent = Readonly<LifecycleFact & { turnId: string }>;

type Observer = (event: LineageLifecycleEvent) => void;

/** A turn-local sink for content-free graph and model facts. */
export type LifecycleReporter = (fact: LifecycleFact) => void;

/** Model and graph dependencies scoped to one observation. */
export type ObservedTurn = LineageRuntimeRunInput & { readonly reportLifecycle?: LifecycleReporter };

/** Keep concurrent turns independent, even when they share a provider port. */
export async function observeTurn<T extends SegmentResult>(
  observer: Observer | undefined,
  input: LineageRuntimeRunInput,
  run: (turn: ObservedTurn) => Promise<T>,
  segmentId?: string,
  log?: Pick<Logger, 'debug'>,
): Promise<T> {
  if (!observer) return run(input);
  const turnId = segmentId ?? crypto.randomUUID();
  const report: LifecycleReporter = fact => {
    if (!observer) return;
    // An observer that throws or rejects cannot change the run; log it and drop it.
    const dropped = (error: unknown) => log?.debug(`[Lifecycle] observer failed — type=${fact.type} error=${errorMessage(error)}`);
    try {
      void Promise.resolve(observer({ ...fact, turnId })).catch(dropped);
    } catch (error) {
      dropped(error);
    }
  };
  const { model } = input;
  let result: T | undefined;
  try {
    result = await run({
      ...input,
      reportLifecycle: report,
      model: {
        id: model.id, identity: model.identity, budget: model.budget,
        ...(model.stablePrefixCache ? { stablePrefixCache: true as const } : {}),
        get modelCalls() { return model.modelCalls; },
        generateToolTurn: request => model.generateToolTurn(request, report),
        generateStructured: request => model.generateStructured(request, report),
        completeText: request => model.completeText(request, report),
      },
    });
    return result;
  } finally {
    const outcome = result?.outcome ?? 'error';
    const reason = result?.outcome === 'error' ? result.failure.turnStop.source
      : outcome === 'ok' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'internal';
    // A rejected segment never acquired authority to terminate the turn.
    if (outcome !== 'paused' && (result || !segmentId)) report({ type: 'terminal', outcome, reason });
    observer = undefined;
  }
}
