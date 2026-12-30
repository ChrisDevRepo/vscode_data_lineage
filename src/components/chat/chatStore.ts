import { BASE_MODEL_GROUPS, type ChatToHostMsg, type HostToChatMsg, type TurnEvent } from '../../engine/shared/chatContract';

type HostMessage<T extends HostToChatMsg['type']> = Extract<HostToChatMsg, { type: T }>;
type ChatStateFrame = HostMessage<'chat.state'>;
type ChatModelOption = ChatStateFrame['models'][number];
type ChatFollowup = ChatStateFrame['followups'][number];
type ChatHistoryMessage = HostMessage<'chat.history'>['messages'][number];
export type GateFullPlan = NonNullable<Extract<TurnEvent, { type: 'gate' }>['fullPlan']>;
export type GateDecision = Extract<ChatToHostMsg, { type: 'chat.gate' }>['decision'];

/** One renderable piece of a chat message. */
export type ChatPart =
  | { type: 'text'; text: string }
  | { type: 'status'; label: string }
  | { type: 'gate'; gateId: string; summary: string; fullPlan?: GateFullPlan; replacesAnalysis?: boolean; decision: GateDecision | undefined }
  /** A failure the turn goes on from; shown where it happened. */
  | { type: 'notice'; message: string }
  /** The failure that ends the turn. */
  | { type: 'error'; message: string };

export interface ChatMessage {
  /** A turn's assistant message uses its `turnId`; user and replayed messages get a local id. */
  id: string;
  role: 'user' | 'assistant';
  parts: ChatPart[];
}

export interface ChatState {
  messages: ChatMessage[];
  /** The running turn, as the host reports it; undefined when none runs. */
  turnId: string | undefined;
  /**
   * True once the host has sent its first `chat.state`; before it the model list is unknown, not
   * empty.
   */
  ready: boolean;
  readOnlyCatalog?: boolean;
  /** Set while a host lane lists live models in place of the configured ones. */
  live?: ChatStateFrame['live'];
  /** The picker's groups as the host registers them; each model names one. */
  groups: readonly ChatStateFrame['groups'][number][];
  models: ChatModelOption[];
  selectedModelId: string;
  /** The host's follow-up buttons for the session as it stands. */
  followups: ChatFollowup[];
  /** Counter behind the local message ids. */
  nextLocalId: number;
}

export type ChatAction =
  | { type: 'send'; text: string }
  | { type: 'clear-followups' }
  | { type: 'host-event'; turnId: string; event: TurnEvent; replacesAnalysis?: boolean }
  | { type: 'host-state'; readOnlyCatalog?: boolean; live?: ChatStateFrame['live']; groups: ChatStateFrame['groups']; models: ChatModelOption[]; selectedModelId: string; turnId?: string; followups: ChatFollowup[]; acceptedFollowup?: string }
  | { type: 'host-history'; messages: ChatHistoryMessage[] }
  | { type: 'gate-decided'; turnId: string; gateId: string; decision: GateDecision };

export const initialChatState: ChatState = {
  messages: [],
  turnId: undefined,
  ready: false,
  groups: BASE_MODEL_GROUPS,
  models: [],
  selectedModelId: '',
  followups: [],
  nextLocalId: 1,
};

const withoutStatus = (parts: ChatPart[]): ChatPart[] => parts.filter(part => part.type !== 'status');

/** The running turn waits on an undecided approval card; nothing is generated until a decision. */
export function awaitingApproval(state: ChatState): boolean {
  const turn = state.messages.find(message => message.id === state.turnId);
  return turn?.parts.some(part => part.type === 'gate' && part.decision === undefined) ?? false;
}

/** Applies `update` to the turn's assistant message, creating it on the turn's first event. */
function updateTurn(state: ChatState, turnId: string, update: (parts: ChatPart[]) => ChatPart[]): ChatState {
  const index = state.messages.findIndex(m => m.id === turnId);
  if (index < 0) {
    return { ...state, messages: [...state.messages, { id: turnId, role: 'assistant', parts: update([]) }] };
  }
  const messages = state.messages.slice();
  messages[index] = { ...messages[index], parts: update(messages[index].parts) };
  return { ...state, messages };
}

function applyEvent(state: ChatState, turnId: string, event: TurnEvent, replacesAnalysis: boolean | undefined): ChatState {
  switch (event.type) {
    case 'status':
      return updateTurn(state, turnId, parts => [...withoutStatus(parts), { type: 'status', label: event.label }]);
    case 'text':
      return updateTurn(state, turnId, parts => {
        const rest = withoutStatus(parts);
        const last = rest[rest.length - 1];
        if (last?.type === 'text') return [...rest.slice(0, -1), { type: 'text', text: last.text + event.delta }];
        return [...rest, { type: 'text', text: event.delta }];
      });
    case 'gate':
      return updateTurn(state, turnId, parts => [
        ...withoutStatus(parts),
        { type: 'gate', gateId: event.gateId, summary: event.summary, fullPlan: event.fullPlan, replacesAnalysis, decision: undefined },
      ]);
    case 'error':
      // Only an error the host marks recoverable leaves the turn unfailed.
      return updateTurn(state, turnId, parts => [
        ...withoutStatus(parts),
        { type: event.recoverable ? 'notice' : 'error', message: event.message },
      ]);
    case 'terminal': {
      // Stop settles a pending gate as cancelled, so its card shows the outcome.
      const settled = updateTurn(state, turnId, parts => withoutStatus(parts).map(part =>
        event.status === 'cancelled' && part.type === 'gate' && part.decision === undefined
          ? { ...part, decision: 'cancel' }
          : part));
      return settled.turnId === undefined || settled.turnId === turnId
        ? { ...settled, turnId: undefined }
        : settled;
    }
  }
}

function appendUserMessage(state: ChatState, text: string): ChatState {
  return {
    ...state,
    nextLocalId: state.nextLocalId + 1,
    messages: [...state.messages, { id: `local-${state.nextLocalId}`, role: 'user', parts: [{ type: 'text', text }] }],
  };
}

/** Folds host chat messages and local actions into the transcript the Thread renders. */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'send':
      return appendUserMessage(state, action.text);
    case 'clear-followups':
      return { ...state, followups: [] };
    case 'host-event':
      return applyEvent(state, action.turnId, action.event, action.replacesAnalysis);
    case 'host-state':
      return {
        ...(action.acceptedFollowup === undefined ? state : appendUserMessage(state, action.acceptedFollowup)),
        live: action.live,
        groups: action.groups,
        readOnlyCatalog: action.readOnlyCatalog,
        models: action.models,
        selectedModelId: action.selectedModelId,
        turnId: action.turnId,
        followups: action.followups,
        ready: true,
      };
    case 'host-history':
      return {
        ...state,
        followups: [],
        nextLocalId: state.nextLocalId + action.messages.length,
        messages: action.messages.map((m, i) => ({
          id: `local-${state.nextLocalId + i}`,
          role: m.role,
          parts: [{ type: 'text', text: m.text }],
        })),
      };
    case 'gate-decided':
      if (!state.messages.some(m => m.id === action.turnId)) return state;
      return updateTurn(state, action.turnId, parts => parts.map(part =>
        part.type === 'gate' && part.gateId === action.gateId ? { ...part, decision: action.decision } : part));
  }
}
