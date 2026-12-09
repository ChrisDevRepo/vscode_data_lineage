/**
 * Globals the webview bundle reads. A global script (no top-level import), so `Window` and
 * `__APP_VERSION__` stay in global scope.
 */
interface Window {
  LOGO_URI?: string;
  /** Set by the host in the page: whether the chat runs (`dataLineageViz.ai.enabled`). */
  AI_CHAT_ENABLED?: boolean;
}

declare const __APP_VERSION__: string;
