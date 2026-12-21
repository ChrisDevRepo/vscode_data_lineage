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
 * Validates a webview frame against `schema` and runs its handler. A malformed frame is logged and
 * dropped; a throw goes to `onError`.
 *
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
 * Runs the handler of a validated main-panel frame. A `view-render-result` with a `previewId` goes
 * to the `preview` channel first; a receipt it rejects is dropped so a stale mount never reaches
 * the handler.
 */
export function routeUiMessage<M extends UiToHostMsg>(
  handlers: MessageHandlers<M>,
  preview: Pick<PreviewChannel, 'receive'>,
  msg: M,
): Promise<void> | void {
  // Annotated so the key stays M['type'] (msg.type widens to the constraint). The cast below
  // remains because TypeScript cannot correlate a mapped handler with a union member.
  const { type }: { type: M['type'] } = msg;
  if (msg.type === 'view-render-result' && msg.previewId && !preview.receive(msg)) return;
  return (handlers[type] as (m: M) => Promise<void> | void)(msg);
}
