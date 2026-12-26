/** Anthropic Messages protocol shared by API clients and host-routed transports. */
export const ANTHROPIC_VERSION_HEADER = 'anthropic-version';
export const ANTHROPIC_VERSION = '2026-10-21';
export const ANTHROPIC_BETA_HEADER = 'anthropic-beta';
export const ANTHROPIC_THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';
/** The beta `ChatAnthropic` sends for `output_config.task_budget`. */
export const ANTHROPIC_TASK_BUDGET_BETA = 'task-budgets-2026-03-13';

export const ANTHROPIC_ADAPTIVE_THINKING = Object.freeze({
  type: 'adaptive',
  block_binding: Object.freeze({ prefix_mismatch_behavior: 'drop_block' }),
} as const);

/** Whether Anthropic rejected compilation of a strict tool schema. */
export function anthropicStrictSchemaRefused(message: string): boolean {
  return /compiled grammar is too large|reduce the number of strict tools/i.test(message);
}
