/** Anthropic Messages protocol shared by API clients and host-routed transports. */
export const ANTHROPIC_VERSION_HEADER = 'anthropic-version';
export const ANTHROPIC_VERSION = '2026-10-21';
export const ANTHROPIC_BETA_HEADER = 'anthropic-beta';
export const ANTHROPIC_THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';
const ANTHROPIC_TASK_BUDGET_BETA = 'task-budgets-2026-03-13';

/** The betas of a request with these fields; `ChatAnthropic` knows the budget's for one model. */
export const anthropicBetas = (thinking: unknown, taskBudget: unknown): string[] => [
  ...(thinking ? [ANTHROPIC_THINKING_BINDING_BETA] : []),
  ...(taskBudget ? [ANTHROPIC_TASK_BUDGET_BETA] : []),
];

export const ANTHROPIC_ADAPTIVE_THINKING = Object.freeze({
  type: 'adaptive',
  block_binding: Object.freeze({ prefix_mismatch_behavior: 'drop_block' }),
} as const);

/** Whether Anthropic rejected compilation of a strict tool schema. */
export function anthropicStrictSchemaRefused(message: string): boolean {
  return /compiled grammar is too large|reduce the number of strict tools/i.test(message);
}
