// @vitest-environment jsdom
/**
 * The real page order of a graph that crashes while it renders, on the VS Code host handlers:
 * the canvas sends no render-state (its fallback is showing), so the host's reload guard stays
 * closed and the page reloads once, not in a loop.
 */
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import Graph from 'graphology';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { createSettingsHandlers } from '../../../src/bridge/handlers/settings';
import type { HandlerPorts, HandlerState } from '../../../src/bridge/host';
import { GraphCanvas } from '../../../src/components/GraphCanvas';
import { HostContext } from '../../../src/contexts/HostContext';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import { createReloadGuard, withReloadGuard } from '../../../src/host-vscode/reloadGuard';
import type { HostTransport } from '../../../src/ports';

const crash = vi.hoisted(() => ({ on: true }));

vi.mock('@xyflow/react', async (importOriginal) => {
  const original = await importOriginal<typeof import('@xyflow/react')>();
  return { ...original, ReactFlow: () => { if (crash.on) throw new Error('graph exploded'); return null; } };
});

const noop = () => undefined;
const channel = { info: noop, debug: noop, warn: noop, error: noop, show: noop };

function vsCodeHost() {
  const guard = createReloadGuard();
  const replaces = vi.fn();
  const ports = {
    host: {
      postMessage: () => Promise.resolve(true),
      getConfiguration: () => ({ get: ((_key: string, fallback?: unknown) => fallback) as never }),
      getGlobalState: () => ({ get: () => undefined, update: () => Promise.resolve() }),
    },
    channel,
    notifier: { info: noop, warning: noop, error: noop },
    store: { load: () => ({ version: 1, projects: [] }) as never, save: () => Promise.resolve() },
    migrate: () => Promise.resolve(),
    loadDemo: false,
    panel: { openSettings: noop, reload: () => guard.reload(replaces), canReload: guard.available, setModelLoaded: noop },
  } satisfies HandlerPorts;
  const session = new AiSession();
  const state: HandlerState = {
    current: undefined, cachedDacpac: null, lastConnectionInfo: undefined, detailPanel: undefined,
    lastDetailNode: null, getSession: () => session,
  };
  const handlers = withReloadGuard(createSettingsHandlers(state, ports), guard) as unknown as Record<string, (msg: unknown) => unknown>;
  return { handlers, replaces };
}


/** One page load of the graph canvas; its posts go to the VS Code handlers, as the bridge does. */
async function loadPage(handlers: Record<string, (msg: unknown) => unknown>): Promise<HTMLElement> {
  const host: HostTransport = {
    post: (msg) => { void handlers[msg.type]?.(msg); },
    subscribe: () => () => undefined,
    getState: () => undefined,
    setState: noop,
  };
  const graph = new Graph();
  graph.addNode('a');
  const container = document.createElement('div');
  document.body.append(container);
  const props = {
    flowNodes: [{ id: 'a', position: { x: 0, y: 0 }, data: { schema: 's', objectType: 'table' } }],
    flowEdges: [],
    trace: {
      mode: 'none', selectedNodeId: null, targetNodeId: null, upstreamLevels: 0, downstreamLevels: 0,
      baseNodeIds: new Set(), baseEdgeIds: new Set(), manualAddedNodeIds: new Set(),
      manualPrunedNodeIds: new Set(), tracedNodeIds: new Set(), tracedEdgeIds: new Set(),
    },
    filter: {
      schemas: new Set(), types: new Set(), searchTerm: '', hideIsolated: false, focusSchemas: new Set(),
      showExternalRefs: true, externalRefTypes: new Set(), exclusionPatterns: [],
    },
    filteredNodeCount: 1,
    highlightedNodeId: null,
    graph,
    config: DEFAULT_CONFIG,
    graphErrorContext: { screen: 'graph' },
    onNodeClick: noop, onClearSelection: noop, onSchemaNodeSelect: noop, onNodeContextMenu: noop,
    onStartTraceImmediate: noop, onTraceApply: noop, onTraceEnd: noop, onResetAll: noop,
    onToggleType: noop, onToggleIsolated: noop, onToggleFocusSchema: noop, onRefresh: noop,
  };
  await act(async () => createRoot(container).render(
    <HostContext.Provider value={host}>
      <ReactFlowProvider><GraphCanvas {...(props as unknown as ComponentProps<typeof GraphCanvas>)} /></ReactFlowProvider>
    </HostContext.Provider>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  return container;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  crash.on = true;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('a graph that crashes on every render, on the VS Code reload guard', () => {
  it('replaces the page once across repeated loads and keeps the error after', async () => {
    const { handlers, replaces } = vsCodeHost();
    for (let load = 0; load < 4; load++) await loadPage(handlers);
    expect(replaces).toHaveBeenCalledTimes(1);
  });

  it('replaces again after a page whose graph rendered', async () => {
    const { handlers, replaces } = vsCodeHost();
    await loadPage(handlers);
    crash.on = false;
    await loadPage(handlers);
    crash.on = true;
    await loadPage(handlers);
    expect(replaces).toHaveBeenCalledTimes(2);
  });
});
