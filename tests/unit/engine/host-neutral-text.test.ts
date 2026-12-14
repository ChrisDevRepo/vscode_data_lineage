/** Shared user-visible text names no host; a host supplies its own wording. */
import { describe, expect, it } from 'vitest';
import { executeDmvQueries, type DmvQuery } from '../../../src/engine/connectionManager';
import type { DbSession } from '../../../src/engine/db/dbSession';
import { renderLimitNotice } from '../../../src/engine/graphDisplayMode';
import { openBuiltInSession, type BuiltInEnv } from '../../../src/engine/db/builtInProvider';
import type { BuiltInConnection } from '../../../src/engine/db/connectionSettings';
import type { LogChannel } from '../../../src/utils/log';

const channel: LogChannel = {
  trace: () => undefined, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined,
} as unknown as LogChannel;

const stuckSession = (timeoutAdvice?: string): DbSession => ({
  provider: 'builtIn',
  connectionInfo: { server: 's', database: 'd', authenticationType: 'sqlLogin' } as DbSession['connectionInfo'],
  timeoutAdvice,
  executeSimpleQuery: () => new Promise(() => undefined),
  getServerInfo: () => Promise.reject(new Error('unused')),
  dispose: () => Promise.resolve(),
});

const query: DmvQuery = { name: 'nodes', sql: 'SELECT 1' };

describe('render-limit notice', () => {
  it('names the host settings only when the host says what they are called', () => {
    expect(renderLimitNotice()).toBe('Reduce filter scope or adjust settings.');
    expect(renderLimitNotice('VS Code settings')).toBe('Reduce filter scope or adjust VS Code settings.');
  });
});

describe('DMV timeout message', () => {
  it('ends after the elapsed time when the session gives no advice', async () => {
    await expect(executeDmvQueries(stuckSession(), [query], channel, undefined, 5))
      .rejects.toThrow(/^DMV query "nodes" timed out after 0\.005s\.$/);
  });

  it('appends the advice the session carries', async () => {
    await expect(executeDmvQueries(stuckSession('Increase dataLineageViz.dmvQueryTimeout if needed.'), [query], channel, undefined, 5))
      .rejects.toThrow('DMV query "nodes" timed out after 0.005s. Increase dataLineageViz.dmvQueryTimeout if needed.');
  });
});

describe('Entra encryption refusal', () => {
  const connection = { server: 's', database: 'd', authenticationType: 'entraId', encrypt: false } as unknown as BuiltInConnection;
  const open = (settingName?: (key: string) => string) =>
    openBuiltInSession(connection, { outputChannel: channel, ...(settingName && { settingName }) } as unknown as BuiltInEnv);

  it('names the connections setting through the host', async () => {
    await expect(open((key) => `X.${key}`)).rejects.toThrow('Remove "encrypt": false from this connection in X.database.connections.');
  });

  it('names the bare key when the host supplies no name', async () => {
    await expect(open()).rejects.toThrow('Remove "encrypt": false from this connection in database.connections.');
  });
});
