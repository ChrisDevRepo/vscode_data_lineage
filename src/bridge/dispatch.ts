import type { z } from 'zod';
import type { Logger } from '../utils/log';
import { logRejectedFrame } from './host';
import type { UiToHostMsg } from '../engine/shared/bridgeContract';
import type { PreviewChannel } from './previewChannel';

/** Handler per message type, with `msg` narrowed to the matching variant of `M`. */
export type MessageHandlers<M extends { type: string }> = {
  [K in M['type']]: (msg: Extract<M, { type: K }>) => Promise<void> | void;
};

/**
 * The one path of a webview frame: validates `raw` against `schema`, runs its handler, and hands a
 * throw to `onError`, which each panel sets for itself.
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
  try {
    await run(msg);
  } catch (err) {
    onError(err, msg);
  }
}

/**
 * Runs the handler of a validated main-panel frame. A `view-render-result` receipt carrying a
 * `previewId` goes to the mount's `preview` channel first; a receipt it does not accept is dropped,
 * so a stale mount never reaches the handler.
 */
export function routeUiMessage(
  handlers: MessageHandlers<UiToHostMsg>,
  preview: Pick<PreviewChannel, 'receive'>,
  msg: UiToHostMsg,
): Promise<void> | void {
  if (msg.type === 'view-render-result' && msg.previewId && !preview.receive(msg)) return;
  return (handlers[msg.type] as (m: UiToHostMsg) => Promise<void> | void)(msg);
}
