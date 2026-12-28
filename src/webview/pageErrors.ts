import type { HostTransport } from '../ports';
import { webLog } from '../utils/webLog';

/** A standalone view's page reporters. A detail view can contain private object text. */
export function listenForPageErrors(host: HostTransport, detail = false, page: Document['defaultView'] = window): () => void {
  if (!page) return () => {};
  const isPageError = (reason: unknown): reason is Error =>
    reason instanceof page.Error || reason instanceof Error;
  const onError = (event: ErrorEvent) => {
    if (!isPageError(event.error)) {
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
      error: detail ? '[Detail] Unhandled rejection' : isPageError(reason) ? reason.message : String(reason),
      stack: !detail && isPageError(reason) ? reason.stack : undefined, timestamp: Date.now() });
  };
  page.addEventListener('error', onError);
  page.addEventListener('unhandledrejection', onRejection);
  return () => {
    page.removeEventListener('error', onError);
    page.removeEventListener('unhandledrejection', onRejection);
  };
}
