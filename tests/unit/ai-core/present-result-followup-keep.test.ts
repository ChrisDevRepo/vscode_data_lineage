import { describe, expect, it, vi } from 'vitest';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import { AiSession } from '../../../src/ai/session/session';
import { executePresentResult } from '../../../src/ai/tools/handlers/presentResult';
import type { ToolServices } from '../../../src/ai/tools/handlers/toolServices';
import { toolResult } from '../../../src/ai/tools/registry';
import { shippedTurnBudget } from '../../harness/turnBudget';
import { makeGraph } from '../helpers/testUtils';
import { makeModel, makeNode } from './helpers/fixtures';

/**
 * A follow-up `lineage_present_result` of a completed stage keeps the committed name, summary and
 * highlight groups when it sends their empty form (`""`, `[]`), as the served schema says and as
 * sections already do: an out-of-scope add in such a call meets one validation rejection, not an
 * `invalid_input` for the kept fields followed by a second one. Real handler, session and engine;
 * no model call.
 */
const ORIGIN = 'origin', SOURCE = 'source', OUTSIDE = 'outside';

function completedView() {
  const nodes = [ORIGIN, SOURCE, OUTSIDE].map(id => makeNode({ id, name: id, schema: 'dbo', type: 'view', columns: [] }));
  const pairs = [SOURCE, OUTSIDE].map(id => [id, ORIGIN] as [string, string]);
  const model = makeModel(nodes, pairs, ['dbo']);
  const graph = makeGraph(nodes, pairs);
  const engine = new NavigationEngine(model, graph, () => {}, {});
  expect(engine.init({ origin: ORIGIN, question: 'Explain origin', direction: 'upstream', analysisMode: 'bb', excludeNodeIds: [OUTSIDE],
    depthIntent: { upstream: { levels: 'all', exactness: 'exact' }, downstream: { levels: 0, exactness: 'exact' } },
  })).toMatchObject({ ok: true });
  const session = new AiSession();
  session.stateMachine = engine;
  session.explorationRunId = 'run:e1';
  session.resultGraph = { nodeIds: [ORIGIN, SOURCE], edges: [[SOURCE, ORIGIN, 'read']], source: 'blackboard', originNodeId: ORIGIN };
  session.enterCompleted();
  const services = {
    getSession: () => session, requireModel: () => model, requireGraph: () => graph,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    budget: shippedTurnBudget(0), deliverPreview: vi.fn().mockResolvedValue('delivered'),
    logAndReturn: (_tool: string, data: object) => toolResult(data),
  } as unknown as ToolServices;
  const present = async (input: object) => (await executePresentResult({ ...EMPTY_FORM, ...input }, services)).data as
    { code?: string; issuePaths?: string[]; success?: boolean };
  return { session, present };
}

/** Every required field of the completed stage in its empty form. */
const EMPTY_FORM = {
  name: '', summary: '', title: null, intro: null, closing: null, prune_node_ids: [], add_node_ids: [], layout_direction: null,
  highlight_groups: [], sections: [], notes: [],
};
const FIRST = {
  name: 'Origin lineage', summary: 'Origin reads its source.', layout_direction: 'LR',
  highlight_groups: [{ index: null, label: 'Flow', color: 'target', node_ids: [ORIGIN, SOURCE] }],
  sections: [{ index: null, label: 'Flow', node_ids: [ORIGIN, SOURCE], text: 'The source feeds the origin.' }],
  notes: [{ node_id: ORIGIN, caption: 'Reads the source.' }, { node_id: SOURCE, caption: 'Feeds the origin.' }],
};

describe('a follow-up present_result keeps the committed view fields', () => {
  it('meets one validation rejection for an out-of-scope add that sends "" name and summary and [] highlight groups', async () => {
    const { session, present } = completedView();
    expect(await present(FIRST)).toMatchObject({ success: true });
    const rejected = await present({ add_node_ids: [OUTSIDE] });
    expect(rejected).toMatchObject({ code: 'validation' });
    expect(rejected.issuePaths).toEqual(['add_node_ids']);
    expect(session.presentationArtifact?.name).toBe('Origin lineage');
  });

  it('accepts an edit that sends "" name and summary and [] highlight groups, and keeps the committed ones', async () => {
    const { session, present } = completedView();
    expect(await present(FIRST)).toMatchObject({ success: true });
    expect(await present({ layout_direction: 'TB' })).toMatchObject({ success: true });
    expect(session.presentationArtifact).toMatchObject({ name: 'Origin lineage' });
    expect(session.presentationArtifact?.aiMetadata).toMatchObject({
      summary: 'Origin reads its source.',
      layoutDirection: 'TB',
      highlightGroups: [{ label: 'Flow', color: 'target', nodeIds: [ORIGIN, SOURCE] }],
    });
  });

  it('still rejects "" name and summary where nothing is held or committed', async () => {
    const { present } = completedView();
    const rejected = await present({ ...FIRST, name: '', summary: '' });
    expect(rejected).toMatchObject({ code: 'invalid_input' });
  });
});
