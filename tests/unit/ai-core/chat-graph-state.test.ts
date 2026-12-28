import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAiToolRegistry } from '../../../src/ai/tools/toolProvider';
import * as binding from '../../../src/bridge/bindModel';
import { ChatInputSchema, createChat, type ChatOptions } from '../../../src/core/chat';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { modelOf } from '../helpers/testUtils';

const id = '[s].[t]';
const uiState = {
  filter: {
    schemas: ['s'], types: ['table'], hideIsolated: false, focusSchemas: [],
    showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: [],
  },
  trace: { mode: 'none', selectedNodeId: null, upstreamLevels: 1, downstreamLevels: 2 },
  graphMode: 'overview', filteredCount: 1, renderLimitHit: 1,
};
const traceScope = {
  mode: 'both', origin: id, tracedNodeIds: [id], baseNodeIds: [id], manualAddedNodeIds: [], manualPrunedNodeIds: [],
};

describe('browser chat workbench input', () => {
  afterEach(() => vi.restoreAllMocks());

  it('updates the bound session and the screen tool before a chat turn, independently of previews', async () => {
    const options: ChatOptions = {
      model: modelOf({ nodes: [{ id, schema: 's', name: 't', fullName: id, type: 'table' }], edges: [] }),
      binding: { isDb: false, sourceLabel: 'model' },
      output: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      models: vi.fn(), hostFetch: vi.fn(), turnSettings: vi.fn(), analysisConfig: vi.fn(), preview: vi.fn(),
    };
    // Observe the actual session without giving a consuming host access to it.
    const binds = vi.spyOn(binding, 'bindModelToSession');
    const chat = createChat(options);
    const other = createChat(options);
    const [[session], [untouched]] = binds.mock.calls;
    const tools = buildAiToolRegistry(() => session, options.output, () => undefined, {
      budget: shippedTurnBudget(0), analysisConfig: options.analysisConfig, authorName: 'test',
    });
    const screen = async () => (await tools.invoke('lineage_get_screen_state', { target: 'screen', ids: [] })).data;
    const forward = (raw: unknown) => chat.receive(ChatInputSchema.parse(raw));

    await forward({ type: 'filter-changed', uiState });
    await forward({ type: 'render-state', renderState: { traceScope, zoom: 2 } });
    expect(session.renderLimitHit).toBe(1);
    expect(session.renderState).toMatchObject({ zoom: 2 });
    expect(await screen()).toMatchObject({ screen: {
      view: { level: 'overview', visible_nodes: 1 }, trace: { origin: id, nodes: 1, downstream: 2 },
    } });

    // Replacing a filter or display mode need not change the reported count or limit.
    const changed = { ...uiState, graphMode: 'full', filter: { ...uiState.filter, types: ['view'] } };
    await forward({ type: 'filter-changed', uiState: changed });
    expect(await screen()).toMatchObject({ screen: { view: { level: 'object', visible_nodes: 0 } } });
    await forward({ type: 'filter-changed', uiState: { ...changed, renderLimitHit: 0 } });
    await forward({ type: 'render-state', renderState: { traceScope: null } });
    expect(session.renderLimitHit).toBe(0);
    expect(await screen()).toMatchObject({ screen: { trace: null } });
    expect(untouched).toMatchObject({ uiState: null, filter: null, renderState: null });
    expect(options.preview).not.toHaveBeenCalled();
    expect(options.hostFetch).not.toHaveBeenCalled();
    chat.dispose();
    other.dispose();
    expect(() => forward({ type: 'filter-changed', uiState })).toThrow('Chat session is closed.');
  });

  it('accepts chat actions and rejects invalid state or a preview receipt at the host boundary', () => {
    expect(ChatInputSchema.safeParse({ type: 'chat.ready' }).success).toBe(true);
    expect(ChatInputSchema.safeParse({ type: 'filter-changed', uiState: { ...uiState, graphMode: 'bad' } }).success).toBe(false);
    expect(ChatInputSchema.safeParse({ type: 'render-state', renderState: { traceScope: {} } }).success).toBe(false);
    expect(ChatInputSchema.safeParse({ type: 'view-render-result', rendered: 1, of: 1, unresolved: [] }).success).toBe(false);
  });
});
