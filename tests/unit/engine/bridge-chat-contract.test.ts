/**
 * The chat frames of the bridge contract: what the host accepts from the webview and what it may
 * send.
 */
import { describe, expect, it } from 'vitest';
import {
  HostToUiMsgSchema,
  UiToHostMsgSchema,
} from '../../../src/engine/shared/bridgeContract';

/** The groups of a host that registers lanes: the base ones and a lane's, in order. */
const GROUP_IDS = ['copilot', 'vscode-byok', 'azure', 'openai', 'anthropic', 'api-key'];
const GROUPS = GROUP_IDS.map((id, order) => ({ id, heading: id, order }));

describe('chat frames from the webview', () => {
  it.each([
    { type: 'chat.send', text: '/search orders' },
    { type: 'chat.followup', offerId: 's:1' },
    { type: 'chat.cancel', turnId: 's:r' },
    { type: 'chat.gate', turnId: 's:r', gateId: 'g', decision: 'approve' },
    { type: 'chat.gate', turnId: 's:r', gateId: 'g', decision: 'refine', text: 'exclude staging' },
    { type: 'chat.newChat' },
    { type: 'chat.selectModel', modelId: 'cloud' },
    { type: 'chat.modelCommand', command: 'add' },
    { type: 'chat.modelCommand', command: 'manage' },
    { type: 'chat.modelCommand', command: 'manage-vscode' },
    { type: 'chat.ready' },
  ])('accepts %j', (msg) => {
    expect(UiToHostMsgSchema.safeParse(msg).success).toBe(true);
  });

  it('accepts long text in a prompt and a gate refinement', () => {
    const text = 'x'.repeat(50_001);
    for (const msg of [
      { type: 'chat.send', text },
      { type: 'chat.gate', turnId: 's:r', gateId: 'g', decision: 'refine', text },
    ]) {
      expect(UiToHostMsgSchema.safeParse(msg).success).toBe(true);
    }
  });

  it.each<[string, unknown]>([
    ['an unknown chat type', { type: 'chat.delete' }],
    ['an empty prompt', { type: 'chat.send', text: '' }],
    ['a follow-up without an offer id', { type: 'chat.followup' }],
    ['a gate without gateId', { type: 'chat.gate', turnId: 't', decision: 'approve' }],
    ['a gate with an unknown decision', { type: 'chat.gate', turnId: 't', gateId: 'g', decision: 'hold' }],
    ['a refine without text', { type: 'chat.gate', turnId: 't', gateId: 'g', decision: 'refine' }],
    ['a refine with blank text', { type: 'chat.gate', turnId: 't', gateId: 'g', decision: 'refine', text: '  ' }],
    ['a cancel without turnId', { type: 'chat.cancel' }],
    ['a model command the host does not offer', { type: 'chat.modelCommand', command: 'workbench.action.reloadWindow' }],
    ['an effort pick (the level is set in the entry, not in the chat)', { type: 'chat.selectEffort', modelId: 'cloud', effort: 'high' }],
  ])('rejects %s', (_name, msg) => {
    expect(UiToHostMsgSchema.safeParse(msg).success).toBe(false);
  });
});

describe('chat frames to the webview', () => {
  it('validates event, state and history frames inside the one webview union', () => {
    const frames: unknown[] = [
      { type: 'chat.event', turnId: 't', event: { type: 'text', delta: 'a' } },
      { type: 'chat.event', turnId: 't', event: { type: 'gate', gateId: 'g', gate: 'confirm_sm_start', summary: 's', fullPlan: { markdown: 'p', objects: 2 } }, replacesAnalysis: true },
      { type: 'chat.state', provider: 'api-key', groups: GROUPS, models: [{ id: 'a', name: 'A (low)', group: 'api-key' }], selectedModelId: 'a', busy: false, followups: [] },
      { type: 'chat.history', messages: [{ role: 'user', text: 'q' }, { role: 'assistant', text: 'a' }] },
    ];
    for (const frame of frames) expect(HostToUiMsgSchema.safeParse(frame).success).toBe(true);
    expect(HostToUiMsgSchema.safeParse({ type: 'chat.event', turnId: 't', event: { type: 'bogus' } }).success).toBe(false);
  });
});
