/**
 * Pure compilation boundary for one provider-neutral model call. An instruction plan is a readonly
 * delivery artifact derived from the current runtime frame. It owns no policy: prompt builders own
 * instruction text, `toolPolicy` tool visibility, Zod schemas structured shapes, session/engine
 * objects state. The compiler joins those authorities, enforces cross-cutting BB/CT/classification
 * invariants and gives model ports one observable call contract. It freezes its envelope and copied
 * arrays; authoritative schema and read-only registry references stay shared, not deep-cloned.
 */
import type {
  CompleteTextInput,
  GenerateStructuredInput,
  ModelPort,
  InstructionContext,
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
  readonly classification?: 'business' | 'technical' | 'both';
  /** YAML keys returned by the same stage render that produced the prompt. */
  readonly templateKeys?: readonly string[];
  /** Memory/context blocks measured non-empty by the assembler for this call. */
  readonly memorySections?: readonly string[];
}

/**
 * Mission/runtime facts from which observable plan metadata is derived. A discriminated union on
 * `analysisMode` (with `classification` on {@link InstructionFactsShared}) so the BB-forbids /
 * CT-requires `targetColumns` invariant is a compile error, not a runtime throw: BB (and the
 * mode-absent discovery/entry shape) cannot carry `targetColumns`, CT must.
 */
export type InstructionPlanFacts =
  /** Whole-object (BB) exploration — never carries named target columns. */
  | (InstructionFactsShared & { readonly analysisMode: 'bb'; readonly targetColumns?: never })
  /** Column-trace (CT) exploration — always carries at least one locked target column. */
  | (InstructionFactsShared & { readonly analysisMode: 'ct'; readonly targetColumns: readonly [string, ...string[]] })
  /** Mode-agnostic calls (entry detection, discovery, compose) — no mode, no targets. */
  | (InstructionFactsShared & { readonly analysisMode?: undefined; readonly targetColumns?: never });

/** Provenance shared by both BB and CT members of an exploration-scoped facts value. */
interface ExplorationFactsShared {
  readonly classification?: ClassificationValue;
  readonly templateKeys?: readonly string[];
  readonly memorySections?: readonly string[];
}

/**
 * Builds the mode-correct {@link InstructionPlanFacts} member for an exploration-scoped call, so no
 * call site restates the `analysisMode === 'ct' ? {…targetColumns} : {…}` branch.
 *
 * @param analysisMode - Approved mode for this call (from the engine or the gate decision).
 * @param targetColumns - Locked CT targets; required non-empty for `ct`, ignored for BB.
 * @param shared - Classification / YAML / memory provenance common to both modes.
 */
export function explorationFacts(
  analysisMode: 'bb' | 'ct',
  targetColumns: readonly string[] | undefined,
  shared: ExplorationFactsShared,
): InstructionPlanFacts {
  if (analysisMode === 'ct') {
    if (!targetColumns?.length) throw new Error('InstructionPlan: CT requires at least one target column.');
    return { analysisMode: 'ct', targetColumns: targetColumns as readonly [string, ...string[]], ...shared };
  }
  return { analysisMode: 'bb', ...shared };
}

/** Couples a structured schema with the stable identity emitted to traces. */
interface StructuredContract<T> {
  /** Stable trace/debug identity for the schema. */
  readonly id: string;
  /** Zod boundary shipped to the selected model port. */
  readonly schema: GenerateStructuredInput<T>['schema'];
}

type StructuredPlanDraft<T> = Omit<GenerateStructuredInput<T>, 'phase' | 'instructionContext' | 'schema'> & {
  readonly kind: 'structured';
  readonly phase: InstructionPhase;
  readonly contract: StructuredContract<T>;
  readonly facts?: InstructionPlanFacts;
};

interface ConversePlanInput {
  readonly messages: ModelMessage[];
  readonly system?: string;
  readonly registry: IToolRegistry;
  readonly sink: TurnEventSink;
  readonly callContext?: Omit<ToolCallContext, 'servedSchema'>;
  readonly signal?: AbortSignal;
  readonly controls?: readonly ToolControl['kind'][];
  readonly isPhaseComplete?: () => boolean;
  readonly toolChoice?: ModelToolChoice;
  readonly requiredTerminalTool?: string;
  /** The tools whose accepted call ends the stage's step, from the tool policy. */
  readonly stepEndingTools: ReadonlySet<string>;
  readonly onToolResult?: (toolName: string, input: unknown, isError: boolean, rejection: ToolRejection | null) => void;
  readonly proseGate?: 'buffer-until-tool';
  readonly phase: InstructionPhase;
  readonly instructionContext: InstructionContext;
}

/** Compiler-ready instruction plan for a converse-mode turn. */
export type ConversePlanDraft = Omit<ConversePlanInput, 'phase' | 'instructionContext' | 'stepEndingTools'> & {
  readonly kind: 'converse';
  readonly stage: LmStage;
  readonly registry: IToolRegistry;
  readonly facts?: InstructionPlanFacts;
  /** Phase-derived provider schema replacements; dispatch still uses the canonical registry. */
  readonly toolSchemaOverrides?: ReadonlyMap<string, z.ZodType>;
  /** Whether the next `submit_findings` is fresh (no held draft); read live. */
  readonly freshSubmission?: () => boolean;
  /**
   * The fields a held draft of the focus failed, which a retry must send; `null` without one; read
   * live.
   */
  readonly heldFailed?: () => readonly string[] | null;
  /** The CT hop's tracked-column facts narrowing the served `column_flow`; read live. */
  readonly hopColumns?: () => SubmitFindingsHopColumns;
  readonly outputDefinitions?: OutputDefinitions;
};

type TextPlanDraft = Omit<CompleteTextInput, 'phase' | 'instructionContext'> & {
  readonly kind: 'text';
  readonly phase: InstructionPhase;
  readonly facts?: InstructionPlanFacts;
};

/** Inputs accepted by {@link compileInstructionPlan}. */
export type InstructionPlanDraft<T = unknown> = StructuredPlanDraft<T> | ConversePlanDraft | TextPlanDraft;

/** Readonly structured-output model call with a frozen top-level envelope. */
export interface StructuredInstructionPlan<T> {
  /** Selects the model port's forced structured-output operation. */
  readonly kind: 'structured';
  /** Observable derivation metadata attached to lifecycle evidence. */
  readonly context: InstructionContext;
  /** Runtime projection from which this call was derived. */
  readonly frame: RuntimeFrame;
  /** Fully compiled provider-neutral structured-output input. */
  readonly input: GenerateStructuredInput<T>;
}

/** Readonly single-generation tool call with a frozen top-level envelope. */
export interface ConverseInstructionPlan {
  /** Stable observable discriminant for a tool-capable model generation. */
  readonly kind: 'converse';
  /** Observable derivation metadata attached to lifecycle evidence. */
  readonly context: InstructionContext;
  /** Runtime projection from which this call was derived. */
  readonly frame: RuntimeFrame;
  /** Fully compiled input with its phase-filtered provider-neutral JSON-text registry. */
  readonly input: ConversePlanInput;
}

/** Readonly internal text-completion model call with a frozen top-level envelope. */
export interface TextInstructionPlan {
  /** Selects the model port's internal no-tool text operation. */
  readonly kind: 'text';
  /** Observable derivation metadata attached to lifecycle evidence. */
  readonly context: InstructionContext;
  /** Runtime projection from which this call was derived. */
  readonly frame: RuntimeFrame;
  /** Fully compiled provider-neutral text-completion input. */
  readonly input: CompleteTextInput;
}

/** Provider-neutral call contract produced for exactly one model generation. */
export type InstructionPlan<T = unknown> =
  | StructuredInstructionPlan<T>
  | ConverseInstructionPlan
  | TextInstructionPlan;

/** Ephemeral runtime projection used to derive one provider call. */
interface RuntimeFrame {
  /** Model-call phase selected by LangGraph. */
  readonly phase: InstructionPhase;
  /** Approved mission facts relevant to this call. */
  readonly facts?: InstructionPlanFacts;
  /** Tool-policy stage for a tool-capable call. */
  readonly stage?: LmStage;
  /** Structured schema identity for a structured call. */
  readonly schemaId?: string;
}

function phaseOf(stage: LmStage): InstructionPhase {
  return stage.kind;
}

function freezeStrings(values: readonly string[] | undefined): readonly string[] {
  return Object.freeze([...(values ?? [])]);
}

function freezeFacts(facts: InstructionPlanFacts | undefined): InstructionPlanFacts | undefined {
  if (!facts) return undefined;
  const shared = {
    ...(facts.classification ? { classification: facts.classification } : {}),
    templateKeys: freezeStrings(facts.templateKeys),
    memorySections: freezeStrings(facts.memorySections),
  };
  if (facts.analysisMode === 'ct') {
    return Object.freeze({ ...shared, analysisMode: 'ct', targetColumns: freezeStrings(facts.targetColumns) as readonly [string, ...string[]] });
  }
  if (facts.analysisMode === 'bb') return Object.freeze({ ...shared, analysisMode: 'bb' });
  return Object.freeze(shared);
}

function buildContext(
  kind: InstructionContext['kind'],
  phase: InstructionPhase,
  facts: InstructionPlanFacts | undefined,
  toolNames: readonly string[],
  schemaId?: string,
): InstructionContext {
  const analysisMode = facts?.analysisMode;
  const targets = facts?.analysisMode === 'ct' ? facts.targetColumns : undefined;
  if ((phase === 'active' || phase === 'synthesis') && !facts?.classification) {
    throw new Error(`InstructionPlan: ${phase} requires a locked classification.`);
  }
  if ((phase === 'active' || phase === 'synthesis') && !analysisMode) {
    throw new Error(`InstructionPlan: ${phase} requires an approved analysis mode.`);
  }

  const context: InstructionContext = {
    kind,
    ...(analysisMode ? { analysisMode } : {}),
    ...(facts?.classification ? { classification: facts.classification } : {}),
    ...(targets ? { targetColumns: freezeStrings(targets) } : {}),
    templateKeys: freezeStrings(facts?.templateKeys),
    memorySections: freezeStrings(facts?.memorySections),
    toolNames: freezeStrings(toolNames),
    ...(schemaId ? { schemaId } : {}),
  };
  return Object.freeze(context);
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

export function compileInstructionPlan<T>(draft: StructuredPlanDraft<T>): StructuredInstructionPlan<T>;
export function compileInstructionPlan(draft: ConversePlanDraft): ConverseInstructionPlan;
export function compileInstructionPlan(draft: TextPlanDraft): TextInstructionPlan;
/** Compiles the plan, keeping result types; `draft` holds the active node's trusted call data. */
export function compileInstructionPlan<T>(draft: InstructionPlanDraft<T>): InstructionPlan<T> {
  if (draft.kind === 'structured') {
    const { kind: _kind, phase, contract, facts, ...input } = draft;
    const frozenFacts = freezeFacts(facts);
    const frame: RuntimeFrame = Object.freeze({ phase, facts: frozenFacts, schemaId: contract.id });
    const context = buildContext('structured', phase, frozenFacts, [], contract.id);
    return Object.freeze({
      kind: 'structured',
      context,
      frame,
      input: Object.freeze({ ...input, messages: Object.freeze([...input.messages]) as unknown as ModelMessage[], schema: contract.schema, phase, instructionContext: context }),
    });
  }
  if (draft.kind === 'text') {
    const { kind: _kind, phase, facts, ...input } = draft;
    const frozenFacts = freezeFacts(facts);
    const frame: RuntimeFrame = Object.freeze({ phase, facts: frozenFacts });
    const context = buildContext('text', phase, frozenFacts, []);
    return Object.freeze({
      kind: 'text',
      context,
      frame,
      input: Object.freeze({ ...input, messages: Object.freeze([...input.messages]), phase, instructionContext: context }),
    });
  }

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
  const phase = phaseOf(stage);
  const frozenFacts = freezeFacts(facts);
  const frame: RuntimeFrame = Object.freeze({ phase, stage, facts: frozenFacts });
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
  const context = buildContext('converse', phase, frozenFacts, toolNames);
  const ending = getStepEndingLmToolNames(stage.kind);
  const stepEndingTools = new Set(toolNames.filter(name => ending.has(name)));
  return Object.freeze({
    kind: 'converse',
    context,
    frame,
    input: Object.freeze({ ...input, messages: Object.freeze([...input.messages]) as unknown as ModelMessage[], phase, registry, instructionContext: context, stepEndingTools }),
  });
}

type InstructionPlanExecutor = Pick<ModelPort, 'generateStructured' | 'completeText'>;

/** Runs a structured plan on the model port; resolves to the validated output. */
export function executeInstructionPlan<T>(model: InstructionPlanExecutor, plan: StructuredInstructionPlan<T>): Promise<T>;
/** Runs a text plan on the model port; resolves to the trimmed provider text. */
export function executeInstructionPlan(model: InstructionPlanExecutor, plan: TextInstructionPlan): Promise<string>;
/** Forwards one compiled plan to the provider-neutral port; the result shape follows the plan. */
export function executeInstructionPlan<T>(
  model: InstructionPlanExecutor,
  plan: StructuredInstructionPlan<T> | TextInstructionPlan,
): Promise<T | string> {
  switch (plan.kind) {
    case 'structured':
      return model.generateStructured(plan.input);
    case 'text':
      return model.completeText(plan.input);
  }
}
