/** Binding a model to an AiSession is one browser-safe function a host calls, not copies. */
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { build } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { bindModelToSession, unbindModel } from '../../../src/bridge/bindModel';
import { followupButtons } from '../../../src/bridge/followupButtons';
import { buildModel } from '../../../src/engine/modelBuilder';
import { Logger } from '../../../src/utils/log';
import type { DatabaseModel } from '../../../src/engine/types';
import { rootPath } from '../helpers/testUtils';

const model = (): DatabaseModel => ({
  nodes: [{
    id: '[s].[t]', schema: 's', name: 't', fullName: '[s].[t]', type: 'table',
    columns: [{ name: 'id', type: 'int', nullable: 'NOT NULL', extra: '' }], bodyScript: 'CREATE TABLE s.t (id int)',
  }],
  edges: [],
  schemas: [{ name: 's', nodeCount: 1, types: { table: 1, view: 0, procedure: 0, function: 0, external: 0 } }],
  neighborIndex: { '[s].[t]': { in: [], out: [] } },
  catalog: {},
});

describe('bindModelToSession', () => {
  it('installs the model, graph, column store, label and project id, and drops the id on a bind without one', () => {
    const session = new AiSession();
    session.columnStore.setDdl('[old].[x]', 'stale');
    const m = model();
    bindModelToSession(session, m, { isDb: true, sourceLabel: 'database (srv / db)', projectId: 'p1' });
    expect(session.model).toBe(m);
    expect(session.graph?.hasNode('[s].[t]')).toBe(true);
    expect(session.columnStore.getDdl('[s].[t]')).toBe('CREATE TABLE s.t (id int)');
    expect(session.columnStore.getDdl('[old].[x]')).toBeUndefined();
    expect(session.isDbSession).toBe(true);
    expect(session.sourceLabel).toBe('database (srv / db)');
    expect(session.currentProjectId).toBe('p1');

    session.projectName = 'Saved';
    session.uiState = { zoom: 1 };
    session.renderState = { nodeCount: 1 };
    session.graphMode = 'overview';
    session.renderLimitHit = 20;
    session.filter = {
      schemas: ['s'], types: ['table'], hideIsolated: false, focusSchemas: [],
      showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: [],
    };
    bindModelToSession(session, m, { isDb: false, sourceLabel: 'dacpac' });
    expect(session.currentProjectId).toBeNull();
    expect(session.isDbSession).toBe(false);
    expect(session.projectName).toBeNull();
    expect(session.uiState).toBeNull();
    expect(session.renderState).toBeNull();
    expect(session.graphMode).toBe('full');
    expect(session.renderLimitHit).toBe(0);
    expect(session.filter).toBeNull();
  });

  it('exposes nothing of the previous model analysis once another model is bound', () => {
    const session = new AiSession();
    const binding = { isDb: false, sourceLabel: 'dacpac' };
    bindModelToSession(session, model(), binding);
    session.appendDiscoveryTurn([new HumanMessage('q'), new AIMessage('a')]);
    session.settleDiscoveryTurn('q', 'a', { origin: '[s].[t]', walkCount: 2 }, false);
    session.resultGraph = { nodeIds: ['[s].[t]'], edges: [], source: 'blackboard' };
    session.commitPresentResultSuccess({
      name: 'First', nodeIds: ['[s].[t]'],
      aiMetadata: { createdAt: '2026-01-01T00:00:00.000Z', modelName: 'm', summary: 'First', description: 'About [s].[t].', highlightGroups: [], badges: [] },
    });
    session.enterCompleted();
    session.appendFollowUpTurn('why', 'because');
    expect(followupButtons(session)).not.toEqual([]);

    bindModelToSession(session, model(), binding);

    const { phase, resultGraph, presentationArtifact, lastDiscoveryOrigin } = session;
    expect({ phase, resultGraph, presentationArtifact, lastDiscoveryOrigin }).toEqual({
      phase: { kind: 'idle' }, resultGraph: null, presentationArtifact: null, lastDiscoveryOrigin: null,
    });
    expect(followupButtons(session)).toEqual([]);
    expect([...session.getDiscoveryHistory(), ...session.getFollowUpHistory()]).toEqual([]);
  });

  it('reports scripted views without reference details and incomplete lineage for unreadable procedures', () => {
    const hidden = '[dbo].[Hidden]';
    const objects = [
      { fullName: '[dbo].[One]', type: 'view' as const, bodyScript: 'SELECT 1 AS value' },
      { fullName: hidden, type: 'procedure' as const },
    ];
    const m = buildModel([], objects, [{ sourceName: hidden, targetName: '[Other].[dbo].[Orders]' }], objects);
    expect(m.parseStats?.spDetails).toEqual([]);
    expect(m.edges).toHaveLength(1);
    const ch = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    bindModelToSession(new AiSession(), m, { isDb: false, sourceLabel: 'dacpac' }, Logger.create(ch, 'Parse'));
    expect(ch.info).toHaveBeenCalledWith(expect.stringContaining('1 objects scripted'));
    expect(ch.debug).not.toHaveBeenCalledWith(expect.stringContaining('No scripted objects'));
    expect(ch.warn).toHaveBeenCalledWith(expect.stringContaining('1 object(s) with incomplete lineage'));
  });

  it('unbinds to the state of a session without a model', () => {
    const session = new AiSession();
    bindModelToSession(session, { ...model(), parseStats: { resolvedEdges: 1, parsedRefs: 1, droppedRefs: [], spDetails: [] } },
      { isDb: true, sourceLabel: 'database (srv / db)', projectId: 'p1', connectionInfo: { server: 'srv', database: 'db' } });
    session.projectName = 'Saved';
    session.uiState = { zoom: 1 };
    session.renderState = { nodeCount: 1 };
    session.graphMode = 'overview';
    session.renderLimitHit = 20;
    session.filter = {
      schemas: ['s'], types: ['table'], hideIsolated: false, focusSchemas: [],
      showExternalRefs: true, externalRefTypes: ['file', 'db'], exclusionPatterns: [],
    };
    session.resultGraph = { nodeIds: ['[s].[t]'], edges: [], source: 'blackboard' };
    unbindModel(session);
    expect(session.graphMode).toBe('full');
    expect(session.renderLimitHit).toBe(0);
    const { model: bound, graph, isDbSession, modelConnectionInfo, currentProjectId, sourceLabel, parseStats, projectName, uiState, renderState, filter, resultGraph } = session;
    expect({ bound, graph, isDbSession, modelConnectionInfo, currentProjectId, sourceLabel, parseStats, projectName, uiState, renderState, filter, resultGraph }).toEqual({
      bound: null, graph: null, isDbSession: false, modelConnectionInfo: undefined,
      currentProjectId: null, sourceLabel: 'N/A', parseStats: null,
      projectName: null, uiState: null, renderState: null, filter: null, resultGraph: null,
    });
    expect(session.columnStore.getDdl('[s].[t]')).toBeUndefined();
  });

  it('bundles for a browser with no node module', async () => {
    const result = await build({
      entryPoints: [rootPath('src/bridge/bindModel.ts')],
      bundle: true, write: false, platform: 'browser', format: 'esm', logLevel: 'silent', metafile: true,
    });
    const nodeInputs = Object.values(result.metafile.inputs).flatMap(i => i.imports.map(e => e.path)).filter(p => /^node:|^(path|fs|crypto|os)$/.test(p));
    expect(nodeInputs).toEqual([]);
  });
});
