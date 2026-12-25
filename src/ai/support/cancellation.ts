/**
 * Cancellation classification for the tool attempt runner (`agent/toolAttempt.ts`), independent of
 * the model SDK. `model/modelPort.ts` and `model/providerModelPort.ts` cover different cases, so
 * reconcile all three before consolidating.
 */

/**
 * Classifies a thrown value as an abort structurally, never by message text: a provider error that
 * merely mentions "abort" must still surface as a real error.
 */
function isProviderAbortError(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') return true;
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.name === 'AbortError' || code === 'ABORT_ERR' || code === 20;
}

/** Whether a dispatch attempt counts as cancelled: the signal fired, or the error is an abort. */
export function isCancellationOutcome(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  return isProviderAbortError(error);
}
