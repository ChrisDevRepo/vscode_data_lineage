import type { HostTransport } from '../ports';
import type { LogCategory } from '../engine/shared/bridgeContract';

/** Sends one webview log line to the host, tagged with `category`. */
export function webLog(
  category: LogCategory,
  level: 'info' | 'warn' | 'error' | 'debug',
  text: string,
  host: HostTransport,
): void {
  host.post({ type: 'log', level, category, text });
}
