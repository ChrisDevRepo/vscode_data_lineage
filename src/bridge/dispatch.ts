import type { z } from 'zod';
import type { Logger } from '../utils/log';
import { logRejectedFrame } from './host';

/** Handler per message type, with `msg` narrowed to the matching variant of `M`. */
export type MessageHandlers<M extends { type: string }> = {
  [K in M['type']]: (msg: Extract<M, { type: K }>) => Promise<void> | void;
};

/** Frames that are too frequent for a debug line each, or already a log line themselves. */
const QUIET_TYPES: ReadonlySet<string> = new Set(['filter-changed', 'render-state', 'log']);

/**
 * The one path of a webview frame: validates `raw` against `schema`, logs its type at debug (never
 * the payload), runs its handler, and hands a throw to `onError`, which each panel sets for itself.
 * A malformed frame is logged and dropped.
 *
 * @param surface - Which panel sent the frame.
 * @param run - Runs the handler of the validated message.
 * @param onError - Reports a handler that threw: the main panel toasts, the detail panel only logs.
 */
export async function dispatch<M extends { type: string }>(
  schema: z.ZodType<M>,
  surface: 'webview' | 'detail-panel',
  raw: unknown,
  logger: Logger,
  run: (msg: M) => Promise<void> | void,
  onError: (err: unknown, msg: M) => void,
): Promise<void> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    logRejectedFrame(logger, surface, raw, parsed.error);
    return;
  }
  const msg = parsed.data;
  if (!QUIET_TYPES.has(msg.type)) logger.debug(`${surface} message ${msg.type}`);
  try {
    await run(msg);
  } catch (err) {
    onError(err, msg);
  }
}
