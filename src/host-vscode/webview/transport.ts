import type { HostTransport } from '../../ports';
import type { UiOrDetailToHostMsg } from '../../engine/shared/bridgeContract';

/** The handle `acquireVsCodeApi()` returns; `postMessage` takes the bridge's outbound union. */
interface VsCodeAPI {
  postMessage: (message: UiOrDetailToHostMsg) => void;
  getState: () => Record<string, unknown> | undefined;
  setState: (state: Record<string, unknown>) => void;
}

declare function acquireVsCodeApi(): VsCodeAPI;

/**
 * Wraps the VS Code webview handle (acquired only here) and window `message` events. Outside VS
 * Code (browser, tests) there is no handle: posts and state calls are no-ops, and `subscribe` still
 * hears window messages.
 */
export function createVsCodeTransport(api: VsCodeAPI | undefined = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined): HostTransport {
  return {
    actions: { detail: true, openExternal: true, openSettings: true, reload: true },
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
