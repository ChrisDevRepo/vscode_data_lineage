import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { useHost } from '../../contexts/HostContext';
import { ExtensionToWebviewMsgSchema, validateBridgeFrame } from '../../engine/shared/bridgeContract';
import type { ChatToExtensionMsg } from '../../engine/shared/chatContract';
import { useWebviewDiagnostics } from '../../hooks/useWebviewDiagnostics';
import { chatReducer, initialChatState, type ChatState, type GateDecision } from './chatStore';

/** A guided model command the view can ask the host to run. */
type ModelCommand = Extract<ChatToExtensionMsg, { type: 'chat.modelCommand' }>['command'];

/**
 * What a chat view does with the transcript: every action posts to the host and updates local
 * state.
 */
export interface ChatActions {
  send: (text: string) => void;
  followup: (offerId: string) => void;
  cancel: () => void;
  decideGate: (turnId: string, gateId: string, decision: GateDecision, text?: string) => void;
  newChat: () => void;
  modelCommand: (command: ModelCommand) => void;
  selectModel: (modelId: string) => void;
  selectEffort: (modelId: string, effort: string) => void;
}

/**
 * The chat view's store: host chat frames fold into the transcript, user actions post to the host.
 * `chat.ready` goes out once the listener is attached, so the host's first state and history frames
 * cannot be missed.
 */
export function useChat(): { state: ChatState; actions: ChatActions } {
  const host = useHost();
  const { webLog } = useWebviewDiagnostics();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);

  useEffect(() => {
    const handler = (data: unknown): void => {
      const type = (data as { type?: unknown } | null)?.type;
      if (typeof type !== 'string' || !type.startsWith('chat.')) return;
      const frame = validateBridgeFrame(ExtensionToWebviewMsgSchema, data);
      if (!frame.ok) {
        webLog('Bridge', 'debug', `Rejected host frame ${frame.msgType}`);
        return;
      }
      const msg = frame.data;
      switch (msg.type) {
        case 'chat.event':
          dispatch({ type: 'host-event', turnId: msg.turnId, event: msg.event, replacesAnalysis: msg.replacesAnalysis });
          break;
        case 'chat.state':
          dispatch({ ...msg, type: 'host-state' });
          break;
        case 'chat.history':
          dispatch({ type: 'host-history', messages: msg.messages });
          break;
        default:
          break;
      }
    };
    const unsubscribe = host.subscribe(handler);
    host.post({ type: 'chat.ready' });
    return unsubscribe;
  }, [host, webLog]);

  const { turnId, selectedModelId } = state;
  const send = useCallback((text: string) => {
    dispatch({ type: 'send', text });
    host.post({ type: 'chat.send', text, modelId: selectedModelId });
  }, [host, selectedModelId]);
  const followup = useCallback((offerId: string) => host.post({ type: 'chat.followup', offerId, modelId: selectedModelId }), [host, selectedModelId]);
  const cancel = useCallback(() => {
    // Stop is offered only while the host reports a turn, so `turnId` is set here.
    if (turnId !== undefined) host.post({ type: 'chat.cancel', turnId });
  }, [host, turnId]);
  const decideGate = useCallback<ChatActions['decideGate']>((gateTurnId, gateId, decision, text) => {
    dispatch({ type: 'gate-decided', turnId: gateTurnId, gateId, decision });
    host.post({ type: 'chat.gate', turnId: gateTurnId, gateId, decision, ...(text ? { text } : {}) });
  }, [host]);
  const newChat = useCallback(() => {
    dispatch({ type: 'clear-followups' });
    host.post({ type: 'chat.newChat' });
  }, [host]);
  const modelCommand = useCallback((command: ModelCommand) => host.post({ type: 'chat.modelCommand', command }), [host]);
  const selectModel = useCallback((modelId: string) => host.post({ type: 'chat.selectModel', modelId }), [host]);
  const selectEffort = useCallback((modelId: string, effort: string) => host.post({ type: 'chat.selectEffort', modelId, effort }), [host]);
  const actions: ChatActions = useMemo(
    () => ({ send, followup, cancel, decideGate, newChat, modelCommand, selectModel, selectEffort }),
    [send, followup, cancel, decideGate, newChat, modelCommand, selectModel, selectEffort],
  );
  return useMemo(() => ({ state, actions }), [state, actions]);
}
