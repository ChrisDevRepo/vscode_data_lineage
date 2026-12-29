/** Bounded waits for host dialogs, which offer no cancel and may never answer. */
import { MicrosoftSignInError } from './dbSession';

/** Longest wait for a Microsoft sign-in with MFA; VS Code's own browser sign-in waits as long. */
const SIGN_IN_TIMEOUT_MINUTES = 5;

/** Settles like `work`, or with `undefined` as soon as `signal` aborts. */
export async function untilAborted<T>(work: PromiseLike<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  let onAbort = () => {};
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Waits for a Microsoft sign-in of the host.
 *
 * @param signIn - Starts the sign-in; its signal aborts when nobody waits for the answer any more.
 * @returns The answer, or `undefined` when `signal` aborted first.
 * @throws {@link MicrosoftSignInError} when no answer comes in time.
 */
export async function untilSignedIn<T>(signIn: (ended: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const waiting = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new MicrosoftSignInError(`no answer within ${SIGN_IN_TIMEOUT_MINUTES} minutes`)),
      SIGN_IN_TIMEOUT_MINUTES * 60_000,
    );
  });
  try {
    return await untilAborted(Promise.race([signIn(waiting.signal), late]), signal);
  } finally {
    waiting.abort();
    clearTimeout(timer);
  }
}
