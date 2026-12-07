/** Shared turn-outcome contract used by every live runner and adapter. */

/** Terminal status of one chat turn, carried on the `TurnEventSink`'s single closing event. */
export type TurnOutcome = 'ok' | 'error' | 'cancelled';

