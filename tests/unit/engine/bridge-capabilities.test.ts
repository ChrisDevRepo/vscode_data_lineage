/** A host omits a capability group without stubs; the handlers that need it refuse. */
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { createDetailHandlers } from '../../../src/bridge/handlers/detail';
import { createLoadHandlers } from '../../../src/bridge/handlers/load';
import { createSettingsHandlers } from '../../../src/bridge/handlers/settings';
import type { HandlerPorts, HandlerState } from '../../../src/bridge/host';
import type { HostToUiMsg } from '../../../src/engine/shared/bridgeContract';
import type { SettingReader } from '../../../src/configCore';
import type { LogChannel } from '../../../src/utils/log';

const channel: LogChannel = { info() {}, debug() {}, warn() {}, error() {} };

function setup(extra: Partial<HandlerPorts> = {}) {
  const posted: HostToUiMsg[] = [];
  const toasts: string[] = [];
  const ports = {
    host: {
      postMessage: (msg: HostToUiMsg) => { posted.push(msg); return Promise.resolve(true); },
      getConfiguration: () => ({ get: ((_key: string, fallback?: unknown) => fallback) as SettingReader['get'] }),
      getGlobalState: () => ({ get: () => undefined, update: () => Promise.resolve() }),
    },
    channel,
    notifier: { info() {}, warning() {}, error: (message: string) => { toasts.push(message); } },
    store: { load: () => ({ schemaVersion: 1, lastOpenedId: null, projects: [] }), save: async () => {} },
    loadDemo: false,
    ...extra,
  } satisfies HandlerPorts;
  const session = new AiSession();
  const state: HandlerState = {
    current: undefined, cachedDacpac: null, lastConnectionInfo: undefined, detailPanel: undefined,
    lastDetailNode: null, getSession: () => session,
  };
  return { ports, state, posted, toasts };
}

describe('a host that omits capability groups', () => {
  it.each([
    ['reload', 'reloading the panel', { type: 'reload' }],
    ['open-settings', 'opening settings', { type: 'open-settings' }],
    ['open-external', 'opening a link', { type: 'open-external', url: 'https://example.com' }],
    ['export-file', 'saving files', { type: 'export-file', defaultName: 'a.txt', data: 'x' }],
    ['ai-report', 'opening a report', { type: 'ai-report', markdown: '# r' }],
  ] as const)('refuses %s', async (type, name, msg) => {
    const { ports, state } = setup();
    const handlers = createSettingsHandlers(state, ports) as Record<string, (m: unknown) => Promise<void>>;
    await expect(Promise.resolve().then(() => handlers[type](msg))).rejects.toThrow(`This host does not support ${name}.`);
  });

  it('refuses a detail panel', async () => {
    const { ports, state } = setup();
    const detail = createDetailHandlers(state, ports, { log: vi.fn(), error: vi.fn(), 'show-warning': vi.fn() });
    await expect(Promise.resolve().then(() => detail['show-detail']({ type: 'show-detail' }))).rejects.toThrow('a detail panel');
  });

  it('answers a table-statistics request with an error reply when the host has no database', async () => {
    const { ports, state } = setup();
    const posted: unknown[] = [];
    const panel = { setTitle() {}, reveal() {}, dispose() {}, post: (msg: unknown) => { posted.push(msg); return Promise.resolve(true); } };
    let onMessage: ((raw: unknown) => Promise<void>) | undefined;
    const withPanel = { ...ports, detail: { open: (_title: string, handler: (raw: unknown) => Promise<void>) => { onMessage = handler; return panel; } } };
    state.getSession().isDbSession = true;
    state.getSession().model = {
      nodes: [{ id: '[s].[t]', schema: 's', name: 't', fullName: '[s].[t]', type: 'table', columns: [{ name: 'a', type: 'int', nullable: 'NULL', extra: '' }] }],
      edges: [], schemas: [], neighborIndex: {}, catalog: {},
    };
    await createDetailHandlers(state, withPanel, { log: vi.fn(), error: vi.fn(), 'show-warning': vi.fn() })['show-detail']({ type: 'show-detail' });
    await onMessage!({ type: 'table-stats-request', schema: 's', objectName: 't', mode: 'standard', columns: [] });
    expect(posted).toEqual([expect.objectContaining({
      type: 'table-stats-error', objectRef: { schema: 's', objectName: 't' }, message: 'This host does not support database access.',
    })]);
  });

  it.each([
    ['names the setting through the host', (key: string) => `X.${key}`, 'X.tableStatistics.enabled'],
    ['names the bare key when the host supplies no name', undefined, 'tableStatistics.enabled'],
  ])('a disabled table-statistics setting %s', async (_case, settingName, named) => {
    const { ports, state } = setup(settingName ? { settingName } : {});
    const disabled = { ...ports, host: { ...ports.host, getConfiguration: () => ({ get: ((key: string, fallback?: unknown) => key === 'tableStatistics.enabled' ? false : fallback) as SettingReader['get'] }) } };
    const posted: unknown[] = [];
    const panel = { setTitle() {}, reveal() {}, dispose() {}, post: (msg: unknown) => { posted.push(msg); return Promise.resolve(true); } };
    let onMessage: ((raw: unknown) => Promise<void>) | undefined;
    const withPanel = { ...disabled, detail: { open: (_title: string, handler: (raw: unknown) => Promise<void>) => { onMessage = handler; return panel; } } };
    state.getSession().isDbSession = true;
    state.getSession().model = {
      nodes: [{ id: '[s].[t]', schema: 's', name: 't', fullName: '[s].[t]', type: 'table', columns: [{ name: 'a', type: 'int', nullable: 'NULL', extra: '' }] }],
      edges: [], schemas: [], neighborIndex: {}, catalog: {},
    };
    await createDetailHandlers(state, withPanel, { log: vi.fn(), error: vi.fn(), 'show-warning': vi.fn() })['show-detail']({ type: 'show-detail' });
    await onMessage!({ type: 'table-stats-request', schema: 's', objectName: 't', mode: 'standard', columns: [] });
    expect(posted).toEqual([expect.objectContaining({ type: 'table-stats-error', message: `Table profiling is disabled by ${named}.` })]);
  });

  it('loads the project list without migration and refuses a demo load without DACPAC access', async () => {
    const { ports, state, posted } = setup();
    const handlers = createLoadHandlers(state, ports);
    await handlers.ready({ type: 'ready' });
    expect(posted).toContainEqual(expect.objectContaining({ type: 'projects-list', projects: [] }));
    await handlers['load-demo']({ type: 'load-demo' });
    expect(posted).toContainEqual(expect.objectContaining({
      type: 'db-error', message: 'Failed to load demo — This host does not support DACPAC files.',
    }));
  });
});

describe('the webview error toast', () => {
  const frame = { type: 'error', error: 'boom', source: 'window-error' } as const;

  it('names no place unless the host gives a pointer', async () => {
    const { ports, state, toasts } = setup();
    await createSettingsHandlers(state, ports).error(frame);
    expect(toasts).toEqual(['Data Lineage encountered an unexpected error.']);
  });

  it('appends the pointer the host gives', async () => {
    const { ports, state, toasts } = setup({ diagnosticsPointer: 'see the "X" Output channel for details' });
    await createSettingsHandlers(state, ports).error(frame);
    expect(toasts).toEqual(['Data Lineage encountered an unexpected error — see the "X" Output channel for details.']);
  });
});
