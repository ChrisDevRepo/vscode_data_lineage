/**
 * Pure compilation boundary for one provider-neutral model call. A plan is a readonly artifact
 * derived from the stage inputs and owns no policy: prompt builders own instruction text,
 * `toolPolicy` owns tool visibility, Zod schemas own structured shapes, and session/engine objects
 * own state. The compiler enforces the cross-cutting BB/CT/classification invariants and freezes
 * its envelope and copied arrays; schema and registry references stay shared, not deep-cloned.
 */
import type {
  ModelToolChoice,
} from '../model/modelPort';
import type { ModelMessage } from '../model/modelPort';
import type { ToolRejection } from '../support/toolErrorEnvelope';
import type { z } from 'zod';
import type { OutputDefinitions } from '../prompting/outputDefinitions';
import type { ClassificationValue } from '../session/classification';
import type { TurnEventSink } from '../runtime/turnEventSink';
import {
  filterRegistry,
  overrideRegistrySchemas,
  resolveRegistrySchemas,
  type IToolRegistry,
  type ToolCallContext,
  type ToolControl,
} from '../tools/registry';
import { getAllowedLmToolNames, getStepEndingLmToolNames, type LmStage } from '../tools/toolPolicy';
import {
  presentResultSchemaForPhase,
  submitFindingsSchemaForMode,
  type SubmitFindingsHopColumns,
} from '../tools/toolSchemas';

/** Model-call phase labels emitted by the production LangGraph runtime. */
export type InstructionPhase =
  | 'detect_entry'
  | 'discover'
  | 'sm_entry'
  | 'active'
  | 'compose'
  | 'synthesis'
  | 'completed';

/** Facts shared by every {@link InstructionPlanFacts} member regardless of analysis mode. */
interface InstructionFactsShared {
  /** Gate-locked output classification for active and synthesis calls. */
  readonly classification?: ClassificationValue;
}

/**
 * Mission/runtime facts from which plan metadata is derived. A discriminated union on
 * `analysisMode` makes the BB-forbids / CT-requires `targetColumns` invariant a compile error.
 */
export type InstructionPlanFacts =
  /** Whole-object (BB) exploration — never carries named target columns. */
  | (InstructionFactsShared & { readonly analysisMode: 'bb'; readonly targetColumns?: never })
  /** Column-trace (CT) exploration — always carries at least one locked target column. */
  | (InstructionFactsShared & { readonly analysisMode: 'ct'; readonly targetColumns: readonly [string, ...string[]] })
  /** Mode-agnostic calls (entry detection, discovery, compose) — no mode, no targets. */
  | (InstructionFactsShared & { readonly analysisMode?: undefined; readonly targetColumns?: never });

/**
 * Builds the mode-correct facts member for an exploration-scoped call, so no call site restates
 * the CT/BB branch. CT throws without at least one target column; BB ignores `targetColumns`.
 */
export function explorationFacts(
  analysisMode: 'bb' | 'ct',
  targetColumns: readonly string[] | undefined,
  shared: InstructionFactsShared = {},
): InstructionPlanFacts {
  if (analysisMode === 'ct') {
    if (!targetColumns?.length) throw new Error('InstructionPlan: CT requires at least one target column.');
    return { analysisMode: 'ct', targetColumns: targetColumns as readonly [string, ...string[]], ...shared };
  }
  return { analysisMode: 'bb', ...shared };
}

interface ConversePlanInput {
  readonly messages: readonly ModelMessage[];
  readonly system?: string;
  readonly registry: IToolRegistry;
  readonly sink: TurnEventSink;
  readonly callContext?: Omit<ToolCallContext, 'servedSchema'>;
  readonly signal?: AbortSignal;
  readonly controls?: readonly ToolControl['kind'][];
  readonly isPhaseComplete?: () => boolean;
  readonly toolChoice?: ModelToolChoice;
  readonly requiredTerminalTool?: string;
  readonly textIsAnswer?: boolean;
  /** The tools whose accepted call ends the stage's step, from the tool policy. */
  readonly stepEndingTools: ReadonlySet<string>;
  readonly onToolResult?: (toolName: string, input: unknown, isError: boolean, rejection: ToolRejection | null) => void;
  readonly phase: InstructionPhase;
}

/** Compiler-ready instruction plan for a converse-mode turn. */
export type ConversePlanDraft = Omit<ConversePlanInput, 'phase' | 'stepEndingTools'> & {
  readonly kind: 'converse';
  readonly stage: LmStage;
  readonly registry: IToolRegistry;
  readonly facts?: InstructionPlanFacts;
  /** Phase-derived provider schema replacements; dispatch still uses the canonical registry. */
  readonly toolSchemaOverrides?: ReadonlyMap<string, z.ZodType>;
  /** Whether the next `submit_findings` is fresh (no held draft); read live. */
  readonly freshSubmission?: () => boolean;
  /** Fields the focus's held draft failed (a retry must send them); `null` without one. */
  readonly heldFailed?: () => readonly string[] | null;
  /** The CT hop's tracked-column facts narrowing the served `column_flow`; read live. */
  readonly hopColumns?: () => SubmitFindingsHopColumns;
  readonly outputDefinitions?: OutputDefinitions;
};

/** Readonly single-generation tool call with a frozen top-level envelope. */
export interface ConverseInstructionPlan {
  /** Stable observable discriminant for a tool-capable model generation. */
  readonly kind: 'converse';
  /** Fully compiled input with its phase-filtered provider-neutral JSON-text registry. */
  readonly input: ConversePlanInput;
}

function validateFacts(phase: InstructionPhase, facts?: InstructionPlanFacts): void {
  if ((phase === 'active' || phase === 'synthesis') && !facts?.classification) {
    throw new Error(`InstructionPlan: ${phase} requires a locked classification.`);
  }
  if ((phase === 'active' || phase === 'synthesis') && !facts?.analysisMode) {
    throw new Error(`InstructionPlan: ${phase} requires an approved analysis mode.`);
  }
}

/** The part of a converse draft that decides which tools a stage serves and with which schemas. */
type ServedRegistryDraft = Pick<ConversePlanDraft,
  | 'stage' | 'registry' | 'facts' | 'toolSchemaOverrides'
  | 'freshSubmission' | 'heldFailed' | 'hopColumns' | 'outputDefinitions'>;

/**
 * The registry a stage serves: its policy tools, each with the schema variant the stage binds (the
 * live resolvers read at each provider step). The one source of the served tool set and schemas.
 */
function servedStageRegistry(draft: ServedRegistryDraft): IToolRegistry {
  const {
    stage,
    registry: sourceRegistry,
    toolSchemaOverrides,
    freshSubmission,
    heldFailed,
    hopColumns,
  } = draft;
  const classification = draft.facts?.classification;
  const allowed = getAllowedLmToolNames(stage);
  const filteredRegistry = filterRegistry(sourceRegistry, allowed);
  const schemaOverrides = new Map(toolSchemaOverrides ?? []);
  const liveResolvers = new Map<string, () => z.ZodType>();
  if (stage.kind === 'active') {
    const submitMode = stage.mode === 'sm_ct' ? 'ct' : 'bb';
    liveResolvers.set(
      'lineage_submit_findings',
      () => submitFindingsSchemaForMode(
        submitMode, classification, freshSubmission?.() ?? true, hopColumns?.(),
        heldFailed?.() ?? null, draft.outputDefinitions,
      ),
    );
  }
  if (stage.kind === 'synthesis') schemaOverrides.set('lineage_present_result', presentResultSchemaForPhase(stage.kind));
  let registry = schemaOverrides.size
    ? overrideRegistrySchemas(filteredRegistry, schemaOverrides)
    : filteredRegistry;
  if (liveResolvers.size) registry = resolveRegistrySchemas(registry, liveResolvers);
  return registry;
}

/** Bind the stage's tools and validate its locked exploration inputs before a model call. */
export function compileInstructionPlan(draft: ConversePlanDraft): ConverseInstructionPlan {
  const {
    kind: _kind,
    stage,
    registry: _sourceRegistry,
    facts,
    toolSchemaOverrides: _toolSchemaOverrides,
    freshSubmission: _freshSubmission,
    heldFailed: _heldFailed,
    hopColumns: _hopColumns,
    outputDefinitions: _outputDefinitions,
    ...input
  } = draft;
  const phase = stage.kind;

  if (stage.kind === 'active') {
    const stageMode = stage.mode === 'sm_ct' ? 'ct' : 'bb';
    if (facts?.analysisMode !== stageMode) {
      throw new Error(`InstructionPlan: active stage mode ${stageMode} does not match the approved analysis mode.`);
    }
  }
  const registry = servedStageRegistry(draft);
  const toolNames = registry.getTools().map(tool => tool.name);
  if (input.requiredTerminalTool && !registry.has(input.requiredTerminalTool)) {
    throw new Error(`InstructionPlan: required terminal tool ${input.requiredTerminalTool} is not available in ${phase}.`);
  }
  validateFacts(phase, facts);
  const ending = getStepEndingLmToolNames(stage.kind);
  const stepEndingTools = new Set(toolNames.filter(name => ending.has(name)));
  return Object.freeze({
    kind: 'converse',
    input: Object.freeze({ ...input, messages: Object.freeze([...input.messages]), phase, registry, stepEndingTools }),
  });
}
