/** Pure MissionSpec + RuntimeFrame entry routing. No natural-language interpretation lives here. */
import type { AgentExecutionTrigger } from './state';

/** Initial agent stage derived from semantic intent and physical UI/command triggers. */
export type InitialAgentStage = 'discover' | 'sm_entry';

/**
 * Only a mechanical trigger (`/trace`, the SM-offer pill, or the discovery budget guard) opens SM
 * entry. The semantic entry verdict never selects the stage, even `column_trace`.
 */
export function selectInitialAgentStage(trigger: AgentExecutionTrigger): InitialAgentStage {
  if (trigger === 'slash_trace' || trigger === 'run_trace' || trigger === 'discovery_budget') return 'sm_entry';
  return 'discover';
}
