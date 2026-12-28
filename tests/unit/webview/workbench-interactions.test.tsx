// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphCanvas } from '../../../src/components/GraphCanvas';
import { GraphWorkbench, LoadedWorkbench } from '../../../src/components/LoadedWorkbench';
import { HostContext } from '../../../src/contexts/HostContext';
import { BRIDGE_PROTOCOL_VERSION } from '../../../src/engine/shared/bridgeContract';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import type { HostTransport } from '../../../src/ports';
import { modelOf } from '../helpers/testUtils';

const canvas = vi.hoisted(() => ({ props: undefined as ComponentProps<typeof GraphCanvas> | undefined }));
vi.mock('../../../src/components/GraphCanvas', () => ({
  GraphCanvas: (props: ComponentProps<typeof GraphCanvas>) => {
    canvas.props = props;
    return null;
  },
}));

const ids = ['[dbo].[A]', '[dbo].[B]'];
const model = modelOf({
  nodes: ids.map((id, index) => ({ id, name: index === 0 ? 'A' : 'B', schema: 'dbo', fullName: id, type: 'table' })),
  edges: [],
});

let root: ReturnType<typeof createRoot>;
const sessionKey = 'session';
const sourceId = 'project';
const revision = 'revision';

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  canvas.props = undefined;
  const mount = document.createElement('div');
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function mountWorkbench(embedded: boolean) {
  const post = vi.fn<HostTransport['post']>();
  const listeners = new Set<(data: unknown) => void>();
  const host: HostTransport = {
    post,
    subscribe(handler) {
      listeners.add(handler);
      return () => { listeners.delete(handler); };
    },
  };
  const renderModel = (current: typeof model) => act(async () => root.render(embedded ? (
    <LoadedWorkbench host={host} sessionKey={sessionKey} sourceId={sourceId} revision={revision}
      sourceName="Project" model={current} config={DEFAULT_CONFIG} profiles={[]} />
  ) : (
    <HostContext.Provider value={host}>
      <GraphWorkbench desktop={{
        model: current, config: DEFAULT_CONFIG, projectId: sourceId, filterProfiles: [],
        active: true, hidden: false, isLoadPending: false, onInitialGraphReady: vi.fn(),
        onConfigChange: vi.fn(), onSaveProfiles: vi.fn(), onDeleteProfile: vi.fn(),
        onBack: vi.fn(), onReloadSource: vi.fn(),
      }} />
    </HostContext.Provider>
  )));
  await renderModel(model);
  return {
    renderModel,
    messages: () => post.mock.calls.map(([message]) => message),
    receive: (message: unknown) => { for (const listener of listeners) listener(message); },
  };
}

describe('workbench interactions', () => {
  it('ends a trace when the desktop replaces the loaded model', async () => {
    const host = await mountWorkbench(false);
    await act(async () => canvas.props!.onToggleIsolated());
    await act(async () => canvas.props!.onStartTraceImmediate(ids[0]));
    expect(canvas.props!.trace.selectedNodeId).toBe(ids[0]);
    await host.renderModel(modelOf({ nodes: [model.nodes[1]], edges: [] }));
    expect(canvas.props!.trace.selectedNodeId).toBeNull();
    expect(canvas.props!.isModeLocked).toBe(false);
  });

  it.each([false, true])('saves a trace without activating it (embedded: %s)', async (embedded) => {
    const host = await mountWorkbench(embedded);
    await act(async () => canvas.props!.onToggleIsolated());
    await act(async () => canvas.props!.onStartTraceImmediate(ids[0]));
    expect(canvas.props!.flowNodes.map(node => node.id)).toEqual([ids[0]]);

    await act(async () => canvas.props!.onSaveTraceBookmark!('Trace', [ids[0]]));
    const saved = host.messages().find(message => message.type === 'save-view');
    expect(saved).toMatchObject({ projectId: sourceId, profile: { name: 'Trace', filter: { allowlistNodeIds: [ids[0]] } } });
    if (!saved) throw new Error('The workbench did not send the bookmark');
    if (embedded) {
      await act(async () => host.receive({
        type: 'save-view-result', status: 'saved', sessionKey, sourceId, revision,
        requestId: saved.requestId, profileId: saved.profile.id, protocolVersion: BRIDGE_PROTOCOL_VERSION,
      }));
    }
    await act(async () => canvas.props!.onTraceEnd());
    expect(canvas.props).toMatchObject({ isModeLocked: false, activeAdvancedProfile: null });
    expect(canvas.props!.flowNodes.map(node => node.id)).toEqual(ids);
    expect(host.messages().filter(message => message.type === 'filter-changed').at(-1)?.uiState.screenState?.bookmark).toBeNull();

    await act(async () => canvas.props!.onApplyView!(saved.profile));
    expect(canvas.props).toMatchObject({ isModeLocked: true, activeAdvancedProfile: { id: saved.profile.id } });
    expect(canvas.props!.flowNodes.map(node => node.id)).toEqual([ids[0]]);
  });

  it.each(['resolve', 'reject'] as const)('ignores a previous menu copy that settles with %s', async (outcome) => {
    await mountWorkbench(false);
    await act(async () => canvas.props!.onToggleIsolated());
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let settle!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve, reject) => {
      settle = outcome === 'resolve' ? resolve : () => reject(new Error('Copy denied'));
    }));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const [a, b] = canvas.props!.flowNodes;
      await act(async () => canvas.props!.onNodeContextMenu(a, 100, 100));
      const copy = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find(item => item.textContent?.trim() === 'Copy Qualified Name');
      expect(copy).toBeDefined();
      await act(async () => copy!.click());
      expect(writeText).toHaveBeenCalledWith(ids[0]);

      await act(async () => canvas.props!.onNodeContextMenu(b, 200, 200));
      const current = document.querySelector('[role="menu"][aria-label="dbo.B"]');
      expect(current).not.toBeNull();
      await act(async () => settle());
      expect(current!.isConnected).toBe(true);
      expect(current!.textContent).toContain('Copy Qualified Name');
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
