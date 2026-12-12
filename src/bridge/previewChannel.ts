import type { ExtensionToWebviewMsg, MainPanelToExtensionMsg } from '../engine/shared/bridgeContract';
import type { Logger } from '../utils/log';

type Preview = Extract<ExtensionToWebviewMsg, { type: 'ai-view-preview' }>;
type Clear = Extract<ExtensionToWebviewMsg, { type: 'ai-view-clear' }>;
type Receipt = Extract<MainPanelToExtensionMsg, { type: 'view-render-result' }>;
type Post = (message: Preview | Clear, logger: Logger) => PromiseLike<boolean>;

/** One mounted view owns one channel. A transport acceptance alone cannot prove rendering. */
export class PreviewChannel {
  private disposed = false;
  private visibleId?: string;
  private pending?: { id: string; cancel(): void; receive(receipt: Receipt): boolean };

  constructor(
    private readonly post: Post,
    private readonly revealView: () => void,
    private readonly timeoutMs = 10_000,
  ) {}

  /** Reveal only the original mount, even if a turn outlives that mount. */
  reveal(): void {
    if (!this.disposed) this.revealView();
  }

  /** Route a validated receipt to this mount's current request only. */
  receive(receipt: Receipt): boolean {
    const pending = this.pending;
    return !!pending && receipt.previewId === pending.id && pending.receive(receipt);
  }

  /** Require both successful transport and an exact render, in either arrival order. */
  async send(message: Preview, logger: Logger, signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || signal?.aborted) return false;
    this.pending?.cancel();
    const id = crypto.randomUUID();
    const count = message.nodeIds.length;
    return new Promise<boolean>((resolve, reject) => {
      let posted = false;
      let rendered = false;
      const finish = (result: boolean | { error: unknown }, clear = false) => {
        if (this.pending?.id !== id) return;
        this.pending = undefined;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (result === true) this.visibleId = id;
        if (clear && !this.disposed) void this.remove(id, logger);
        if (typeof result === 'boolean') resolve(result);
        else reject(result.error);
      };
      const cancel = () => finish(false, true);
      const timer = setTimeout(cancel, this.timeoutMs);
      this.pending = {
        id, cancel,
        receive: receipt => {
          if (rendered) return false;
          rendered = receipt.status === 'rendered' && receipt.of === count
            && receipt.rendered === count && receipt.unresolved.length === 0;
          if (!rendered) cancel();
          else if (posted) finish(true);
          return rendered;
        },
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const failed = (error: unknown) => finish({ error }, true);
      try {
        this.post({ ...message, previewId: id }, logger).then(ok => {
          posted = ok;
          if (!ok) finish(false, rendered);
          else if (rendered) finish(true);
        }, failed);
      } catch (error) {
        failed(error);
      }
    });
  }

  /** Clear just the pending or confirmed preview, never a later request. */
  clear(logger: Logger): void {
    this.pending?.cancel();
    if (this.visibleId) void this.remove(this.visibleId, logger);
    this.visibleId = undefined;
  }

  /** Release waiters without sending to a closed view. */
  dispose(): void {
    this.disposed = true;
    this.pending?.cancel();
    this.visibleId = undefined;
  }

  private async remove(previewId: string, logger: Logger): Promise<void> {
    try {
      if (await this.post({ type: 'ai-view-clear', previewId }, logger)) return;
    } catch {
      // The transport can close between dispatch and cancellation.
    }
    logger.warn('Could not clear the AI preview.');
  }
}
