/** A host omits a capability group without stubs; the handlers that need it refuse. */
import { readFile } from 'node:fs/promises';
import { createProject, type ProjectStore } from '../../../src/engine/projectStore';
import { dmvColumnNames, makeDmvResult, PARSE_RULES, rootPath } from '../helpers/testUtils';
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { unbindModel } from '../../../src/bridge/bindModel';
import { createDetailHandlers } from '../../../src/bridge/handlers/detail';
import { createDatabaseConnector } from '../../../src/bridge/connectors/database';
import { createLoadLifecycle } from '../../../src/bridge/connectors/lifecycle';
import { createProjectLoadHandlers } from '../../../src/bridge/connectors/projectLoad';
import { createLoadHandlers } from '../../../src/bridge/handlers/load';
import { createProjectHandlers } from '../../../src/bridge/handlers/projects';
import { createSettingsHandlers, formatDebugDump } from '../../../src/bridge/handlers/settings';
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

function demoDatabase() {
  const connectionInfo = { server: 's', database: 'd' };
  const catalog = new Map([
    ['SELECT * FROM sys.objects', makeDmvResult(dmvColumnNames.nodes, [['dbo', 'Orders', 'U', null]])],
    ['SELECT * FROM sys.columns', makeDmvResult(dmvColumnNames.columns, [])],
    ['SELECT * FROM sys.sql_expression_dependencies', makeDmvResult(dmvColumnNames.dependencies, [])],
  ]);
  const names = ['nodes', 'columns', 'dependencies'];
  const executeSimpleQuery = vi.fn(async (sql: string) => {
    const result = catalog.get(sql);
    if (!result) throw new Error(`Unexpected query: ${sql}`);
    return result;
  });
  return {
    loadQueries: async () => [...catalog.keys()].map((sql, index) => ({ name: names[index], sql })),
    connect: async () => ({
      connectionInfo, executeSimpleQuery,
      getServerInfo: async () => { throw new Error('Unexpected platform probe'); },
      dispose: async () => {},
    }),
    executeSimpleQuery,
  };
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
    const project = createProject('P1', { type: 'dacpac', path: 'x.dacpac', displayName: 'x', schemas: ['dbo'] });
    let current: ProjectStore = { schemaVersion: 1, lastOpenedId: project.id, projects: [project] };
    const { ports, state } = setup({
      channel: { ...channel, warn },
      store: { load: () => current, save: async (next) => { current = next; } },
    });
    const handlers = createProjectHandlers(state, ports);
    const profile = {
      id: 'v1', name: 'View', createdAt: '2026-01-01T00:00:00Z',
      filter: {
        schemas: ['dbo'], types: ['table'], searchTerm: '', hideIsolated: false,
        focusSchemas: [], showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: [],
      },
    } satisfies Parameters<typeof handlers['save-view']>[0]['profile'];
    await handlers['save-view']({ type: 'save-view', projectId: project.id, profile });
    await handlers['delete-view']({ type: 'delete-view', projectId: project.id, profileId: 'v1' });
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

  it('does not claim reload for a detail-panel error boundary', async () => {
    const { ports, state, toasts } = setup({
      panel: { openSettings: vi.fn(), reload: vi.fn(), canReload: () => true },
    });
    const settings = createSettingsHandlers(state, ports);
    const panel = { setTitle() {}, reveal() {}, dispose() {}, post: vi.fn(async () => true) };
    let onMessage!: (raw: unknown) => Promise<void>;
    const withPanel = { ...ports, detail: { open: (_t: string, h: (raw: unknown) => Promise<void>) => { onMessage = h; return panel; } } };
    createDetailHandlers(state, withPanel, settings)['show-detail']({ type: 'show-detail' });
    await onMessage({ type: 'error', error: 'boom', source: 'error-boundary', componentStack: 'at C\nPassword=Secret99' });
    expect(toasts).toEqual(['Data Lineage encountered an unexpected error.']);
    const dump = formatDebugDump({ version: '1', buildStamp: 'b', hostName: 'H', hostVersion: '1', platform: 'p', settings: () => ({}) }, state.getSession);
    expect(dump).not.toContain('Secret99');
  });
});

describe('bridge regression guards', () => {
  it('omits a previous model render from the debug dump after unbinding', () => {
    const { state, ports } = setup();
    const handlers = createSettingsHandlers(state, ports);
    handlers['render-state']({ type: 'render-state', renderState: { previousModelMarker: 'retired-graph-snapshot' } });
    const dump = () => formatDebugDump({ version: '1', buildStamp: 'b', hostName: 'H', hostVersion: '1', platform: 'p', settings: () => ({}) }, state.getSession);
    expect(dump()).toContain('retired-graph-snapshot');
    unbindModel(state.getSession());
    expect(dump()).not.toContain('retired-graph-snapshot');
  });

  it('clears cachedDacpac once a model is installed and refuses cross-project store mutations', async () => {
    const dbProject = createProject('Live DB', { type: 'database', connectionInfo: { server: 's', database: 'd' }, sourceName: 's / d', schemas: ['dbo'] });
    let current: ProjectStore = { schemaVersion: 1, lastOpenedId: dbProject.id, projects: [dbProject] };
    const clearSpy = vi.fn(async () => {});
    const { ports, state } = setup({
      host: {
        postMessage: async () => true,
        getConfiguration: () => ({ get: ((_k: string, f?: unknown) => f) as SettingReader['get'] }),
        getGlobalState: () => ({ get: () => undefined, update: clearSpy, keys: () => [] }),
      },
      store: { load: () => current, save: async (next) => { current = next; } },
    });
    state.cachedDacpac = { preview: { schemas: [], totalObjects: 0 }, elements: [], dspName: '', identifierCaseSensitive: false };
    createLoadLifecycle(state, ports).installModel({ nodes: [], edges: [], schemas: [], neighborIndex: {}, catalog: {} }, { sourceLabel: 'dacpac' });
    expect(state.cachedDacpac).toBeNull();

    const projects = createProjectHandlers(state, ports);
    await projects['save-project']({
      type: 'save-project',
      project: { id: dbProject.id, name: 'Clobber', createdAt: dbProject.createdAt, updatedAt: dbProject.updatedAt, connection: { type: 'dacpac', path: 'x.dacpac', displayName: 'x', schemas: [] } },
    });
    expect(current.projects[0].connection.type).toBe('database');
    await projects['delete-view']({ type: 'delete-view', projectId: 'missing', profileId: 'other-id' });
    expect(clearSpy).not.toHaveBeenCalled();
    const saveSpy = vi.fn(async () => {});
    const storeSaveSpy = vi.fn(async (next: ProjectStore) => { current = next; });
    const p2 = setup({
      host: {
        postMessage: async () => true,
        getConfiguration: () => ({ get: ((_k: string, f?: unknown) => f) as SettingReader['get'] }),
        getGlobalState: () => ({ get: () => undefined, update: saveSpy, keys: () => [] }),
      },
      store: { load: () => current, save: storeSaveSpy },
    });
    await createProjectHandlers(p2.state, p2.ports)['save-view']({
      type: 'save-view', projectId: 'missing',
      profile: {
        id: 'v1', name: 'View', createdAt: '2026-01-01T00:00:00Z',
        filter: { schemas: ['dbo'], types: ['table'], searchTerm: '', hideIsolated: false, focusSchemas: [], showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: [] },
      },
    });
    expect(saveSpy).not.toHaveBeenCalled();
    expect(storeSaveSpy).not.toHaveBeenCalled();
  });

  it('does not persist a db-visualize project when phase 2 fails', async () => {
    const save = vi.fn(async () => {});
    const { ports, state, posted } = setup({
      db: {
        loadQueries: async () => [],
        connect: async () => { throw new Error('phase 2 failed'); },
      },
      store: { load: () => ({ schemaVersion: 1, lastOpenedId: null, projects: [] }), save },
    });
    state.previewConnectionInfo = { server: 's', database: 'd' };
    await createLoadHandlers(state, ports)['db-visualize']({ type: 'db-visualize', schemas: ['dbo'], projectName: 'Unsaved' });
    expect(save).not.toHaveBeenCalled();
    expect(posted.some((m) => m.type === 'projects-list')).toBe(false);
    expect(posted.some((m) => m.type === 'load-error')).toBe(true);
  });

  it.each(['succeeds', 'fails'] as const)('waits to publish the graph until its project write %s', async (outcome) => {
    let current: ProjectStore = { schemaVersion: 1, lastOpenedId: null, projects: [] };
    let startSave!: () => void;
    let finishSave!: () => void;
    const saving = new Promise<void>(resolve => { startSave = resolve; });
    const readyToFinish = new Promise<void>(resolve => { finishSave = resolve; });
    const warning = vi.fn();
    const { ports, state, posted } = setup({
      db: demoDatabase(),
      notifier: { info() {}, warning, error() {} },
      store: { load: () => current, save: async (next) => {
        startSave();
        await readyToFinish;
        if (outcome === 'fails') throw new Error('disk full');
        current = next;
      } },
    });
    state.previewConnectionInfo = { server: 's', database: 'd' };
    const pending = createLoadHandlers(state, ports)['db-visualize']({ type: 'db-visualize', schemas: ['dbo'], projectName: 'Orders' });
    await saving;
    const beforeSave = posted.find((message) => message.type === 'model-loaded');
    finishSave();
    await pending;

    const loaded = posted.find((message) => message.type === 'model-loaded');
    expect(loaded?.model.nodes.map(({ name }) => name)).toEqual(['Orders']);
    expect(state.getSession().currentProjectId).toBe(current.projects[0]?.id ?? null);
    expect(loaded?.projectId).toBe(current.projects[0]?.id);
    expect(beforeSave).toBeUndefined();
    expect(posted.some(({ type }) => type === 'load-error')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(outcome === 'fails' ? 1 : 0);
  });

  it('does not publish or write a cancelled database load queued behind another store update', async () => {
    let current: ProjectStore = { schemaVersion: 1, lastOpenedId: null, projects: [] };
    let startSave!: () => void;
    let finishSave!: () => void;
    const saving = new Promise<void>(resolve => { startSave = resolve; });
    const readyToFinish = new Promise<void>(resolve => { finishSave = resolve; });
    const db = demoDatabase();
    const save = vi.fn(async (next: ProjectStore) => {
      startSave();
      await readyToFinish;
      current = next;
    });
    const { ports, state, posted } = setup({ db, store: { load: () => current, save } });
    const busy = createProjectHandlers(state, ports)['save-wizard-view']({ type: 'save-wizard-view', view: 'projects' });
    await saving;

    state.previewConnectionInfo = { server: 's', database: 'd' };
    const handlers = createLoadHandlers(state, ports);
    const pending = handlers['db-visualize']({ type: 'db-visualize', loadId: 'stale', schemas: ['dbo'], projectName: 'Orders' });
    await new Promise<void>(resolve => setImmediate(resolve));
    handlers['cancel-load']({ type: 'cancel-load', loadId: 'stale' });
    finishSave();
    await Promise.all([busy, pending]);

    expect(db.executeSimpleQuery).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenCalledOnce();
    expect(current).toMatchObject({ projects: [], lastWizardView: 'projects' });
    expect(state.getSession().model).toBeNull();
    expect(posted.some(({ type }) => type === 'model-loaded')).toBe(false);
  });

  it('does not emit load-error when post-load DACPAC store update throws', async () => {
    const path = rootPath('assets/demo.dacpac');
    const project = createProject('Saved', { type: 'dacpac', path, displayName: 'demo', schemas: ['dbo'] });
    const file = { path, read: () => readFile(path) };
    const { ports, state, posted } = setup({
      store: { load: () => ({ schemaVersion: 1, lastOpenedId: project.id, projects: [project] }), save: async () => { throw new Error('disk full'); } },
      dacpacs: { pick: async () => file, file: () => file, demo: () => file, isNotFound: () => false },
    });
    await createLoadHandlers(state, ports)['load-project']({ type: 'load-project', id: project.id });
    expect(posted.some((m) => m.type === 'model-loaded')).toBe(true);
    expect(posted.some((m) => m.type === 'load-error')).toBe(false);
  });

  it('aborts an earlier table-stats-request when superseded by a second request', async () => {
    const signals: AbortSignal[] = [];
    const { ports, state } = setup({
      db: {
        loadQueries: async () => [],
        connect: async (_info, signal) => {
          if (signal) signals.push(signal);
          return new Promise(() => {});
        },
      },
    });
    const panel = { setTitle() {}, reveal() {}, dispose() {}, post: async () => true };
    let onMessage!: (raw: unknown) => Promise<void>;
    const withPanel = { ...ports, detail: { open: (_t: string, h: (raw: unknown) => Promise<void>) => { onMessage = h; return panel; } } };
    const sess = state.getSession();
    sess.isDbSession = true;
    sess.modelConnectionInfo = { server: 's', database: 'd' };
    sess.model = { nodes: [{ id: '[dbo].[T]', schema: 'dbo', name: 'T', fullName: '[dbo].[T]', type: 'table', columns: [{ name: 'a', type: 'int', nullable: 'NULL', extra: '' }] }], edges: [], schemas: [], neighborIndex: {}, catalog: {} };
    await createDetailHandlers(state, withPanel, { log: vi.fn(), error: vi.fn(), 'show-warning': vi.fn() })['show-detail']({ type: 'show-detail' });
    void onMessage({ type: 'table-stats-request', schema: 'dbo', objectName: 'T', mode: 'standard' });
    await Promise.resolve();
    void onMessage({ type: 'table-stats-request', schema: 'dbo', objectName: 'T', mode: 'standard' });
    await Promise.resolve();
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });

  it('does not update saved project metadata when a reopened DACPAC exceeds maxNodes', async () => {
    const path = rootPath('assets/demo.dacpac');
    const project = createProject('Too big', { type: 'dacpac', path, displayName: 'demo', schemas: ['dbo'] });
    const save = vi.fn(async () => {});
    const file = { path, read: () => readFile(path) };
    const { ports, state, posted } = setup({
      host: {
        postMessage: (msg: HostToUiMsg) => { posted.push(msg); return Promise.resolve(true); },
        getConfiguration: () => ({ get: ((key: string, fallback?: unknown) => key === 'maxNodes' ? 1 : fallback) as SettingReader['get'] }),
      },
      store: { load: () => ({ schemaVersion: 1, lastOpenedId: project.id, projects: [project] }), save },
      dacpacs: { pick: async () => file, file: () => file, demo: () => file, isNotFound: () => false },
    });
    await createLoadHandlers(state, ports)['load-project']({ type: 'load-project', id: project.id });
    expect(save).not.toHaveBeenCalled();
    expect(posted.some((m) => m.type === 'model-loaded')).toBe(false);
  });
});
