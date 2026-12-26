/** A host omits a capability group without stubs; the handlers that need it refuse. */
import { readFile } from 'node:fs/promises';
import { createProject, type ProjectStore } from '../../../src/engine/projectStore';
import { PARSE_RULES, rootPath } from '../helpers/testUtils';
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { createDetailHandlers } from '../../../src/bridge/handlers/detail';
import { createDatabaseConnector } from '../../../src/bridge/connectors/database';
import { createLoadLifecycle } from '../../../src/bridge/connectors/lifecycle';
import { createProjectLoadHandlers } from '../../../src/bridge/connectors/projectLoad';
import { createLoadHandlers } from '../../../src/bridge/handlers/load';
import { createProjectHandlers } from '../../../src/bridge/handlers/projects';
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
    },
    channel,
    notifier: { info() {}, warning() {}, error: (message: string) => { toasts.push(message); } },
    store: { load: () => ({ schemaVersion: 1, lastOpenedId: null, projects: [] }), save: async () => {} },
    parseRules: () => PARSE_RULES,
    ...extra,
  } satisfies HandlerPorts;
  const session = new AiSession();
  const state: HandlerState = {
    current: undefined, cachedDacpac: null, detailPanel: undefined,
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
    const node = { id: '[s].[t]', schema: 's', name: 't', fullName: '[s].[t]', type: 'table' } as const;
    await expect(Promise.resolve().then(() => detail['show-detail']({ type: 'show-detail', node }))).rejects.toThrow('a detail panel');
    expect(state.lastDetailNode).toBeNull();
    await expect(Promise.resolve().then(() => detail['update-detail']({ type: 'update-detail', node }))).rejects.toThrow('a detail panel');
    expect(state.lastDetailNode).toBeNull();
  });

  it.each([
    ['no database access', undefined, false, 'This host does not support database access.'],
    ['disabled, with host setting name', (key: string) => `X.${key}`, true, 'Table profiling is disabled by X.tableStatistics.enabled.'],
    ['disabled, with bare setting name', undefined, true, 'Table profiling is disabled by tableStatistics.enabled.'],
  ] as const)('answers a table-statistics request with an error reply (%s)', async (_case, settingName, disabled, message) => {
    const { ports, state } = setup(settingName ? { settingName } : {});
    if (disabled) ports.host.getConfiguration = () => ({ get: ((key: string, fallback?: unknown) => key === 'tableStatistics.enabled' ? false : fallback) as SettingReader['get'] });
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
    await onMessage!({ type: 'table-stats-request', schema: 's', objectName: 't', mode: 'standard' });
    expect(posted).toEqual([expect.objectContaining({ type: 'table-stats-error', objectRef: { schema: 's', objectName: 't' }, message })]);
  });

  it('runs a database load under its own cancel signal without progress UI', async () => {
    let cancel!: () => void;
    let signal: AbortSignal | undefined;
    const db: NonNullable<HandlerPorts['db']> = {
      loadQueries: async () => [],
      connect: async (_info, mine) => { signal = mine; cancel(); return undefined; },
    };
    const { ports, state } = setup({ db });
    const handlers = createLoadHandlers(state, ports);
    cancel = () => { void handlers['cancel-load']({ type: 'cancel-load', loadId: 'l1' }); };
    await handlers['db-connect']({ type: 'db-connect', loadId: 'l1' });
    expect(signal?.aborted).toBe(true);
  });

  it('saves and deletes a view without a run memory store, and warns of nothing', async () => {
    const warn = vi.fn();
    const { ports, state } = setup({ channel: { ...channel, warn } });
    const handlers = createProjectHandlers(state, ports);
    const profile = { id: 'v1', name: 'View', createdAt: '2026-01-01T00:00:00Z' } as Parameters<typeof handlers['save-view']>[0]['profile'];
    await handlers['save-view']({ type: 'save-view', projectId: 'p1', profile });
    await handlers['delete-view']({ type: 'delete-view', projectId: 'p1', profileId: 'v1' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers a failed connect with the generic error when the database access reports none', async () => {
    const db: NonNullable<HandlerPorts['db']> = { loadQueries: async () => [], connect: async () => { throw new Error('boom'); } };
    const { ports, state, posted } = setup({ db });
    await createLoadHandlers(state, ports)['db-connect']({ type: 'db-connect', loadId: 'l1' });
    expect(posted).toContainEqual(expect.objectContaining({ type: 'load-error', message: 'boom' }));
  });

  it('loads the project list without migration and refuses a demo load without DACPAC access', async () => {
    const { ports, state, posted } = setup();
    const handlers = createLoadHandlers(state, ports);
    await handlers.ready({ type: 'ready' });
    expect(posted).toContainEqual(expect.objectContaining({ type: 'projects-list', projects: [] }));
    await handlers['load-demo']({ type: 'load-demo' });
    expect(posted).toContainEqual(expect.objectContaining({
      type: 'load-error', message: 'Failed to load demo — This host does not support DACPAC files.',
    }));
  });
});

it('clears the detail panel after an immediately preceding selection', async () => {
  const { ports, state } = setup();
  const post = vi.fn(async () => true);
  state.detailPanel = { setTitle() {}, reveal() {}, dispose() {}, post };
  const handlers = createDetailHandlers(state, { ...ports, detail: { open: () => state.detailPanel! } }, { log: vi.fn(), error: vi.fn(), 'show-warning': vi.fn() });
  const selected = handlers['update-detail']({
    type: 'update-detail', node: { id: '[dbo].[T]', schema: 'dbo', name: 'T', fullName: '[dbo].[T]', type: 'table' },
  });
  const cleared = handlers['update-detail']({ type: 'update-detail' });
  await Promise.all([selected, cleared]);
  expect(post).toHaveBeenLastCalledWith({ type: 'detail-clear' }, expect.anything());
});

it('restores a saved DACPAC project under its chosen name', async () => {
  const path = rootPath('assets/demo.dacpac');
  const project = createProject('Saved project', { type: 'dacpac', path, displayName: 'demo', schemas: ['dbo'] });
  const file = { path, read: () => readFile(path) };
  const { ports, state, posted } = setup({
    store: { load: () => ({ schemaVersion: 1, lastOpenedId: project.id, projects: [project] }), save: async () => {} },
    dacpacs: { pick: async () => file, file: () => file, demo: () => file, isNotFound: () => false },
  });
  const handlers = createLoadHandlers(state, ports);
  await handlers['load-project']({ type: 'load-project', id: project.id });
  expect(state.getSession().projectName).toBe(project.name);
  expect(posted).toContainEqual(expect.objectContaining({ type: 'model-loaded', projectId: project.id, sourceName: project.name }));
});

describe('a host with the database connector only', () => {
  const connectionInfo = { server: 's', database: 'd' };
  const db: NonNullable<HandlerPorts['db']> = { loadQueries: async () => [], connect: async () => { throw new Error('reached the database'); } };
  it.each([
    ['refuses a saved DACPAC project', createProject('Saved', { type: 'dacpac', path: 'x.dacpac', displayName: 'x', schemas: [] }), 'This host does not support DACPAC files.'],
    ['opens a saved database project', createProject('Saved', { type: 'database', connectionInfo, sourceName: 's / d', schemas: ['dbo'] }), 'reached the database'],
  ])('%s', async (_name, project, message) => {
    const { ports, state, posted } = setup({
      db, store: { load: () => ({ schemaVersion: 1, lastOpenedId: project.id, projects: [project] }), save: async () => {} },
    });
    const lifecycle = createLoadLifecycle(state, ports);
    const handlers = createProjectLoadHandlers(state, ports, lifecycle, { database: createDatabaseConnector(state, ports, lifecycle) });
    await handlers.ready({ type: 'ready' });
    await handlers['load-project']({ type: 'load-project', id: project.id });
    expect(posted.map(({ type }) => type)).toContain('projects-list');
    expect(posted).toContainEqual(expect.objectContaining({ type: 'load-error', message }));
  });
});

it.each(['rename', 'delete'] as const)('preserves a concurrent %s while reopening a DACPAC', async (edit) => {
  const path = rootPath('assets/demo.dacpac');
  const bytes = await readFile(path);
  const project = createProject('Original', { type: 'dacpac', path, displayName: 'demo', schemas: ['dbo'] });
  let current: ProjectStore = { schemaVersion: 1, lastOpenedId: project.id, projects: [project] };
  let resume!: () => void;
  const file = { path, read: () => new Promise<Uint8Array>(resolve => { resume = () => resolve(bytes); }) };
  const { ports, state, posted } = setup({
    store: { load: () => current, save: async (next) => { current = next; } },
    dacpacs: { pick: async () => file, file: () => file, demo: () => file, isNotFound: () => false },
  });
  const pending = createLoadHandlers(state, ports)['load-project']({ type: 'load-project', id: project.id });
  current = { ...current, projects: edit === 'delete' ? [] : [{ ...project, name: 'Renamed' }] };
  resume();
  await pending;
  expect(current.projects.map(p => p.name)).toEqual(edit === 'delete' ? [] : ['Renamed']);
  const loaded = posted.filter(m => m.type === 'model-loaded');
  expect(loaded.map(m => m.sourceName)).toEqual(edit === 'delete' ? [] : ['Renamed']);
});

describe('the webview error toast', () => {
  const frame = { type: 'error', error: 'boom', source: 'window-error' } as const;

  it('names no place without a host pointer, appends a given one and promises reload only when supplied', async () => {
    const openSettings = vi.fn();
    const { ports, state, toasts } = setup({ panel: { openSettings } });
    const handlers = createSettingsHandlers(state, ports);
    await handlers['open-settings']({ type: 'open-settings' });
    expect(openSettings).toHaveBeenCalledOnce();
    await expect(Promise.resolve().then(() => handlers.reload({ type: 'reload' }))).rejects.toThrow('reloading the panel');
    await handlers.error({ type: 'error', error: 'boom', source: 'error-boundary' });
    expect(toasts).toEqual(['Data Lineage encountered an unexpected error.']);
    const pointed = setup({ diagnosticsPointer: 'see the "X" Output channel for details' });
    await createSettingsHandlers(pointed.state, pointed.ports).error(frame);
    expect(pointed.toasts).toEqual(['Data Lineage encountered an unexpected error — see the "X" Output channel for details.']);
  });
});
