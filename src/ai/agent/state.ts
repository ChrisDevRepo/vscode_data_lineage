import { Annotation, messagesStateReducer } from '@langchain/langgraph';
import type { ModelMessage } from '../model/modelPort';
import { z } from 'zod';
import { AiGateRefineSchema, type AiGateRefine } from '../../engine/shared/bridgeContract';
import { ColumnIdentifierSchema, StartObjectSpansSchema } from '../tools/toolSchemas';
import { rowIssue } from '../support/toolErrorEnvelope';
import type { TurnResultStatus } from '../runtime/turnEventSink';
import type { StagePromptContext } from '../prompting/hostPrompts';
import type { AiSession } from '../session/session';
import type { PendingGate } from '../session/sessionPhase';
import type { EntryTask } from '../tools/registry';
import type { ToolPhaseAttemptState } from './toolAttempt';
import type { TurnStop } from '../support/text';

/**
 * Explicit entry route chosen before phase execution starts: an AI-owned semantic verdict.
 * Execution triggers such as `/trace` are represented separately so identical visual wording
 * cannot blur the requested execution mode.
 */
export type AgentEntryRoute = 'column_trace' | 'visual_render' | 'discovery';

/** Explicit request from a discovery follow-up button. */
export type DiscoveryFollowupTrigger = 'run_trace' | 'show_graph_preview';

/** Source of execution routing, independent of natural-language intent. */
export type AgentExecutionTrigger =
  | DiscoveryFollowupTrigger | 'free_text' | 'slash_trace' | 'discovery_budget';

/**
 * Structured output for the narrow entry-detector model call. `visual_render` identifies explicit
 * visual intent but is not an execution trigger: it enters discovery like `discovery`; only an
 * explicit trigger grants a different route.
 */
export const EntryDetectionSchema = z.object({
  entry: z.enum(['column_trace', 'visual_render', 'discovery'])
    .describe(
      'column_trace: the user explicitly asks to trace, follow or walk named columns as a new lineage request. '
      + 'visual_render: the user explicitly asks to render, draw, preview or open a graph, diagram or panel. '
      + 'discovery: every other request, including a follow-up that mentions a column already named, '
      + 'a question about what is on screen, or a bare "trace"/"explore" with no column.',
    ),
  targetColumns: z.array(ColumnIdentifierSchema).nullable()
    .describe('Explicit user-named columns for column_trace; null for discovery or visual_render.'),
  startObjectSpans: StartObjectSpansSchema,
}).strict().superRefine((value, ctx) => {
  if (value.entry === 'column_trace' && (!value.targetColumns || value.targetColumns.length === 0)) {
    ctx.addIssue(rowIssue('invalid', 'entry_ct_columns', ['targetColumns']));
  }
  if (value.entry !== 'column_trace' && value.targetColumns != null) {
    ctx.addIssue(rowIssue('invalid', 'entry_other_columns', ['targetColumns']));
  }
});
/**
 * User's response to a LangGraph consent interrupt. `hold` ends the turn with the reviewed proposal
 * intact so the chat input is free for a scope change; the next user prompt supplies the
 * instruction a same-turn `refine` would have carried.
 */
export type GateDecision =
  | { kind: 'approve' }
  | { kind: 'refine'; refine: AiGateRefine }
  | { kind: 'hold' }
  | { kind: 'cancel' };

/** Runtime validation for values supplied through `Command({ resume })`. */
export const GateDecisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve') }).strict(),
  z.object({ kind: z.literal('refine'), refine: AiGateRefineSchema }).strict(),
  z.object({ kind: z.literal('hold') }).strict(),
  z.object({ kind: z.literal('cancel') }).strict(),
]);

/**
 * Structured reading of one typed chat reply while an approval gate is pending. The model, never a
 * keyword match, decides what the free text asks of the pending proposal; the verbatim text then
 * rides the decision as the refinement instruction.
 */
export const GateReplySchema = z.object({
  action: z.enum(['approve', 'change', 'cancel', 'other'])
    .describe('What the typed reply asks of the pending exploration proposal.'),
}).strict();

/** Lifecycle marker for the production LangGraph runtime. */
type AgentGraphPhase =
  | 'init'
  | 'detect_entry'
  | 'discover'
  | 'sm_entry'
  | 'gate'
  | 'gate_refine'
  | 'gate_approve'
  | 'gate_cancel'
  | 'active_coordinator'
  | 'active_worker'
  | 'synthesis'
  | 'follow_up'
  | 'done';

const lastValue = <T>(_current: T, next: T): T => next;

/**
 * Production host-agent graph state. Runtime handles (model port, registry, event sink, session)
 * live in graph-node closures. Only segmented turns save a session at safe interrupts.
 */
export const AgentState = Annotation.Root({
  handoff: Annotation<ReturnType<AiSession['turnCheckpoint']> | null>({ reducer: lastValue, default: () => null }),
  prompt: Annotation<string>({ reducer: lastValue, default: () => '' }),
  ctx: Annotation<StagePromptContext | null>({ reducer: lastValue, default: () => null }),
  messages: Annotation<ModelMessage[]>({ reducer: messagesStateReducer, default: () => [] }),
  entry: Annotation<AgentEntryRoute | null>({ reducer: lastValue, default: () => null }),
  executionTrigger: Annotation<AgentExecutionTrigger>({ reducer: lastValue, default: () => 'free_text' }),
  targetColumns: Annotation<string[] | null>({ reducer: lastValue, default: () => null }),
  /** Canonical origin resolved before exploration entry, or null if unresolved. */
  resolvedOrigin: Annotation<string | null>({ reducer: lastValue, default: () => null }),
  /** Origin and goal a completed follow-up handed to `sm_entry`; `null` on every other route. */
  entryTask: Annotation<EntryTask | null>({ reducer: lastValue, default: () => null }),
  gate: Annotation<PendingGate | null>({ reducer: lastValue, default: () => null }),
  gateDecision: Annotation<GateDecision | null>({ reducer: lastValue, default: () => null }),
  activeHopCount: Annotation<number>({ reducer: lastValue, default: () => 0 }),
  phase: Annotation<AgentGraphPhase>({ reducer: lastValue, default: () => 'init' }),
  outcome: Annotation<TurnResultStatus | null>({ reducer: lastValue, default: () => null }),
  error: Annotation<TurnStop | null>({ reducer: lastValue, default: () => null }),
  activeStop: Annotation<string | null>({ reducer: lastValue, default: () => null }),
  /** Compact phase-local observations and cumulative budgets for graph-owned model attempts. */
  toolAttempt: Annotation<ToolPhaseAttemptState | null>({ reducer: lastValue, default: () => null }),
});

/** Readonly state projection for the agent graph. */
export type AgentStateType = typeof AgentState.State;
/** Writable state update for the agent graph. */
export type AgentStateUpdate = typeof AgentState.Update;
