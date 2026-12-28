import type { StoredConnectionInfo } from '../engine/shared/bridgeContract';

/** Whether a stored connection was written for the mssql extension; no `provider` predates it. */
export function usesMssqlExtension(stored: StoredConnectionInfo): boolean {
  return (stored.provider ?? 'mssqlExtension') === 'mssqlExtension';
}
