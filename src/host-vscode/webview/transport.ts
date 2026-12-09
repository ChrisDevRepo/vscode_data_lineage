import type { HostTransport } from '../../contexts/HostContext';
import type { WebviewToExtensionMsg } from '../../engine/shared/bridgeContract';

/** The handle `acquireVsCodeApi()` returns; `postMessage` takes the bridge's outbound union. */
interface VsCodeAPI {
  postMessage: (message: WebviewToExtensionMsg) => void;
  getState: () => Record<string, unknown> | undefined;
  setState: (state: Record<string, unknown>) => void;
}

declare function acquireVsCodeApi(): VsCodeAPI;

/**
 * Wraps the VS Code webview handle (acquired once here, the only place it is called) and its
 * window `message` events. Outside VS Code (a browser, a test) there is no handle: posts and state
 * calls do nothing and `subscribe` still hears window messages.
 */
export function createVsCodeTransport(api: VsCodeAPI | undefined = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined): HostTransport {
  return {
    post: (message) => api?.postMessage(message),
    subscribe: (handler) => {
      const listener = (event: MessageEvent) => handler(event.data);
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
    getState: () => api?.getState(),
    setState: (state) => api?.setState(state),
  };
}
