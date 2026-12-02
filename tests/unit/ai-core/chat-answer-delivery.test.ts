/**
 * What the chat shows when the AI preview cannot be rendered. Drives the real runtime follow-up
 * turn (scripted model, real present_result handler, real tool registry) with a result panel that
 * is absent, refuses the send, throws, or accepts it, and reads the streamed chat text.
 */
import { describe, expect, it, vi } from 'vitest';
import { LineageRuntime } from '../../../src/ai/runtime/lineageRuntime';
import { TurnEventSink, type TurnEvent } from '../../../src/ai/runtime/turnEventSink';
import { AiSession } from '../../../src/ai/session/session';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import type { DepthIntent } from '../../../src/ai/sm/smTypes';
import { buildAiToolRegistry } from '../../../src/ai/tools/toolProvider';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import { directionFromDepth } from '../../../src/engine/shared/explorationDepthContract';
import { Logger } from '../../../src/utils/log';
import { ScriptedModelPort, validCall } from '../../harness/scriptedModelPort';
import { buildModel } from './helpers/engineFixture';

const BOTH: DepthIntent = { upstream: { levels: 'all', exactness: 'approximate' }, downstream: { levels: 'all', exactness: 'approximate' } };
const SECTION_TEXT = 'The origin view reads nothing and feeds nothing in this fixture.';
const SUMMARY = 'Origin only.';

function channel() {
  return { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
}

function completedSession(): AiSession {
  const built = buildModel({ nodes: [{ id: 'dbo.O', type: 'view', columns: [] as string[] }], edges: [], origin: 'dbo.O' });
  const engine = new NavigationEngine(built.model, built.graph, () => {}, {});
  expect(engine.init({ question: 'q', origin: 'dbo.O', analysisMode: 'bb', direction: directionFromDepth(BOTH), depthIntent: BOTH })).toMatchObject({ ok: true });
  engine.getHopContext();
  expect(engine.submitFindings({ verdict: 'analyze', summary: 'S', sections: [{ angle: 'technical', text: 'a' }] })).toMatchObject({ ok: true });
  const session = new AiSession();
  session.model = built.model;
  session.graph = built.graph;
  session.stateMachine = engine;
  session.enterCompleted();
  session.resultGraph = { nodeIds: ['dbo.O'], edges: [], source: 'blackboard', originNodeId: 'dbo.O' };
  return session;
}

type Panel = { reveal(): void; webview: { postMessage(message: unknown): PromiseLike<boolean> } } | undefined;

async function chatTextFor(panel: Panel): Promise<{ text: string; session: AiSession }> {
  const session = completedSession();
  const model = new ScriptedModelPort([
    {
      toolCalls: [validCall('c1', 'lineage_present_result', {
        name: 'Origin view',
        title: 'Origin',
        summary: SUMMARY,
        intro: 'Intro line.',
        closing: 'Closing line.',
        sections: [{ label: 'Origin', node_ids: ['dbo.O'], text: SECTION_TEXT }],
        highlight_groups: [{ label: 'Origin', color: 'target', node_ids: ['dbo.O'] }],
      })],
    },
    { text: 'done' },
  ]);
  const ch = channel();
  const runtime = new LineageRuntime({
    getSession: () => session,
    createRegistry: (m, signal) => buildAiToolRegistry(() => session, ch as never, () => panel, {
      analysisConfig: () => DEFAULT_CONFIG, model: m, budget: m.budget, authorName: m.identity.name, signal,
    }),
    logger: Logger.create(ch as never, 'AI'),
  });
  const events: TurnEvent[] = [];
  const sink = new TurnEventSink((event) => { events.push(event); });
  const outcome = await runtime.run({ model, request: { id: 'r1', prompt: 'rename the view' }, sink });
  expect(outcome.outcome).toBe('ok');
  const text = events.map((event) => (event.type === 'text' ? event.delta : '')).join('');
  return { text, session };
}

describe('chat answer when the AI preview cannot render', () => {
  it('shows the full description when the panel refuses the send (post_failed)', async () => {
    const { text, session } = await chatTextFor({ reveal() {}, webview: { postMessage: async () => false } });
    expect(text).toContain(SUMMARY);
    expect(text).toContain(SECTION_TEXT);
    expect(session.synthesisRenderDegradedReason).toBe('preview_post_failed');
  });

  it('shows the full description when the send throws', async () => {
    const { text } = await chatTextFor({ reveal() {}, webview: { postMessage: async () => { throw new Error('disposed'); } } });
    expect(text).toContain(SECTION_TEXT);
  });

  it('shows the full description when no panel is open (no_panel)', async () => {
    const { text } = await chatTextFor(undefined);
    expect(text).toContain(SUMMARY);
    expect(text).toContain(SECTION_TEXT);
  });

  it('shows the summary only when the preview was delivered', async () => {
    const { text } = await chatTextFor({ reveal() {}, webview: { postMessage: async () => true } });
    expect(text).toContain(SUMMARY);
    expect(text).not.toContain(SECTION_TEXT);
  });
});
