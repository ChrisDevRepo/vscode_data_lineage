import type { AiSession } from '../ai/session/session';
import type { ChatInput } from '../engine/shared/bridgeContract';
import type { ChatToHostMsg } from '../engine/shared/chatContract';

/** Workbench reports mirrored to the AI session independently of chat turns. */
export type GraphStateMessage = Exclude<ChatInput, ChatToHostMsg>;
export type FilterChangedState = Extract<GraphStateMessage, { type: 'filter-changed' }>['uiState'];

/**
 * Apply one validated workbench snapshot, even when the visible count is unchanged.
 * @returns Whether the node count or render limit changed, for the bridge debug log.
 */
export function syncGraphState(sess: AiSession, message: GraphStateMessage): boolean {
  if (message.type === 'render-state') {
    sess.renderState = message.renderState;
    return false;
  }
  const { uiState } = message;
  const prevCount = (sess.uiState as { filteredCount?: number } | null)?.filteredCount;
  const prevHit = sess.renderLimitHit;
  sess.uiState = uiState;
  sess.filter = uiState.filter;
  sess.graphMode = uiState.graphMode;
  sess.renderLimitHit = uiState.renderLimitHit;
  return prevCount !== uiState.filteredCount || prevHit !== uiState.renderLimitHit;
}
