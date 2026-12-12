import type { HostTransport } from '../ports';

/** Sends a warning body to the host, which owns the presentation and any prefix. */
export function notifyUser(text: string, host: HostTransport): void {
  host.post({ type: 'show-warning', text });
}
