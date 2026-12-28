import type { DiscoveryFollowupTrigger } from '../ai/agent/state';
import {
  buildRunTracePrompt,
  buildShowGraphPreviewPrompt,
  SHOW_FULL_DESCRIPTION_TRIGGER,
} from '../ai/prompting/prompts';
import type { AiSession } from '../ai/session/session';
import type { ChatFollowup } from '../engine/shared/chatContract';

const DISCOVERY_BUTTONS = {
  show_graph_preview: { label: 'Show graph preview', prompt: 'Show graph preview' },
  run_trace: { label: 'Start deeper hop-by-hop analysis', prompt: 'Run trace' },
};

function discoveryOffers(session: AiSession) {
  const triggers: DiscoveryFollowupTrigger[] = session.previewOfferAvailable()
    ? ['show_graph_preview', 'run_trace'] : ['run_trace'];
  return triggers.map(executionTrigger => ({
    executionTrigger,
    button: {
      ...DISCOVERY_BUTTONS[executionTrigger],
      offerId: `${session.id}:${session.currentRoundId}:${executionTrigger}`,
    },
  }));
}

/**
 * The follow-up buttons the session offers as it stands; none while a gate is pending. The chat
 * controller adds the running-turn case.
 */
export function followupButtons(session: AiSession): ChatFollowup[] {
  if (session.phase.kind === 'awaiting_gate') return [];
  return [
    ...(session.lastPresentResultDescription ? [{ label: 'Show full description', prompt: SHOW_FULL_DESCRIPTION_TRIGGER }] : []),
    ...(session.smOfferAvailable() ? discoveryOffers(session).map(offer => offer.button) : []),
  ];
}

/** Resolves a button ID against the session's current discovery offers. */
export function discoveryFollowupRequest(session: AiSession, offerId: string) {
  if (!session.smOfferAvailable()) return undefined;
  const offer = discoveryOffers(session).find(({ button }) => button.offerId === offerId);
  if (!offer) return undefined;
  const { executionTrigger, button } = offer;
  const { lastDiscoveryOrigin, lastDiscoveryQuestion, lastDiscoveryAnswer } = session;
  const prompt = executionTrigger === 'show_graph_preview'
    ? buildShowGraphPreviewPrompt(lastDiscoveryOrigin, lastDiscoveryQuestion)
    : buildRunTracePrompt(lastDiscoveryQuestion,
      session.hasLatestDiscoveryExchange(lastDiscoveryQuestion, lastDiscoveryAnswer) ? undefined : lastDiscoveryAnswer);
  return { request: { prompt, executionTrigger }, text: button.prompt };
}
