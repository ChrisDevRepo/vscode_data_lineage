/**
 * Canonical tool-by-stage policy shared by provider projection and runtime authorization (tool
 * names without the `lineage_` prefix):
 * - `discover`: get_context, get_screen_state, search_objects, get_scope_bundle, search_ddl,
 *   get_object_detail, detect_graph_patterns, get_trace, and get_path. A turn serves the
 *   preview tool only for the `visual_render` entry (the graph's `preview` flag); outside a turn
 *   it is served.
 * - `sm_entry`: get_screen_state, search_objects, get_object_detail (resolves all columns for a CT
 *   start), start_exploration (resolves the origin and opens the consent gate).
 * - `active`: submit_findings and get_neighbor_columns in both modes.
 * - `synthesis`: present_result.
 * - `completed`: present_result, start_exploration (a hand-off of origin and goal to `sm_entry`,
 *   served in its lean form), and every discovery read tool (no graph preview: `present_result`
 *   owns the rendered graph).
 *
 * SM keeps `present_result` synthesis-only because the agenda drains across many hops.
 */

/** Mode variant of the ACTIVE phase. */
export type ActiveMode = 'sm_bb' | 'sm_ct';

/** Stage descriptor for {@link getAllowedLmToolNames}; `active` requires `mode` at compile time. */
export type LmStage =
  /** Idle / ad-hoc question answering. No state machine active. */
  | { kind: 'discover'; preview?: boolean }
  /**
   * SM entry: resolve the origin and open the consent gate (`get_screen_state`, `search_objects`,
   * `get_object_detail`, `start_exploration`).
   */
  | { kind: 'sm_entry' }
  /** Hop loop. `mode` selects the findings schema on the shared command set. */
  | { kind: 'active'; mode: ActiveMode; canPruneCurrent?: boolean }
  /** Post-agenda-drain report authoring. */
  | { kind: 'synthesis' }
  /** Post-synthesis follow-up: graph and text edits, or a hand-off to SM entry. */
  | { kind: 'completed' };

/** Tools visible when the session is idle or answering ad-hoc questions. */
const DISCOVERY_TOOLS: readonly string[] = [
  'lineage_get_context',
  'lineage_get_screen_state',
  'lineage_search_objects',
  'lineage_get_scope_bundle',
  'lineage_search_ddl',
  'lineage_get_object_detail',
  'lineage_detect_graph_patterns',
  'lineage_get_trace',
  'lineage_get_path',
];

/**
 * Tools visible while resolving the SM origin and opening the consent gate; the screen card
 * resolves an origin the user called "this trace". `get_object_detail` is included so the CT
 * missing-columns rejection's hint ("read them with `lineage_get_object_detail`") names a tool
 * callable at this stage, letting the model resolve "all columns" for a CT start instead of
 * abandoning the trace.
 */
const SM_ENTRY_TOOLS: readonly string[] = [
  'lineage_get_screen_state',
  'lineage_search_objects',
  'lineage_get_object_detail',
  'lineage_start_exploration',
];

/** Tools visible when authoring the final report. */
const SYNTHESIS_TOOLS: readonly string[] = [
  'lineage_present_result',
];

/**
 * Tools visible in the post-synthesis follow-up phase, which edits the report with no hop walk:
 * text edits, node adds and prunes re-render via `present_result`; anything that needs new
 * analysis is a `start_exploration` hand-off that enters SM entry and its approval card. Every
 * discovery read tool stays available, so a question beyond the report is answered by walking the
 * loaded graph instead of starting over.
 */
const COMPLETED_TOOLS: readonly string[] = [
  ...DISCOVERY_TOOLS,
  'lineage_present_result',
  'lineage_start_exploration',
];

/** Exhaustiveness helper: the compiler flags an unhandled `kind` added to {@link LmStage}. */
function assertNever(x: never): never {
  throw new Error(`toolPolicy: unhandled LmStage variant: ${JSON.stringify(x)}`);
}

/** Returns the set of LM tool names allowed in the given stage. */
export function getAllowedLmToolNames(stage: LmStage): ReadonlySet<string> {
  switch (stage.kind) {
    case 'discover':
      return new Set(stage.preview === false ? DISCOVERY_TOOLS : [...DISCOVERY_TOOLS, 'lineage_create_graph_preview']);
    case 'sm_entry':
      return new Set(SM_ENTRY_TOOLS);
    case 'synthesis':
      return new Set(SYNTHESIS_TOOLS);
    case 'completed':
      return new Set(COMPLETED_TOOLS);
    case 'active':
      return new Set(['lineage_submit_findings', 'lineage_get_neighbor_columns', ...(stage.canPruneCurrent ? ['lineage_prune_current'] : [])]);
    default:
      return assertNever(stage);
  }
}

/**
 * The tools whose accepted call ends the stage's step: the exploration proposal, the hop's
 * findings, the report. Every other call is a read the step can do without; discovery ends on a
 * text answer.
 */
export function getStepEndingLmToolNames(kind: LmStage['kind']): ReadonlySet<string> {
  switch (kind) {
    case 'discover':
      return new Set();
    case 'sm_entry':
      return new Set(['lineage_start_exploration']);
    case 'active':
      return new Set(['lineage_submit_findings', 'lineage_prune_current']);
    case 'synthesis':
      return new Set(['lineage_present_result']);
    case 'completed':
      return new Set(['lineage_present_result', 'lineage_start_exploration']);
    default:
      return assertNever(kind);
  }
}

/** Derives the ACTIVE-mode tag from whether the current hop runs in column-trace mode. */
export function activeModeOf(hasColumnAspect: boolean): ActiveMode {
  return hasColumnAspect ? 'sm_ct' : 'sm_bb';
}
