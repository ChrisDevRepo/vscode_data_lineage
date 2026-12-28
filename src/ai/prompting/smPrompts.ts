/**
 * Mode-scoped prompts for the navigation engine, composed from shared blocks. Markdown headers give
 * structure; XML tags protect dynamic data.
 */

import { buildColumnAspectPrompt } from '../prompting/prompts';
import { BUNDLED_OUTPUT_DEFINITIONS, type OutputDefinitions } from './outputDefinitions';
import { carriesData } from '../support/aiPresenter';
import { escapePromptText } from '../support/text';
import { joinSqlLines } from '../../engine/shared/sqlSpans';
import { assignEvidenceIds, requiredCtChainNodeIds, requiredDetailSlotIds } from '../tools/presentResult';
import type { InvestigationTask } from '../sm/navigationSnapshotSchema';
import type { ColumnEdge, SmResult } from '../sm/smTypes';
import { normalizeColName, schemaKey } from '../../utils/sql';
import { isIndirectEdge } from '../../engine/shared/bridgeContract';

/**
 * Suffix for a sub-question forwarded through a non-bodied carrier that lands on a bodied focus: it
 * names the carrier and re-anchors the question onto the new focus. The capture request is
 * conditional, since a focus reached through a mid-walk table may contribute nothing.
 *
 * @param tracedColumn - Whether the forwarded branch carries a traced column; only then is the
 *   column clause added.
 * @param questioned - False when the forwarded question has no text; the suffix then continues the
 *   original question and has no leading newline.
 */
export function buildPassthroughReAnchor(
  passthroughId: string,
  focusId: string,
  tracedColumn: boolean,
  questioned = true,
  definitions: OutputDefinitions = BUNDLED_OUTPUT_DEFINITIONS,
): string {
  const anchor = questioned ? `re-anchor this question to ${focusId}` : `continue the original question at ${focusId}`;
  const capture = `If ${focusId} ${definitions.passthrough_capture}`;
  const grounding = tracedColumn ? ` ${definitions.passthrough_ct_grounding}` : '';
  return `${questioned ? '\n' : ''}(Forwarded through ${passthroughId}; ${anchor}. ${capture}${grounding})`;
}

/** Lead of a hop that offers `lineage_prune_current`: the prune decision precedes the task. */
export const SELF_PRUNE_LEAD =
  'First decide whether this object\'s SQL contributes anything to the question (<original_question> and any <sub_question> below). If not, call `lineage_prune_current` as the whole hop outcome; if so, do the task below with `lineage_submit_findings`.';

/** Lead where a table forwards no traced column: a column trace does not follow such an object. */
export const UNTRACED_PRUNE_LEAD =
  'No traced column was passed to this object, so the column trace does not follow it: call `lineage_prune_current` as the whole hop outcome.';

/**
 * The sub-question a self-pruning hop serves for a task. A task forwarded without a question
 * names its carrier only: the hop's lead already asks whether the original question applies, and a
 * capture request would presume it does. The engine facts after the forwarded text stay.
 */
export function selfPruneTaskQuestion(
  task: Pick<InvestigationTask, 'question' | 'passthroughFromNodeId' | 'forwardedWithoutQuestion'>,
): string {
  if (!task.forwardedWithoutQuestion) return task.question;
  const engineFacts = task.question.split('\n').slice(1);
  return [`(Forwarded through ${task.passthroughFromNodeId!}, which was asked no question of its own.)`, ...engineFacts].join('\n');
}

/**
 * Spec-02 relevance check for a writer reached through a passthrough table that it only deletes
 * rows from. The delete supplies no direct lineage, so the check replaces the inherited question,
 * which is addressed to the passthrough table.
 *
 * @param columns - Columns forwarded to the passthrough; empty omits the column clause and the
 *   `column_flow` shape of the delete.
 */
export function buildDeleteOnlyRelevanceCheck(passthroughId: string, focusId: string, columns: readonly string[]): string {
  const flow = columns.length > 0
    ? ` For each forwarded column [${columns.join(', ')}], \`writes_to\` is that column on ${passthroughId}; its only sources are the columns that decide which rows are deleted, as indirect. Other reads of ${passthroughId} are no source here.`
    : '';
  return `(Reached through table ${passthroughId}: ${focusId} deletes rows from it, an indirect effect on its data.${flow})`;
}

/** The question for the `columns` of an object that only an indirect column reaches. */
export const buildEffectQuestion = (columns: string): string =>
  `Trace only the impact of ${columns} on the rows or the value.`;

/**
 * The column aspect of the active-phase SM protocol; `''` for a BB hop (no tracked columns).
 */
export function buildSmProtocol({ targetColumns }: { targetColumns?: string[] }): string {
  if (!targetColumns || targetColumns.length === 0) return '';
  return buildColumnAspectPrompt(targetColumns);
}


/**
 * Synthesis reminder, the last key of the completion tool_result JSON: the user question at the
 * highest-attention slot, plus the rule that belongs beside the evidence. The field skeleton lives
 * in the synthesis system block.
 */
function buildSynthesisReminder(question: string, definitions: OutputDefinitions): string {
  return [
    '## Answer this question',
    `"${escapePromptText(question)}"`,
    definitions.synthesis_evidence_order,
  ].join('\n');
}


/**
 * Buckets every traced node by its directed relation to the origin. The Column Trace Chain renders
 * in hop order, so the buckets state direction explicitly. A side branch reads a traced node but
 * lies on no path to or from the origin; calling it upstream would invert a real edge. A `delete`
 * edge carries no data; a node that deletes, feeds nothing and passes no call upstream is
 * `deleteOnly`, unless it reads the origin or an object downstream. A call leads downstream, and
 * upstream only to a caller that has data to pass.
 * `ends` are the last objects data reaches downstream; a landing table stays one when only its
 * writers read it. `sources` have no input; a table counts too when its writers read nothing but
 * the table itself.
 */
function computeDirectionGroups(
  originNodeId: string,
  edges: ReadonlyArray<{ from: string; to: string; kind?: string }>,
): { upstream: string[]; downstream: string[]; sideBranch: string[]; deleteOnly: string[]; sources: string[]; ends: string[] } {
  const forward = new Map<string, string[]>();
  const backward = new Map<string, string[]>();
  const deleteWriters = new Set<string>();
  const writers = new Set<string>();
  const data = edges.filter(e => carriesData(e.kind));
  const feeding = new Set(data.map(e => e.from));
  const fed = new Set(data.map(e => e.to));
  for (const e of edges) {
    if (e.kind === 'delete') { deleteWriters.add(e.from); continue; }
    if (e.kind === 'write') writers.add(e.from);
    (forward.get(e.from) ?? forward.set(e.from, []).get(e.from)!).push(e.to);
    if (e.kind === 'exec' && !fed.has(e.from)) continue;
    (backward.get(e.to) ?? backward.set(e.to, []).get(e.to)!).push(e.from);
  }
  const walk = (next: (id: string) => readonly string[], start = originNodeId): Set<string> => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      for (const id of next(stack.pop()!)) {
        if (!seen.has(id)) { seen.add(id); stack.push(id); }
      }
    }
    seen.delete(originNodeId);
    return seen;
  };
  const downstream = walk(id => forward.get(id) ?? []);
  const upstream = walk(id => backward.get(id) ?? []);
  const purges = new Set([...deleteWriters].filter(n => n !== originNodeId && !feeding.has(n) && !upstream.has(n)));
  const readers = new Set(data.filter(e => e.from === originNodeId || downstream.has(e.from)).map(e => e.to));
  const deleteOnly = new Set([...purges].filter(n => !readers.has(n)));
  // A purge passes nothing on, so what only filters its delete is not linked.
  const linked = walk(id => (purges.has(id) ? [] : [...forward.get(id) ?? [], ...backward.get(id) ?? []]));
  const sideBranch = [...linked].filter(n => !upstream.has(n) && !downstream.has(n) && !deleteOnly.has(n));
  const sources = [...feeding].filter(id => linked.has(id) && ((!backward.has(id) && !downstream.has(id))
    || (!writers.has(id) && backward.get(id)!.every(writer => backward.get(writer)?.every(input => input === id)))));
  const leadsToData = (id: string): boolean => [id, ...walk(next => forward.get(next) ?? [], id)].some(n => fed.has(n));
  const ends = [...downstream]
    .filter(id => fed.has(id) && !writers.has(id)
      && (forward.get(id) ?? []).every(next => backward.get(id)!.includes(next) || !leadsToData(next)));
  return { upstream: [...upstream].sort(), downstream: [...downstream].sort(), sideBranch: sideBranch.sort(), deleteOnly: [...deleteOnly].sort(), sources, ends: ends.sort() };
}

/**
 * Renders edge-direction lines from {@link computeDirectionGroups} buckets. Taking the buckets, not
 * the edges, keeps a caller that branches on a bucket in agreement with the rendered claim.
 */
function buildDirectionLines(
  originNodeId: string,
  direction: ReturnType<typeof computeDirectionGroups>,
): string[] {
  return [
    `Edge direction relative to ${originNodeId} (engine-computed; the analyzed-node list is in hop order, not flow order):`,
    `- upstream (data flows INTO the origin): ${direction.upstream.join(', ') || '(none)'}`,
    `- downstream (data flows OUT of the origin): ${direction.downstream.join(', ') || '(none)'}`,
    `- side branches (read a traced node, on no path to or from the origin; neither a source nor a consumer of the origin): ${direction.sideBranch.join(', ') || '(none)'}`,
    ...(direction.deleteOnly.length > 0
      ? [`- delete-only writers (write to a traced node only by deleting rows; supply it no data): ${direction.deleteOnly.join(', ')}`]
      : []),
  ];
}

/** Off-chain values still feed the answer. Exclude only inputs known to shape rows alone. */
function highlightIds(result: SmResult, presented: ReadonlySet<string>): ReadonlySet<string> {
  if (!result.columnAspect) return presented;
  const rowInputs = new Set<string>();
  const otherInputs = new Set<string>();
  for (const edge of result.columnAspect.edges) {
    (isIndirectEdge(edge) ? rowInputs : otherInputs).add(edge.from_node);
  }
  return new Set([...presented].filter(id =>
    id === result.originNodeId || !rowInputs.has(id) || otherInputs.has(id)));
}

/**
 * Only visible terminal feeds qualify as sources. Without node edges, CT writer procedures
 * can appear only on the outgoing side, so exclude traced hops too. The template owns transforms.
 * The queried object is the target of an upstream trace and the source of a downstream one; a
 * two-way trace that reached nothing on one side reads as a trace of the other side. An end is a
 * source only in an upstream trace. `ends` need no filter: result edges link rendered nodes only.
 */
function buildFlowRoleHighlightLines(
  origin: string,
  { sources: candidates, upstream, ends }: ReturnType<typeof computeDirectionGroups>,
  traced: SmResult['direction'],
  presented: ReadonlySet<string> | null,
  hopNodes?: ReadonlySet<string>,
): string[] {
  const visible = (id: string) => !presented || presented.has(id);
  const startsFlow = traced === 'downstream' || (traced === 'bidirectional' && upstream.length === 0 && ends.length > 0);
  const sources = [...(startsFlow ? [origin] : []), ...candidates.filter(id => traced === 'upstream' || !ends.includes(id))]
    .filter(id => !hopNodes?.has(id) && visible(id));
  return [
    traced === 'upstream' || (traced === 'bidirectional' && ends.length === 0)
      ? `- highlight_groups.target (the queried origin): ${visible(origin) ? origin : ''}`
      : `- highlight_groups.target candidates (the only nodes to color target): ${ends.join(', ') || '(none)'}`,
    `- highlight_groups.source candidates (the only nodes to color source): ${sources.join(', ') || '(none)'}`,
  ];
}

/** Projects node-level `[from, to, kind]` edges to the flow edges the shared buckets read. */
function asFlowEdges(edges: ReadonlyArray<[string, string, string]>): Array<{ from: string; to: string; kind: string }> {
  return edges.map(([from, to, kind]) => ({ from, to, kind }));
}

/**
 * BB counterpart to {@link buildCtSynthesisBlock}: grounds the `highlight_groups` buckets in the
 * traced node edges so source-bucketing is a transcription, not a guess.
 *
 * @param edges - Node-level lineage edges `[from, to, kind]` from `SmResult.edges`.
 * @param presentedNodeIds - Ids the render carries, bounding the enumerated candidates; omitted:
 *   bounds nothing.
 * @param traced - The approved direction, which decides the role of the queried object.
 * @internal
 */
export function buildBbSynthesisBlock(
  originNodeId: string,
  edges: ReadonlyArray<[string, string, string]>,
  presentedNodeIds: ReadonlySet<string> | null = null,
  traced: SmResult['direction'] = 'upstream',
): string {
  const direction = computeDirectionGroups(originNodeId, asFlowEdges(edges));
  return [
    '## Flow roles',
    ...buildFlowRoleHighlightLines(originNodeId, direction, traced, presentedNodeIds),
    '',
    ...buildDirectionLines(originNodeId, direction),
  ].join('\n');
}

/**
 * Renders the CT synthesis evidence from validated column edges, grouped by target so
 * `present_result` follows the traced path. Off-trace nodes excluded by the scope filter are not
 * listed.
 *
 * @param nodeEdges - Node-level flow edges used to tell written intermediates from base feeds.
 * @param presentedNodeIds - Ids the render carries, bounding the enumerated highlight candidates;
 *   omitted: bounds nothing. The recorded edge list is never bounded (the trace is the evidence; an
 *   endpoint outside the render is stated in prose).
 * @param traced - The approved direction, which decides the role of the queried object.
 * @internal
 */
export function buildCtSynthesisBlock(
  originNodeId: string,
  edges: ColumnEdge[],
  nodeEdges: ReadonlyArray<[string, string, string]> = [],
  presentedNodeIds: ReadonlySet<string> | null = null,
  definitions: OutputDefinitions = BUNDLED_OUTPUT_DEFINITIONS,
  traced: SmResult['direction'] = 'upstream',
  computed: ReadonlyMap<string, ReadonlyMap<string, string> | undefined> = new Map(),
  identifierCaseSensitive = false,
  statedColumns: readonly string[] = [],
): string {
  const lines = ['## Column Trace Chain'];
  if (edges.length === 0) {
    lines.push('No column edges were recorded.');
    lines.push('Structure present_result as a zero-trace answer: explain that no column-flow edge was proven, link the origin/result node in sections[], and include highlight_groups.target for that origin/result node.');
    return lines.join('\n');
  }
  const sources = new Map<string, string[]>();
  const named = new Set(statedColumns.map(col => JSON.stringify([originNodeId, normalizeColName(col, identifierCaseSensitive)])));
  for (const e of edges) {
    const target = `  ${e.to_node}.${e.to_col} (hop ${e.hop}) ←`;
    const metadata = [
      ...(e.transforms?.length ? [`transforms: ${e.transforms.join(', ')}`] : []),
      ...(e.note ? [`expression: ${escapePromptText(e.note)}`] : []),
    ];
    const column = normalizeColName(e.from_col, identifierCaseSensitive);
    const formula = computed.get(e.from_node)?.get(column);
    const key = JSON.stringify([e.from_node, column]);
    if (formula !== undefined && !named.has(key)) metadata.push(formula ? `computed column: ${joinSqlLines(formula)}` : 'computed column');
    named.add(key);
    sources.set(target, [...(sources.get(target) ?? []), `    ${e.from_node}.${e.from_col}${metadata.length ? ` — ${metadata.join('; ')}` : ''}`]);
  }
  lines.push(...[...sources].flat(2));
  lines.push('');
  const directionEdges = nodeEdges.length > 0
    ? asFlowEdges(nodeEdges)
    : edges.map(e => ({ from: e.from_node, to: e.to_node }));
  const direction = computeDirectionGroups(originNodeId, directionEdges);
  lines.push(...buildDirectionLines(originNodeId, direction));
  lines.push('');
  lines.push(definitions.synthesis_ct_non_value_nodes);
  lines.push('');
  lines.push('## Flow roles');
  lines.push(...buildFlowRoleHighlightLines(originNodeId, direction, traced, presentedNodeIds,
    nodeEdges.length > 0 ? undefined : new Set(edges.map(e => e.hop_node))));
  return lines.join('\n');
}

/**
 * Per-node writer/reader facts: `writtenBy` = `from` ends of data edges INTO the node, `readBy` =
 * `to` ends of data edges FROM it. Both lists lowercased and id-sorted.
 */
interface NodeFlowFacts {
  /** Node ids that write INTO this node (`from` ends of inbound edges), sorted, lowercased. */
  writtenBy: string[];
  /** Node ids this node is read BY (`to` ends of outbound edges), sorted, lowercased. */
  readBy: string[];
}

/**
 * Sole producer of per-node writer/reader facts ({@link buildPassthroughFlowFacts}), so every
 * caller reads byte-identical, id-sorted facts. A node with no edge has no entry.
 */
function computeNodeFlowFacts(edges: ReadonlyArray<[string, string, string]>, identifierCaseSensitive = false): Map<string, NodeFlowFacts> {
  const lc = (s: string): string => schemaKey(s, identifierCaseSensitive);
  const addNeighbor = (m: Map<string, Set<string>>, key: string, value: string): void => {
    let set = m.get(key);
    if (!set) { set = new Set<string>(); m.set(key, set); }
    set.add(value);
  };
  const writers = new Map<string, Set<string>>();
  const readers = new Map<string, Set<string>>();
  for (const [from, to, kind] of edges) {
    if (!carriesData(kind)) continue;
    addNeighbor(writers, lc(to), lc(from));
    addNeighbor(readers, lc(from), lc(to));
  }
  const sortList = (set: Set<string> | undefined): string[] =>
    set ? [...set].sort((a, b) => a.localeCompare(b)) : [];
  const facts = new Map<string, NodeFlowFacts>();
  for (const id of new Set<string>([...writers.keys(), ...readers.keys()])) {
    facts.set(id, { writtenBy: sortList(writers.get(id)), readBy: sortList(readers.get(id)) });
  }
  return facts;
}

/** Per node, each list outside the result names at most this many; a count follows. */
const FLOW_FACTS_WRITER_CAP = 3;

/**
 * Renders one node's flow facts as the `written by …; read by …` fragment of a kept-node line.
 * Objects outside the approved scope follow the in-scope ones as `(outside scope: …)`, then pruned
 * writers as `(pruned as irrelevant: …)`. `(none)` means none in the loaded SQL, so readers that
 * exist but are not named (an `outsideReaders` entry without ids) leave the `read by` part out.
 */
function renderFlowFactsFragment(facts: NodeFlowFacts | undefined, outsideWriters: readonly string[] = [], prunedWriters: readonly string[] = [], outsideReaders?: readonly string[]): string {
  const group = (label: string, ids: readonly string[]): string => {
    const more = ids.length - FLOW_FACTS_WRITER_CAP;
    return ids.length > 0 ? `(${label}: ${ids.slice(0, FLOW_FACTS_WRITER_CAP).join(', ')}${more > 0 ? ` +${more} more` : ''})` : '';
  };
  const writers = [facts?.writtenBy.join(', '), group('outside scope', outsideWriters), group('pruned as irrelevant', prunedWriters)].filter(Boolean).join(' ') || '(none)';
  const readers = [facts?.readBy.join(', '), group('outside scope', outsideReaders ?? [])].filter(Boolean).join(' ') || (outsideReaders ? '' : '(none)');
  return `written by ${writers}${readers && `; read by ${readers}`}`;
}

/**
 * Renders flow facts for kept nodes that received no detail slot. Their terse `node_states` entry
 * is their only trace, so without these facts the model drops them from sections, highlights and
 * notes. A CT dependency with no traced value is kept and unslotted, so it appears here too. A node
 * with no `node_states` entry was never dispositioned (scope reachability alone put it in the
 * render) and lists under its own heading.
 *
 * @returns A markdown bullet list, or an empty string when every kept node is slotted.
 */
function buildPassthroughFlowFacts(
  result: SmResult, identifierCaseSensitive: boolean, definitions: OutputDefinitions,
): string {
  const lc = (s: string): string => schemaKey(s, identifierCaseSensitive);
  const slottedIds = new Set(result.detail_slots.map(s => lc(s.nodeId)));
  const prunedIds = new Set(result.node_states.filter(s => s.action === 'prune').map(s => lc(s.nodeId)));
  const stateById = new Map(result.node_states.map(s => [lc(s.nodeId), s]));
  const flowFacts = computeNodeFlowFacts(result.edges, identifierCaseSensitive);
  const inCalls = new Set(result.edges.filter(([, , kind]) => kind === 'exec').flatMap(([from, to]) => [lc(from), lc(to)]));
  const writersById = (byId: Record<string, string[]> = {}): Map<string, string[]> => new Map(Object.entries(byId).map(([id, ids]) => [lc(id), ids.map(lc)]));
  const outsideWriters = writersById(result.outsideWriters);
  const prunedWriters = writersById(result.prunedWriters);
  const outsideReaders = writersById(result.outsideReaders);

  const qualifying = result.fullNodes
    .map(n => ({ id: lc(n.id), type: n.t, keys: n.keys, computed: result.columnAspect ? undefined : n.computed }))
    .filter(n => !slottedIds.has(n.id) && !prunedIds.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (qualifying.length === 0) return '';

  const renderLine = (n: (typeof qualifying)[number]): string => {
    const state = stateById.get(n.id);
    const descriptor = [n.type, state?.action].filter(Boolean).join(', ');
    const prefix = descriptor ? ` — ${descriptor}` : '';
    const keys = Object.entries(n.keys ?? {}).map(([name, columns]) => `; ${name} ${JSON.stringify(columns)}`).join('');
    // An object trace has no column chain, so a kept table's line states its formulas.
    const formulas = [...n.computed ?? []].map(([name, formula]) => (formula ? `; computed ${name} AS ${joinSqlLines(formula)}` : '')).join('');
    const lists = [flowFacts, outsideWriters, prunedWriters, outsideReaders];
    // Only calls touch it: `(none)` would deny its link.
    if (inCalls.has(n.id) && !lists.some(byId => byId.has(n.id))) return `- ${n.id}${prefix}${keys}${formulas}`;
    return `- ${n.id}${prefix}: ${renderFlowFactsFragment(flowFacts.get(n.id), outsideWriters.get(n.id), prunedWriters.get(n.id), outsideReaders.get(n.id))}${keys}${formulas}`;
  };
  const dispositioned = qualifying.filter(n => stateById.has(n.id));
  const undispositioned = qualifying.filter(n => !stateById.has(n.id));

  return [
    definitions.synthesis_kept_node_facts,
    ...dispositioned.map(renderLine),
    ...(undispositioned.length > 0
      ? [
        'In scope but never dispositioned (no hop analyzed, routed to or pruned them):',
        ...undispositioned.map(renderLine),
      ]
      : []),
  ].join('\n');
}


/**
 * One captured artifact in a detail slot: a `$$ … $$` block (group 1), a fenced block, or an inline
 * backticked span. Matched left to right, so a `$$` inside a fence or span is part of that
 * artifact, never a formula.
 */
const CAPTURED_ARTIFACT = /\$\$([\s\S]*?)\$\$|```[^\n`]*\n?[\s\S]*?```|`[^`\n]+`/g;


/**
 * Lists the `$$ … $$` formulas the hops captured, keyed by the node whose detail slot holds them.
 * Captured SQL is not listed: the slot fences already serve it. Output is capture-ordered and
 * de-duplicated per node (byte-stable).
 *
 * @returns A markdown checklist, or an empty string when no hop captured a formula.
 */
function buildCapturedFormulaFacts(result: SmResult, identifierCaseSensitive = false): string {
  const byNode = new Map<string, string[]>();
  for (const slot of result.detail_slots) {
    const nodeId = schemaKey(slot.nodeId, identifierCaseSensitive);
    for (const section of slot.sections) {
      for (const [, math] of section.text.matchAll(CAPTURED_ARTIFACT)) {
        const formula = (math ?? '').split(/\s+/).filter(Boolean).join(' ');
        const formulas = byNode.get(nodeId) ?? [];
        if (formula === '' || formulas.includes(`$$ ${formula} $$`)) continue;
        byNode.set(nodeId, [...formulas, `$$ ${formula} $$`]);
      }
    }
  }
  if (byNode.size === 0) return '';
  return [
    'Captured formulas (hop evidence) — each reappears in the text of the section that links its node:',
    ...[...byNode].flatMap(([nodeId, formulas]) => [`- ${nodeId}`, ...formulas.map(formula => `  ${formula}`)]),
  ].join('\n');
}

/**
 * Envelope delivered to synthesis at SM completion as the `<synthesis_envelope>` user message the
 * synthesis prompt reads. The `lineage_submit_findings` completion branch and the host-graph
 * synthesis node both call its builder. {@link SmCompletionEnvelope.synthesis_reminder} carries the
 * question, the flow-role block (the only place the model learns which nodes are terminal
 * sources) and the passthrough digest. Engine bookkeeping no synthesis text reads (who decided a
 * state, and from which hop) is not served.
 */
interface SmCompletionEnvelope {
  readonly result: {
    readonly originNodeId: string;
    readonly target_column_defaults?: readonly string[];
    readonly scope: { readonly nodes: number; readonly edges: number; readonly node_ids: readonly string[] };
    readonly suggested_sections: SmResult['suggested_sections'];
    readonly node_states: ReadonlyArray<Omit<SmResult['node_states'][number], 'source' | 'viaNodeId' | 'atHop'>>;
    readonly detail_slots: ReadonlyArray<Omit<SmResult['detail_slots'][number], 'reason_for_visit'>>;
  };
  readonly synthesis_reminder: string;
}

/**
 * Assembles the {@link SmCompletionEnvelope} from a completed engine result.
 *
 * `result.fullNodes` is the render bound and so the id set `present_result` accepts;
 * `node_states[]` and the highlight candidates are filtered to it. A dropped id reaches the model
 * only as prose, in the recorded evidence and in the reminder's line of pruned ids (so the report
 * does not take them for objects outside the approved scope), never in a `node_ids` field.
 *
 * `detail_slots` fences carry a citation id ({@link assignEvidenceIds}, e.g. `sql S7`).
 * `present_result` recomputes the same ids from the same archive, so no id is persisted.
 */
export function buildSmCompletionEnvelope(
  result: SmResult,
  userQuestion: string,
  identifierCaseSensitive = false,
  definitions: OutputDefinitions = BUNDLED_OUTPUT_DEFINITIONS,
): SmCompletionEnvelope {
  const presentedNodeIds = result.fullNodes.map(node => node.id);
  const presented = new Set(presentedNodeIds);
  // The synthesis chain is direct lineage; stored indirect facts reach the must-cover line and the
  // view payload.
  const directColumnEdges = result.columnAspect?.edges.filter(edge => !isIndirectEdge(edge)) ?? [];
  const highlights = highlightIds(result, presented);
  // A column path ends where its value stops: an object whose only outgoing edges are deletes and
  // that has no direct column link passes no value on to a shown object, so in a column trace
  // nothing flows into it.
  const linked = new Set([result.originNodeId,
    ...directColumnEdges.flatMap(edge => [edge.from_node, edge.to_node, edge.hop_node])]);
  const passing = new Set(result.edges.flatMap(([from, , kind]) => (kind === 'delete' ? [] : [from])));
  const idle = new Set(result.edges.flatMap(([from]) => (linked.has(from) || passing.has(from) ? [] : [from])));
  const flowEdges = result.columnAspect ? result.edges.filter(([, to]) => !idle.has(to)) : result.edges;
  const flowBlock = directColumnEdges.length > 0
    ? '\n' + buildCtSynthesisBlock(result.originNodeId, directColumnEdges, flowEdges, highlights, definitions, result.direction,
      // target_column_defaults already states a computed start column's formula.
      new Map(result.fullNodes.map(node => [node.id, node.computed])), identifierCaseSensitive, result.columnAspect?.target_columns)
    : result.edges.length > 0
      ? '\n' + buildBbSynthesisBlock(result.originNodeId, flowEdges, highlights, result.direction)
      : '';
  const pruned = result.node_states.filter(state => state.action === 'prune').map(state => state.nodeId);
  const prunedBlock = pruned.length > 0 ? `\nPruned as irrelevant: ${pruned.join(', ')}` : '';
  const passthroughFacts = buildPassthroughFlowFacts(result, identifierCaseSensitive, definitions);
  const passthroughBlock = passthroughFacts ? '\n' + passthroughFacts : '';
  const formulaFacts = buildCapturedFormulaFacts(result, identifierCaseSensitive);
  const formulaBlock = formulaFacts ? '\n' + formulaFacts : '';
  const mustLink = requiredDetailSlotIds(result.detail_slots.map(slot => slot.nodeId), presented);
  const mustLinkBlock = mustLink.length > 0 ? `\nLink in \`sections[].node_ids\`: ${mustLink.join(', ')}` : '';
  const mustCover = requiredCtChainNodeIds(
    result.columnAspect?.edges ?? [], presentedNodeIds,
    [...result.detail_slots.map(slot => slot.nodeId), ...pruned],
    id => schemaKey(id, identifierCaseSensitive),
  );
  const mustCoverBlock = mustCover.length > 0 ? `\nLink in \`sections[].node_ids\` and caption in \`notes[]\`: ${mustCover.join(', ')}` : '';
  const envelope: SmCompletionEnvelope = {
    result: {
      originNodeId: result.originNodeId,
      ...(result.targetColumnDefaults && { target_column_defaults: result.targetColumnDefaults }),
      scope: { nodes: presentedNodeIds.length, edges: result.edges.length, node_ids: presentedNodeIds },
      suggested_sections: result.suggested_sections,
      node_states: result.node_states.filter(state => presented.has(state.nodeId))
        .map(({ source, viaNodeId, atHop, ...state }) => state),
      detail_slots: assignEvidenceIds(result.detail_slots).slots.map(({ reason_for_visit, ...slot }) => slot),
    },
    synthesis_reminder: buildSynthesisReminder(userQuestion, definitions) + flowBlock + prunedBlock +
      passthroughBlock + formulaBlock + mustLinkBlock + mustCoverBlock,
  };
  return envelope;
}
