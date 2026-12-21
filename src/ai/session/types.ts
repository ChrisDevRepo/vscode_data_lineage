import type { OutputDefinitions } from '../prompting/outputDefinitions';
import type { ColumnEdge } from '../sm/smTypes';
import type { SmNodeState, SmState } from '../sm/navigationSnapshotSchema';
import type { AIViewMetadata } from '../../engine/projectStore';

/** Bounded walk captured by `lineage_get_scope_bundle` for one host turn. */
export interface DiscoveryScopeArtifact {
  /** `currentRoundId` of the capturing turn; tells this walk apart from an earlier one. */
  readonly roundId: number;
  /** Canonical id of the node the BFS walked from. */
  readonly origin: string;
  /** Ids of every node in the scope, origin included. */
  readonly nodeIds: readonly string[];
  /** Tuple representation of the scope's edges: [sourceNodeId, targetNodeId, edgeType]. */
  readonly edges: readonly [string, string, string][];
}

/** Validated presentation committed by SM synthesis. */
export interface PresentationArtifact {
  readonly name: string;
  /** Canonical node ids rendered in the view. */
  readonly nodeIds: readonly string[];
  /** Validated AI view metadata; `summary` and `description` are always present. */
  readonly aiMetadata: AIViewMetadata & { readonly summary: string; readonly description: string };
  /**
   * Committed section labels and linked node ids (no bodies), for follow-up and bookmark recall.
   */
  readonly sections?: ReadonlyArray<{ readonly label: string; readonly node_ids: readonly string[] }>;
  readonly runId?: string;
  /** Serialized engine state captured at present time; absent when no engine was live. */
  readonly checkpoint?: SmState;
}

/**
 * Grounded findings of an AI session, serialized for visualization. Filled by `ColumnTrace` or
 * `Blackboard` modes and consumed by `present_result` synthesis.
 */
export interface ResultGraph {
  nodeIds: string[];
  /** Tuple representation of edges: [sourceNodeId, targetNodeId, edgeType]. */
  edges: [string, string, string][];
  /** The exploration mode and origin context that generated this graph. */
  source: string;
  /** The starting node ID of the exploration; used for topological sorting. */
  originNodeId?: string;
  /** AI-authored node captions from the latest `present_result.notes[]`. */
  notes?: Array<{ nodeId: string; summary: string }>;
  /** AI-suggested grouping of nodes into narrative sections. */
  suggested_sections?: Array<{ label: string; node_ids: string[] }>;
  /** Engine-owned lifecycle state for nodes; detail slots are content only. */
  node_states?: SmNodeState[];
  /** Engine-assembled markdown body of `present_result` (engine output, not AI input). */
  description?: string;
  /** AI-supplied one-line digest from `present_result.input.summary`. */
  summary?: string;
  /** AI-supplied document heading from `present_result.input.title`. */
  title?: string;
  /** AI-supplied context paragraph from `present_result.input.intro`. */
  intro?: string;
  /** AI-supplied closing note from `present_result.input.closing`. */
  closing?: string;
  /**
   * AI-supplied sections from `present_result.input.sections[]`, evidence references expanded. Ids
   * number the captured archive in slot order, so a later capture can renumber them before an
   * amendment retains the section.
   */
  sections?: Array<{ label: string; node_ids?: string[]; text?: string }>;
  /**
   * The `explorationRunId` that authored {@link sections}; separates them from older runs.
   */
  sectionsRunId?: string;
  /** Column lineage chain from a CT session. */
  columnAspect?: { edges: ColumnEdge[] };
}

/**
 * Schema version of the AI output-templates contract (`aiOutputTemplates.yaml`). A custom overlay
 * (`ai.outputTemplateFile`) is honoured only on an equal version. Bump only when a field is
 * removed, renamed or retyped; adding or removing a template key never bumps. On mismatch the
 * overlay is skipped with an Output-channel warning; there is no migration code.
 */
export const AI_TEMPLATE_SCHEMA_VERSION = 3;

/**
 * Markdown-formatted instructions for AI report generation, loaded from
 * `assets/aiOutputTemplates.yaml` at activation.
 */
export interface AiOutputTemplates {
  /** Discovery-phase chat output: tunes answer length, citation, format; NOT a capture template. */
  discovery_chat: string;
  summary: string;
  /** Instructions for the document heading rendered as `# …` above sections. */
  title: string;
  /** Instructions for the 2-4 sentence intro paragraph before the sections. */
  intro: string;
  /** Instructions for the 1-2 sentence closing rendered after the sections. */
  closing: string;
  highlights: string;
  notes: string;
  /**
   * Business-angle capture rules, fired at ACTIVE phase per hop for the `angle: 'business'`
   * section. Lifted verbatim into a peer `present_result.sections[]` entry at synthesis.
   */
  business_capture: string;
  /**
   * Technical-angle capture rules, fired at ACTIVE phase per hop for the section submitted with
   * `angle: 'technical'`. Lifted verbatim at synthesis.
   */
  technical_capture: string;
  /**
   * The ⚠️ structural-callout contract, fired at ACTIVE phase on every bodied focus, beside the
   * capture recipes. One home for the exposure classes and the one-line form both angles cite.
   */
  structural_callouts: string;
  /**
   * Coverage shared by every fired capture recipe, served once per bodied hop, so `both` does not
   * repeat it per angle.
   */
  shared_capture: string;
  /**
   * Cross-section depth floor at SYNTHESIS: conditional rendering directives (column-rename tables,
   * LaTeX formulas, code-fenced source guards, numbered state transitions), lifted across sections
   * when the capture material supports them.
   */
  general: string;
  /**
   * Big-picture ETL closing pattern at SYNTHESIS, TECHNICAL angle only: when all bodied procedures
   * share a load shape, name it once in the closing note. Gated to `technical` and `both`.
   */
  loading_pattern: string;
  /**
   * Column Trace capture rules, fired at ACTIVE phase when CT mode is on (`targetColumns` set):
   * per-hop instructions for filling the `column_flow` provenance record.
   */
  column_trace_capture: string;
}

/** Capture angle whose recipe declares `sections` labels. */
export type AiSectionAngle = 'business' | 'technical';

/**
 * Template key whose recipe declares the section labels of each {@link AiSectionAngle}. Its
 * `sections` field is the single home of those labels; synthesis serves the active angle's list.
 */
export const AI_SECTION_KEY_BY_ANGLE: Readonly<Record<AiSectionAngle, 'business_capture' | 'technical_capture'>> = {
  business: 'business_capture',
  technical: 'technical_capture',
};

/** Ordered section labels per capture angle, from the recipes' optional `sections` field. */
export type AiOutputSections = Readonly<Partial<Record<AiSectionAngle, readonly string[]>>>;

/** No declared section labels: a synthesis template carrying the placeholder gets an empty list. */
export const EMPTY_AI_SECTIONS: AiOutputSections = {};

/** Placeholder in the `general` instruction replaced at synthesis by the active angle's labels. */
export const SECTIONS_PLACEHOLDER = '{{sections}}';

/** Loader result: the instruction strings plus the section labels declared beside them. */
export interface AiOutputTemplateSet {
  readonly templates: Readonly<AiOutputTemplates>;
  readonly definitions: OutputDefinitions;
  /** Section labels per capture angle. */
  readonly sections: AiOutputSections;
}

/** Empty default for AI output templates, so a failed or late load cannot break runtime. */
export const EMPTY_AI_TEMPLATES: AiOutputTemplates = {
  discovery_chat: '',
  summary: '',
  title: '',
  intro: '',
  closing: '',
  highlights: '',
  notes: '',
  business_capture: '',
  technical_capture: '',
  structural_callouts: '',
  shared_capture: '',
  general: '',
  loading_pattern: '',
  column_trace_capture: '',
};
