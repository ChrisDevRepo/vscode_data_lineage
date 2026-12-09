import { getHost } from '../contexts/HostContext';
import type { LogCategory } from '../engine/shared/bridgeContract';

/** Sends one webview log line to the host's Output channel, tagged with `category`. */
export function webLog(category: LogCategory, level: 'info' | 'warn' | 'error' | 'debug', text: string): void {
  getHost().post({ type: 'log', level, category, text });
}
