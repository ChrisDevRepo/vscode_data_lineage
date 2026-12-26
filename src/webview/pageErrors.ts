import type { HostTransport } from '../ports';
import { webLog } from '../utils/webLog';

/** A standalone view's page reporters. A detail view can contain private object text. */
export function listenForPageErrors(host: HostTransport, detail = false): () => void {
  const onError = (event: ErrorEvent) => {
    if (!(event.error instanceof Error)) {
      webLog(detail ? 'Detail' : 'Bridge', 'debug', detail ? 'Window notice' : `Window notice: ${event.message}`, host);
      return;
    }
    host.post({ type: 'error', source: 'window-error',
      error: detail ? '[Detail] Uncaught error' : event.message,
      stack: detail ? undefined : event.error.stack, timestamp: Date.now() });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    const reason: unknown = event.reason;
    host.post({ type: 'error', source: 'unhandled-rejection',
      error: detail ? '[Detail] Unhandled rejection' : reason instanceof Error ? reason.message : String(reason),
      stack: !detail && reason instanceof Error ? reason.stack : undefined, timestamp: Date.now() });
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
