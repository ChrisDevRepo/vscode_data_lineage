/**
 * Executes validation, assembly and persistence for `lineage_present_result`. Validation and
 * assembly helpers live in the sibling `presentResult.ts`; this handler owns session persistence
 * and the webview effect. Raw arguments are admitted once against the live stage schema before
 * normalization or held-content merge.
 */
import { type AiSession } from '../../session/session';
import { trunc } from '../../../utils/log';
import { schemaKey } from '../../../utils/sql';
import {
  validatePresentResult, orderAndAssemble, buildPreviewMetadata, findDisconnectedViewNodes, findConnectingViewNodes,
  findUnrenderedDetailSlotIds, requiredDetailSlotIds, buildColumnChainPreface,
  mergePresentResultRepairPatch,
  presentResultHeldCheck,
  committedViewFields,
  holdRejectedPresentResult,
  leafRepairsFromPaths,
  requiredCtChainNodeIds,
  findTextlessNewSectionLabels,
  unkeptSectionIndexes,
  unknownRemoveIndexes,
  sectionBodyKeys,
  type PresentResultRepairAuthorization,
  leafRepairsSent,
  sectionKey,
  assignEvidenceIds,
  expandEvidenceRefs,
  evidenceCoverage,
  cappedAcceptedIds,
  mergedFaults,
  type PresentResultViolation,
  type PresentResultInput,
  type PresentResultRepairPatch,
  type PresentNodeIdState,
  type PresentNodeIdStateLookup,
} from '../presentResult';
import { noteKey, PRESENT_RESULT_GRAPH_EDIT_FIELDS, PRESENT_RESULT_REPAIR_FIELDS, normalizePresentSectionLabel, presentResultSchemaForPhase, PresentResultDraftSchema, type PresentResultRepairField } from '../toolSchemas';
import { edgesAmong } from '../tools';
import { prunePreserveOnly } from '../../support/viewPrune';
import { closeUnclosedFences, logNormalizations, normalizePresentResultNodeIds } from '../../support/inputNormalization';
import { resolveModelNodeId } from '../../../engine/shared/nodeIdResolution';
import { combineToolRejections, EVIDENCE_ID_TEXT, jsonPointer, makeRejection, OBJECTS_FIXED_TEXT, rejectionFromZodError, UNKNOWN_ID_TEXT, type Resend, type ToolRejection } from '../../support/toolErrorEnvelope';
import { quoteIds } from '../../support/text';
import { isRecord } from '../../../utils/isRecord';
import type { ToolResult } from '../registry';
import type { ToolServices } from './toolServices';
import { getModelNodeMap } from '../../support/graphUtils';
import type { ResultGraph, PresentationArtifact } from '../../session/types';
import type { SmState } from '../../sm/navigationSnapshotSchema';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { isCancellationOutcome } from '../../support/cancellation';
import { RepairDraftStore } from '../../support/repairDraftStore';

const COVERAGE_GAPS = {
  both: { what: 'neither a section link nor a note', fix: 'add one grounded /notes entry and link the id in /sections/*/node_ids.', path: 'notes', fields: ['sections', 'notes'] },
  note: { what: 'a section link and no note', fix: 'add one grounded /notes entry.', path: 'notes', fields: ['notes'] },
  section: { what: 'a note and no section link', fix: 'link the id in /sections/*/node_ids.', path: 'sections', fields: ['sections'] },
} as const;

function nodeCoverageFault(
  missing: string[], gap: keyof typeof COVERAGE_GAPS, notesHeld = true,
): PresentResultViolation[] {
  if (missing.length === 0) return [];
  const { what, fix, path, fields } = COVERAGE_GAPS[gap];
  const correction = gap === 'note' && !notesHeld
    ? 'Send the full /notes list: one grounded entry per linked node, including each node named above.'
    : `For each one: ${fix}`;
  return [{
    field: 'sections',
    messages: [`/sections or /notes: node(s) with ${what}: ${quoteIds(missing)}.`, correction],
    repairFields: fields,
    paths: [path],
    entryIds: missing,
    faults: [{ path, code: REJECTION_CODES.bareNodeUncovered, stated: true, values: missing }],
  }];
}

function missingNoteCoverage(
  nodeIds: readonly string[], linkedIds: ReadonlySet<string>, notedIds: ReadonlySet<string>, notesHeld = true,
): PresentResultViolation[] {
  return nodeCoverageFault(nodeIds.filter(id => linkedIds.has(id) && !notedIds.has(id)), 'note', notesHeld);
}

/** Coverage facts available before a synthesis call passes its schema. */
function rawNoteCoverageFault(
  input: unknown, sess: AiSession, model: ReturnType<ToolServices['requireModel']>, schemaFault: ToolRejection,
): ToolRejection | undefined {
  const graph = sess.resultGraph;
  if (!graph || !isRecord(input) || !Array.isArray(input.notes)) return undefined;
  const failed = faultFields([schemaFault]);
  const store = sess.presentResultRepairDraft;
  const held = store.get();
  const notesHeld = Boolean(held?.notes?.length);
  // A failed list contributes no entries to a partial draft. A full resend names its own gaps.
  const notes = notesHeld && failed.has('notes') ? [] : input.notes;
  if (!notes.every((entry: unknown) => isRecord(entry) && typeof entry.node_id === 'string')) return undefined;
  // A section fault does not stop the note fault: only a fully readable list supports a claim, so
  // an unreadable entry, which the schema fault names, leaves the coverage unstated.
  const readable = (entry: unknown): boolean => isRecord(entry) && typeof entry.label === 'string'
    && (entry.node_ids == null || (Array.isArray(entry.node_ids) && entry.node_ids.every(id => typeof id === 'string')));
  const { sections = null, remove_sections: removed = null } = input;
  if (sections !== null && !(Array.isArray(sections) && sections.every(readable))) return undefined;
  if (removed !== null && !(Array.isArray(removed) && removed.every(label => typeof label === 'string'))) return undefined;
  const submitted = { sections, remove_sections: removed, notes } as PresentResultRepairPatch;
  const merged = mergePresentResultRepairPatch(
    held ?? {}, submitted, store.getAuthorization() ?? { fields: [] }, model.identifierCaseSensitive,
  );
  const { input: normalized } = normalizePresentResultNodeIds(merged, getModelNodeMap(model), model.identifierCaseSensitive);
  const links = (normalized.sections ?? []).flatMap(section => section.node_ids ?? []);
  const noteIds = (normalized.notes ?? []).map(note => note.node_id);
  const nodes = graph.nodeIds;
  const nodeSet = new Set(nodes);
  if (![...links, ...noteIds].every(id => nodeSet.has(id))) return undefined;
  const [violation] = missingNoteCoverage(nodes, new Set(links), new Set(noteIds), notesHeld);
  if (!violation) return undefined;
  return makeRejection({
    fault: { code: REJECTION_CODES.validation, variant: 'messages', facts: { reason: violation.messages.join('\n') }, typed: false },
    issuePaths: [...violation.paths], entryIds: [...(violation.entryIds ?? [])], errors: [...(violation.faults ?? [])],
  });
}

/**
 * Merges an amending render into the committed sections by the keyed rule a held-draft repair uses
 * ({@link RepairDraftStore.mergeByKey}): committed order is kept, a supplied label replaces its
 * section in place, a `removed` label drops it, and an unknown label is appended. A section with
 * empty text keeps its committed body; omitted `node_ids` keep the committed links, narrowed to
 * nodes this render still shows. Committed text already has evidence references expanded.
 *
 * @returns The complete sections, or the labels that have no text to send or keep.
 */
function resolveRetainedSections(
  supplied: ReadonlyArray<{ label: string; node_ids?: string[]; text?: string }> | undefined,
  removed: readonly string[] | undefined,
  committed: NonNullable<ResultGraph['sections']>,
  renderedNodeIds: ReadonlySet<string>,
): { sections: Array<{ label: string; node_ids: string[]; text: string }>; unknownLabels: string[] } {
  const dropped = new Set((removed ?? []).map(label => normalizePresentSectionLabel(label)));
  const base = committed.filter(sec => !dropped.has(normalizePresentSectionLabel(sec.label))).map(sec => ({
    label: sec.label,
    node_ids: sec.node_ids?.filter(id => renderedNodeIds.has(id)) ?? [],
    text: sec.text ?? '',
  }));
  const patch = (supplied ?? []).map(({ text, ...sec }) => (text?.trim() ? { ...sec, text } : sec));
  // A label not on file whose links were sent null links none.
  const sections = RepairDraftStore.mergeByKey(base, patch, sec => normalizePresentSectionLabel(sec.label ?? ''))
    .map(sec => ({ ...sec, node_ids: sec.node_ids ?? [] }));
  return { sections, unknownLabels: sections.filter(sec => !sec.text).map(sec => sec.label) };
}

/**
 * The color groups of a render over a committed view: a sent group wins for the objects it names,
 * every other rendered object keeps its committed group, and groups of one label and color are one
 * entry. A group left empty is dropped. With none left, the origin is colored `target`.
 */
function mergeHighlightGroups(
  committed: PresentResultInput['highlight_groups'],
  renderedNodeIds: ReadonlySet<string>,
  originNodeId: string | null | undefined,
  sent: PresentResultInput['highlight_groups'] = [],
): PresentResultInput['highlight_groups'] {
  const named = new Set(sent.flatMap(group => group.node_ids));
  const kept = committed.map(group => (
    { ...group, node_ids: group.node_ids.filter(id => renderedNodeIds.has(id) && !named.has(id)) }));
  const entries = new Map<string, PresentResultInput['highlight_groups'][number]>();
  for (const group of [...kept, ...sent]) {
    const key = JSON.stringify([normalizePresentSectionLabel(group.label), group.color]);
    entries.set(key, { ...group, node_ids: [...(entries.get(key)?.node_ids ?? []), ...group.node_ids] });
  }
  const merged = [...entries.values()].filter(group => group.node_ids.length > 0);
  if (merged.length > 0 || !originNodeId) return merged;
  return [{ label: 'Origin', color: 'target', node_ids: [originNodeId] }];
}

/**
 * The notes an amendment renders: committed captions overlaid by this call's notes by node id, the
 * one merge both the view and `resultGraph.notes` take.
 */
function mergeAmendedNotes(
  committed: ReadonlyArray<{ nodeId: string; summary: string }> | undefined,
  supplied: ReadonlyArray<{ node_id: string; caption: string }>,
): Array<{ nodeId: string; text: string }> {
  const byNode = new Map((committed ?? []).map(note => [note.nodeId, note.summary]));
  for (const note of supplied) byNode.set(note.node_id, note.caption);
  return [...byNode].map(([nodeId, text]) => ({ nodeId, text }));
}

function buildColumnAspectNodeVerdicts(
  nodeIds: readonly string[],
  columnAspect: NonNullable<ResultGraph['columnAspect']>,
  nodeStates: ResultGraph['node_states'],
  identifierCaseSensitive = false,
) {
  const key = (id: string): string => schemaKey(id, identifierCaseSensitive);
  const referenced = new Set(nodeIds.map(key));
  for (const e of columnAspect.edges) referenced.add(key(e.hop_node));
  return (nodeStates ?? [])
    .filter(ns => referenced.has(key(ns.nodeId)))
    .map(ns => ({ nodeId: ns.nodeId, verdict: ns.action }));
}

/**
 * What the evidence-fence check found in authored texts: the unknown ids with their field and the
 * unclosed fences.
 */
interface EvidenceScan {
  readonly unknown: Array<{ readonly id: string; readonly path: string }>;
  readonly malformed: PresentResultViolation[];
}

/** Expands the evidence references of one authored text, recording what the fence check finds. */
function expandChecked(
  text: string, fieldPath: string, blocks: Parameters<typeof expandEvidenceRefs>[1],
  scan: EvidenceScan, sources?: Map<number, string>,
): string {
  const expanded = expandEvidenceRefs(text, blocks, sources);
  scan.unknown.push(...expanded.unknownIds.map(id => ({ id, path: fieldPath })));
  if (expanded.malformedRefs.length > 0) {
    const field = fieldPath.startsWith('sections.') ? 'sections' : fieldPath as 'title' | 'intro' | 'closing';
    scan.malformed.push({
      field,
      messages: [`Unclosed SQL fence in ${jsonPointer(fieldPath.split('.'))}. Close each block with a bare triple-backtick marker; another language opener is not a closing marker. Retain every surrounding business paragraph.`],
      repairFields: [field],
      paths: [fieldPath],
      checks: [{ path: fieldPath, unclosedFence: true }],
    });
  }
  return expanded.text;
}

/**
 * Violations for evidence ids that name no captured SQL block, grouped by the field carrying them.
 * Each path is a fault of its own; the captured ids ride the checks.
 *
 * @param blocks - The captured blocks by id ({@link assignEvidenceIds}).
 */
function unknownEvidenceViolation(scan: EvidenceScan, blocks: ReadonlyMap<string, unknown>): PresentResultViolation[] {
  const ids = [...blocks.keys()];
  const capped = cappedAcceptedIds(ids);
  // A section's text belongs to `sections`; `title`, `intro` and `closing` each own their text.
  const fieldOf = (path: string) => (path.startsWith('sections.') ? 'sections' : path) as 'sections' | 'title' | 'intro' | 'closing';
  return [...new Set(scan.unknown.map(({ path }) => fieldOf(path)))].map(field => {
    const own = scan.unknown.filter(({ path }) => fieldOf(path) === field);
    const paths = [...new Set(own.map(({ path }) => path))];
    return {
      field,
      messages: [EVIDENCE_ID_TEXT.fault(paths.map(path => jsonPointer(path.split('.'))).join(', '), ids.length > 0)],
      repairFields: [field],
      paths,
      entryIds: [...new Set(own.map(({ id }) => id))],
      faults: paths.map(path => ({ path, code: REJECTION_CODES.evidenceIdUnknown, stated: true as const, ...(ids.length > 0 ? { values: [ids[0]!] } : {}) })),
      ...(ids.length > 0 ? { checks: paths.map(path => ({ path, accepts: capped.ids, ...(capped.omitted > 0 ? { omitted: capped.omitted } : {}) })) } : {}),
    };
  });
}

/**
 * The evidence-fence faults of the authored texts of a call that failed the schema: a check that
 * needs no valid call is owed at the first reply, not hidden behind the schema fault.
 */
function rawEvidenceRejection(input: unknown, sess: AiSession): ToolRejection | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const raw = input as { title?: unknown; intro?: unknown; closing?: unknown; sections?: unknown };
  const { blocks } = assignEvidenceIds(sess.memory.getResult().detail_slots);
  const scan: EvidenceScan = { unknown: [], malformed: [] };
  for (const field of ['title', 'intro', 'closing'] as const) {
    if (typeof raw[field] === 'string') expandChecked(raw[field], field, blocks, scan);
  }
  if (Array.isArray(raw.sections)) {
    raw.sections.forEach((section: unknown, index) => {
      const text = isRecord(section) ? section.text : undefined;
      if (typeof text === 'string') expandChecked(text, `sections.${index}.text`, blocks, scan);
    });
  }
  const violations = [...scan.malformed, ...unknownEvidenceViolation(scan, blocks)];
  if (violations.length === 0) return undefined;
  const issuePaths = [...new Set(scan.malformed.flatMap(violation => violation.paths).concat(scan.unknown.map(({ path }) => path)))];
  const errors = mergedFaults(issuePaths, violations.flatMap(violation => violation.faults ?? []));
  const checks = violations.flatMap(violation => violation.checks ?? []);
  return makeRejection({
    fault: { code: REJECTION_CODES.validation, variant: 'messages', facts: { reason: violations.flatMap(violation => violation.messages).join('\n') }, typed: false },
    issuePaths,
    ...(errors ? { errors } : {}),
    ...(checks.length > 0 ? { checks } : {}),
  });
}

/**
 * Node ids of a schema-failed call that name no loaded object, reported in the same rejection as
 * the schema faults. Graph edits count when `graphEdits`. Accepted ids ride the checks once per
 * field: the view at the first link fault, the view without its origin at the first prune fault.
 */
function rawNodeIdRejection(input: unknown, s: ToolServices, sess: AiSession, graphEdits: boolean): ToolRejection | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const model = s.requireModel();
  const modelNodeMap = getModelNodeMap(model);
  const raw = input as Record<string, unknown>;
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const nodeIdsOf = (field: string) => list(raw[field]).flatMap((entry, index) => list((entry as { node_ids?: unknown } | null)?.node_ids)
    .map((id, idIndex) => ({ path: `${field}.${index}.node_ids.${idIndex}`, id })));
  const sites = [
    ...(graphEdits ? PRESENT_RESULT_GRAPH_EDIT_FIELDS.flatMap(field => list(raw[field]).map((id, index) => ({ path: `${field}.${index}`, id }))) : []),
    ...nodeIdsOf('highlight_groups'),
    ...nodeIdsOf('sections'),
    ...list(raw.notes).map((note, index) => ({ path: `notes.${index}.node_id`, id: (note as { node_id?: unknown } | null)?.node_id })),
  ];
  const unknown = sites.filter(({ id }) => typeof id === 'string' && !resolveModelNodeId(id, modelNodeMap, model.identifierCaseSensitive));
  if (unknown.length === 0) return undefined;
  const view = sess.resultGraph?.nodeIds ?? [];
  const prune = unknown.find(({ path }) => path.startsWith('prune_node_ids'));
  // The first fault of each linked field: a check holds its facts for the faults of its own field,
  // so every field the model must repair has one.
  const fieldOf = (path: string) => path.replace(/\d+/g, '*');
  const links = unknown.filter(({ path }) => !path.startsWith('prune_node_ids') && !path.startsWith('add_node_ids'))
    .filter(({ path }, at, all) => all.findIndex(other => fieldOf(other.path) === fieldOf(path)) === at);
  const check = (site: { path: string; id: unknown }, accepted: readonly string[]) => {
    const { ids, omitted } = cappedAcceptedIds(accepted, site.id);
    return { path: site.path, accepts: ids, ...(omitted > 0 ? { omitted } : {}) };
  };
  const checks = [
    ...(prune ? [check(prune, view.filter(id => id !== sess.resultGraph?.originNodeId))] : []),
    ...links.map(site => check(site, view)),
  ];
  return makeRejection({
    code: REJECTION_CODES.validation,
    faults: unknown.map(({ path }) => ({ code: REJECTION_CODES.validation, variant: path.startsWith('add_node_ids') ? 'unknown_add' : 'unknown_id', path: path.split('.'), typed: false })),
    ...(checks.length > 0 ? { checks } : {}),
  });
}

/**
 * Faults of a rejected call that need no valid call (unknown evidence references and node ids), so
 * one rejection names every fault.
 */
function callFaults(input: unknown, s: ToolServices, sess: AiSession, graphEdits: boolean): ToolRejection[] {
  return [rawEvidenceRejection(input, sess), rawNodeIdRejection(input, s, sess, graphEdits)]
    .filter((fault): fault is ToolRejection => fault !== undefined);
}

/**
 * The rejection of a section that keeps text for a label the committed report has no body for. It
 * offers the text route only when the served `sections` schema takes text (`textServed`).
 */
function keepTextFault(
  committed: NonNullable<ResultGraph['sections']>,
  textServed: boolean,
  issuePaths: string[] = ['sections'],
  acceptedNodeId?: string,
): ToolRejection {
  return makeRejection({
    fault: {
      code: REJECTION_CODES.validation,
      variant: textServed ? 'keep_text' : 'keep_label',
      facts: { committed: quoteIds(committed.map(sec => sec.label)) },
      typed: false,
    },
    issuePaths,
    ...(textServed ? {
      errors: issuePaths.map(path => ({
        path,
        code: REJECTION_CODES.sectionTextRequired,
        stated: true as const,
        ...(acceptedNodeId ? { values: [acceptedNodeId] } : {}),
      })),
    } : {}),
  });
}

/**
 * The fault of the `remove_sections` labels the call sent that name no section of what holds them:
 * the committed report or the held draft. With neither, the refinement rejects the label.
 */
function unknownRemoveFaults(
  sent: { remove_sections?: unknown },
  retainableSections: ReadonlyArray<{ label: string }> | null,
  held: PresentResultInput | null | undefined,
): ToolRejection[] {
  const sections = unknownRemoveIndexes(sent.remove_sections, retainableSections ?? undefined, held?.sections);
  if (sections.length === 0 || (!retainableSections && !held)) return [];
  const sources = [
    ...retainableSections ? [['committed report', retainableSections] as const] : [],
    ...held ? [['held draft', held.sections ?? []] as const] : [],
  ];
  const offered = [...new Set(sources.flatMap(([, list]) => list.map(sec => sec.label)))];
  return [makeRejection({
    fault: {
      code: REJECTION_CODES.validation,
      variant: 'remove_section',
      facts: {
        at: sections.map(index => jsonPointer(['remove_sections', String(index)])).join(', '),
        source: sources.map(([name]) => name).join(' or '),
        offered: offered.length > 0 ? quoteIds(offered) : '',
      },
      typed: false,
    },
    issuePaths: sections.map(index => `remove_sections.${index}`),
  })];
}

/** The top-level fields the faults name. */
function faultFields(faults: readonly Pick<ToolRejection, 'issuePaths'>[]): Set<string> {
  return new Set(faults.flatMap(fault => fault.issuePaths ?? []).map(path => path.split('.')[0]!));
}

/** Every field a held-draft repair may ask to resend, in the stage schema's order. */
const REPAIRABLE_FIELDS: readonly PresentResultRepairField[] = [...PRESENT_RESULT_REPAIR_FIELDS, ...PRESENT_RESULT_GRAPH_EDIT_FIELDS];

/** On a fresh presentation there is no held list for an integer repair index to address. */
function ignoreFreshRepairIndexes(input: unknown, logger: ToolServices['logger']): unknown {
  if (!isRecord(input)) return input;
  const normalized = { ...input };
  for (const field of ['highlight_groups', 'sections'] as const) {
    const list = input[field];
    if (!Array.isArray(list)) continue;
    normalized[field] = list.map((entry: unknown, at) => {
      if (!isRecord(entry) || !Number.isSafeInteger(entry.index)) return entry;
      logger.debug(`[Notice] tool=present_result field=${field}.${at}.index ignored index without a held draft`);
      return { ...entry, index: null };
    });
  }
  return normalized;
}

/** Builds and persists the final lineage presentation for the active turn. */
export async function executePresentResult(input: unknown, s: ToolServices): Promise<ToolResult> {
  const sess = s.getSession();
  const rawInput = input;
  sess.beginPresentResultAttempt();
  const model = s.requireModel();
  const fenced = closeUnclosedFences(input);
  input = fenced.input;
  for (const path of fenced.closed) s.logger.debug(`[Normalize] tool=present_result field=${path} closed an unclosed code fence`);

  const reject = (rejection: ToolRejection): ToolResult => {
    return s.logAndReturn('lineage_present_result', rejection, rawInput);
  };

  const presentResultStage = sess.phase.kind === 'completed' ? 'completed' : 'synthesis';
  const columnTrace = sess.resultGraph?.source === 'column_trace';
  // A column trace preview's objects are fixed: a follow-up graph edit is refused, nothing held.
  const edits = PRESENT_RESULT_GRAPH_EDIT_FIELDS.filter(field =>
    isRecord(input) && Array.isArray(input[field]) && input[field].length > 0);
  if (presentResultStage === 'completed' && columnTrace && edits.length > 0) {
    const fault = { code: REJECTION_CODES.validation, variant: 'objects_fixed' } as const;
    const rejection = makeRejection({ fault, issuePaths: edits });
    return { ...reject(rejection), control: { kind: 'refusal', text: rejection.reason } };
  }
  const retainableSections = sess.retainableReportSections();
  const heldAuthorization = sess.presentResultRepairDraft.getAuthorization();
  if (!sess.presentResultRepairDraft.get()) input = ignoreFreshRepairIndexes(input, s.logger);
  const leaves = leafRepairsSent(input, {
    highlightLabelIndexes: heldAuthorization?.highlightLabelIndexes,
    sectionTextLeaves: heldAuthorization?.sectionTextLeaves,
  });
  // A completed-stage call keeps the committed view fields it sends empty, as it keeps sections.
  const committedView = presentResultStage === 'completed'
    ? committedViewFields(sess.presentationArtifact, sess.resultGraph)
    : {};
  const schema = presentResultSchemaForPhase(presentResultStage, columnTrace);
  const graphEdits = 'add_node_ids' in schema.shape;
  const modelNodeMap = getModelNodeMap(model);
  const resolveNoteKey = (nodeId: string): string =>
    resolveModelNodeId(nodeId, modelNodeMap, model.identifierCaseSensitive)
    ?? noteKey({ node_id: nodeId }, model.identifierCaseSensitive === true);
  const parsed = schema.check(presentResultHeldCheck(
    sess.presentResultRepairDraft.get(),
    heldAuthorization,
    retainableSections,
    committedView,
    model.identifierCaseSensitive,
    resolveNoteKey,
  )).safeParse(input);
  if (!parsed.success) {
    const schemaFault = rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidInput, input, schema, jsonSource: rawInput });
    // A textless new label is a fault of the call as much as the schema's: one rejection names
    // both.
    const rawSections = isRecord(input) ? input.sections : undefined;
    const unkept = retainableSections && !leaves.sectionTextLeaves
      ? unkeptSectionIndexes(rawSections, sectionBodyKeys(retainableSections, sess.presentResultRepairDraft.get()?.sections))
      : [];
    const unkeptFault = retainableSections && unkept.length > 0
      ? [keepTextFault(retainableSections, !leaves.sectionTextLeaves, unkept.map(index => `sections.${index}`), sess.resultGraph?.nodeIds[0])]
      : [];
    const heldDraft = sess.presentResultRepairDraft.get();
    const rejections = [schemaFault, ...unkeptFault, ...unknownRemoveFaults({ remove_sections: isRecord(input) ? input.remove_sections : undefined }, retainableSections, heldDraft), ...callFaults(input, s, sess, graphEdits)];
    const coverageFault = presentResultStage === 'synthesis'
      ? rawNoteCoverageFault(input, sess, model, schemaFault)
      : undefined;
    if (coverageFault) rejections.push(coverageFault);
    const failedPaths = [...new Set(rejections.flatMap(rejection => rejection.issuePaths ?? []))];
    const repair = holdRejectedPresentResult(sess.presentResultRepairDraft, input, failedPaths, retainableSections, graphEdits, model.identifierCaseSensitive);
    const authorization = sess.presentResultRepairDraft.getAuthorization();
    const held = sess.presentResultRepairDraft.get();
    let resend: Resend | undefined;
    if (held && authorization) {
      // A key the served schema lacks is no field to send.
      const served = new Set(Object.keys(schema.shape));
      const failedKeySet = new Set(failedPaths.map(path => path.split('.')[0]).filter(key => served.has(key)));
      const retryFields = repair
        ? authorization.fields
        : REPAIRABLE_FIELDS.filter(field => failedKeySet.has(field)
          || (authorization.fields.includes(field) && (field === 'sections'
            ? (!retainableSections && (authorization.sectionOrder ? (held.sections?.length ?? 0) < authorization.sectionOrder.length : !(held.sections?.length)))
            : held[field] === undefined)));
      // The retry requires what this rejection asks to resend: a failed field not held is never
      // dropped unsent.
      if (!repair) sess.presentResultRepairDraft.hold(held, { ...authorization, fields: retryFields });
      resend = repair?.resend;
    }
    return reject(combineToolRejections(rejections, { resend }));
  }
  input = parsed.data;

  const held = sess.presentResultRepairDraft.get();
  const authorization = sess.presentResultRepairDraft.getAuthorization();
  let presentInput: PresentResultInput;
  /**
   * Under a held draft the retry owes every field the rejection names. The call's valid fields
   * join the held draft; with none, it is unchanged. Returns the hold result, or null.
   */
  const oweFailedFields = (faults: readonly Pick<ToolRejection, 'issuePaths'>[]): { readonly resend?: Resend } | null => {
    if (!held || !authorization) return null;
    const failed = faultFields(faults);
    const repair = holdRejectedPresentResult(sess.presentResultRepairDraft, input, [...failed], retainableSections, graphEdits, model.identifierCaseSensitive);
    if (repair) return repair;
    const fields = [...authorization.fields, ...REPAIRABLE_FIELDS.filter(field => failed.has(field) && !authorization.fields.includes(field))];
    sess.presentResultRepairDraft.hold(held, { ...authorization, fields });
    return null;
  };
  if (held && authorization) {
    const patch = input as PresentResultRepairPatch;
    const textlessNewLabels = leaves.sectionTextLeaves
      ? []
      : findTextlessNewSectionLabels(
        held.sections,
        (patch.sections ?? []) as Parameters<typeof findTextlessNewSectionLabels>[1],
        retainableSections,
      );
    if (textlessNewLabels.length > 0) {
      // The call's id faults are named with it, and the retry owes every field it names.
      const others = callFaults(input, s, sess, graphEdits);
      const repair = oweFailedFields([{ issuePaths: ['sections'] }, ...others]);
      const acceptedNodeId = sess.resultGraph?.nodeIds[0];
      return reject(combineToolRejections([makeRejection({
        fault: {
          code: REJECTION_CODES.validation,
          variant: 'textless_new',
          facts: {
            kept: Boolean(repair),
            repair: repair?.resend,
          },
          typed: false,
        },
        issuePaths: ['sections'],
        errors: [{
          path: 'sections',
          code: REJECTION_CODES.sectionTextRequired,
          stated: true as const,
          ...(acceptedNodeId ? { values: [acceptedNodeId] } : {}),
        }],
      }), ...others]));
    }
    presentInput = mergePresentResultRepairPatch(
      { ...committedView, ...held }, patch, authorization,
      model.identifierCaseSensitive, retainableSections !== null,
    );
  } else {
    presentInput = mergePresentResultRepairPatch(
      committedView, input as PresentResultRepairPatch, { fields: [] },
      model.identifierCaseSensitive, retainableSections !== null,
    );
  }
  // A failed graph edit is not applied; its fault joins the validation's, so one rejection names
  // every fault.
  const graphEditViolations: PresentResultViolation[] = [];

  const isAmendment = presentResultStage === 'completed';

  const resultGraph = sess.resultGraph;
  if (!resultGraph) {
    return reject(makeRejection({ fault: { code: REJECTION_CODES.missingResultGraph } }));
  }

  let resolvedNodeIds: string[] = [...resultGraph.nodeIds];
  let resolvedEdges: [string, string, string][] = [...resultGraph.edges];
  // A completed-phase graph edit changes the rendered view, so its ids and edges commit with
  // it.
  let graphEdited = false;

  const normalized = normalizePresentResultNodeIds(presentInput, modelNodeMap, model.identifierCaseSensitive);
  presentInput = normalized.input;
  logNormalizations(s.logger, 'present_result', normalized.normalizations);

  const unknownEdit = (field: 'add_node_ids' | 'prune_node_ids', ids: readonly string[], routes?: readonly string[]): PresentResultViolation => {
    // Every id the model lacks has its path; the first one's check facts cover the field.
    const unknownAt = ids.flatMap((id, at) => (resolveModelNodeId(id, modelNodeMap, model.identifierCaseSensitive) ? [] : [at]));
    const index = unknownAt[0]!;
    const capped = routes ? cappedAcceptedIds(routes, ids[index]) : undefined;
    const paths = unknownAt.map(at => `${field}.${at}`);
    const pointers = unknownAt.map(at => jsonPointer([field, at]));
    return {
      field,
      messages: [`${pointers.join(', ')}: ${UNKNOWN_ID_TEXT.reason}`],
      historyReason: { text: UNKNOWN_ID_TEXT.reason, paths, code: REJECTION_CODES.validation },
      ...(routes ? {} : { hint: UNKNOWN_ID_TEXT.hint }),
      repairFields: [field],
      paths,
      ...(capped ? { checks: [{ path: `${field}.${index}`, accepts: capped.ids, ...(capped.omitted > 0 ? { omitted: capped.omitted } : {}) }] } : {}),
    };
  };
  const graphEditFaults = (): ToolRejection[] => graphEditViolations.map(violation => makeRejection({
    fault: {
      code: REJECTION_CODES.validation,
      variant: 'messages',
      facts: { reason: violation.messages.join('\n'), ...(violation.hint ? { hint: violation.hint } : {}) },
      typed: false,
    },
    issuePaths: [...violation.paths],
    historyReasons: violation.historyReason ? [violation.historyReason] : undefined,
    ...(violation.checks ? { checks: [...violation.checks] } : {}),
  }));
  /** A fault found after the graph edits joins the call's id faults in one rejection. */
  const rejectWithCallFaults = (...found: ToolRejection[]): ToolResult => {
    const faults = [...found, ...callFaults(input, s, sess, false), ...graphEditFaults()];
    oweFailedFields(faults);
    return reject(combineToolRejections(faults));
  };

  const rejectDisconnected = (origin: string, ids: string[], connectors: string[]) =>
    rejectWithCallFaults(makeRejection({
      fault: {
        code: REJECTION_CODES.validation,
        variant: 'disconnected',
        facts: { count: ids.length, connecting: connectors.length, ids: quoteIds(ids), origin, connectors: quoteIds(connectors) },
        typed: false,
      },
      ...(graphEdits ? { issuePaths: ['add_node_ids', 'prune_node_ids'] } : {}),
    }));

  if (presentInput.add_node_ids?.length) {
    const currentSet = new Set(resolvedNodeIds);
    const toAdd = [...new Set(presentInput.add_node_ids)].filter(id => !currentSet.has(id));
    const engine = sess.stateMachine;
    const scope = engine ? new Set(engine.toJSON().scopeNodeIds) : null;
    const requestedView = new Set([...currentSet, ...toAdd]);
    const outOfScope = engine && scope
      ? toAdd.filter(id => !scope.has(id) && !engine.provesFollowUpNode(id, requestedView))
      : [];
    if (presentInput.add_node_ids.some(id => !modelNodeMap.has(id))) {
      graphEditViolations.push(unknownEdit('add_node_ids', presentInput.add_node_ids));
    } else if (outOfScope.length > 0) {
      // A reviewed writer hidden from the preview can be restored with its connecting path.
      const hidden = scope && engine && outOfScope.every(id => engine.provesFollowUpNode(id, scope));
      const connectors = hidden && resultGraph.originNodeId
        ? findConnectingViewNodes([...requestedView], outOfScope, resultGraph.originNodeId, model.edges)
        : [];
      if (resultGraph.originNodeId && connectors.length && connectors.every(id => scope?.has(id))) {
        return rejectDisconnected(resultGraph.originNodeId, outOfScope, connectors);
      }
      graphEditViolations.push({
        field: 'add_node_ids',
        messages: [`/add_node_ids names ${outOfScope.length} object(s) outside the approved exploration scope that need new analysis.`],
        hint: 'If the user asked to add these objects, call lineage_start_exploration with the origin and the goal, for the user to approve. Otherwise do not render them: name them in your chat answer and ask which to add.',
        repairFields: ['add_node_ids'],
        paths: ['add_node_ids'],
      });
    } else {
      resolvedNodeIds.push(...toAdd);
      const newSet = new Set(resolvedNodeIds);
      resolvedEdges = edgesAmong(model, newSet);
      graphEdited = true;
    }
  }

  if (presentInput.prune_node_ids?.length) {
    if (presentInput.prune_node_ids.some(id => !modelNodeMap.has(id))) {
      // The view's nodes other than the origin are the ids a prune accepts (feedback 2).
      graphEditViolations.push(unknownEdit('prune_node_ids', presentInput.prune_node_ids, resolvedNodeIds.filter(node => node !== resultGraph.originNodeId)));
    } else {
      const pruned = prunePreserveOnly(resolvedNodeIds, resolvedEdges, presentInput.prune_node_ids);
      resolvedNodeIds = pruned.nodeIds;
      resolvedEdges = pruned.edges;
      graphEdited = true;
    }
  }

  if (resultGraph.originNodeId) {
    if (!resolvedNodeIds.includes(resultGraph.originNodeId)) {
      return rejectWithCallFaults(makeRejection({
        fault: { code: REJECTION_CODES.validation, variant: 'origin_missing', path: ['prune_node_ids'], facts: { origin: resultGraph.originNodeId }, typed: false },
        reasonGroup: 'plain',
      }));
    }
    const disconnected = findDisconnectedViewNodes(resolvedNodeIds, resolvedEdges, resultGraph.originNodeId);
    if (disconnected.length > 0) {
      const connecting = findConnectingViewNodes(resolvedNodeIds, disconnected, resultGraph.originNodeId, model.edges);
      return rejectDisconnected(resultGraph.originNodeId, disconnected, connecting);
    }
  }

  // Color groups kept from the committed view follow the rendered objects.
  const keptGroups = held?.highlight_groups?.length || (input as PresentResultRepairPatch).highlight_groups?.length
    ? undefined
    : committedView.highlight_groups;
  if (keptGroups) presentInput.highlight_groups = mergeHighlightGroups(keptGroups, new Set(resolvedNodeIds), resultGraph.originNodeId);

  const sentSections = presentInput.sections;
  /** Keys (sections, notes) and positions (highlight groups) of the entries a fault names. */
  const nodeIdFaultEntries = (paths: readonly string[], listed: { sections?: readonly ({ label?: string } | undefined)[]; notes?: readonly ({ node_id?: string } | undefined)[]; remove_sections?: readonly unknown[] }) => {
    const entries = { removes: new Set<string>(), sections: new Set<string>(), notes: new Set<string>(), highlight_groups: new Set<number>(), texts: new Set<'summary' | 'title' | 'intro' | 'closing'>() };
    for (const path of paths) {
      if (path === 'summary' || path === 'title' || path === 'intro' || path === 'closing') entries.texts.add(path);
      const removed = /^remove_sections\.(\d+)$/.exec(path)?.[1];
      const label = removed === undefined ? undefined : listed.remove_sections?.[Number(removed)];
      if (typeof label === 'string') entries.removes.add(sectionKey({ label }));
      const [, field, at] = /^(sections|notes|highlight_groups)\.(\d+)(?:\.node_ids?(?:\.\d+)?|\.text)?$/.exec(path) ?? [];
      const index = Number(at);
      if (field === 'highlight_groups') entries.highlight_groups.add(index);
      if (field === 'sections' && listed.sections?.[index]) entries.sections.add(sectionKey(listed.sections[index]!));
      if (field === 'notes' && listed.notes?.[index]) entries.notes.add(noteKey(listed.notes[index]!, model.identifierCaseSensitive === true));
    }
    return entries;
  };
  type FailedEntries = ReturnType<typeof nodeIdFaultEntries>;
  // The draft holds the call, not what the view derived: committed sections and color groups are
  // resolved again on the next view. A failed graph edit and a failed entry are not held; the retry
  // resends them.
  const heldDraft = (failed: FailedEntries): PresentResultInput => {
    const { sections: _resolved, ...whole } = presentInput;
    const kept: Partial<typeof whole> = whole;
    if (keptGroups) delete kept.highlight_groups;
    for (const { field } of graphEditViolations) delete kept[field as 'add_node_ids' | 'prune_node_ids'];
    // A text that failed its check is not held: the retry resends it.
    for (const field of failed.texts) delete kept[field];
    const sections = failed.sections.size > 0 ? sentSections?.filter(sec => !failed.sections.has(sectionKey(sec))) : sentSections;
    const notes = failed.notes.size > 0 ? kept.notes?.filter(note => !failed.notes.has(noteKey(note, model.identifierCaseSensitive === true))) : kept.notes;
    const highlight_groups = failed.highlight_groups.size > 0 ? kept.highlight_groups?.filter((_, index) => !failed.highlight_groups.has(index)) : kept.highlight_groups;
    const remove_sections = failed.removes.size > 0 ? kept.remove_sections?.filter(label => !failed.removes.has(sectionKey({ label }))) : kept.remove_sections;
    const draft = { ...kept, ...(sections ? { sections } : {}), ...(notes ? { notes } : {}), ...(highlight_groups ? { highlight_groups } : {}), ...(remove_sections ? { remove_sections } : {}) };
    // An emptied list is no held list.
    for (const field of ['sections', 'notes', 'highlight_groups'] as const) if (failed[field].size > 0 && draft[field]?.length === 0) delete draft[field];
    if (failed.removes.size > 0 && draft.remove_sections?.length === 0) delete draft.remove_sections;
    return draft as PresentResultInput;
  };
  const heldOrder = (failed: FailedEntries) => (failed.sections.size > 0 && sentSections
    ? { sectionOrder: sentSections.map(sectionKey) }
    : {});
  /**
   * The index the call sent each entry of a merged keyed list at (unsent entries follow). A fault
   * names the call's index, not the entry's place in the merged list.
   */
  const callIndexes = <T extends object>(merged: readonly T[] | undefined, sent: unknown, keyOf: (entry: T) => string, asHeld = false): number[] => {
    if (asHeld || !Array.isArray(sent)) return (merged ?? []).map((_, index) => index);
    const sentKeys = (sent as T[]).map(keyOf);
    let unsent = sentKeys.length;
    return (merged ?? []).map(entry => { const at = sentKeys.indexOf(keyOf(entry)); return at >= 0 ? at : unsent++; });
  };
  /** The list in the order of its call indexes, for the validator that names them. */
  const inCallOrder = <T>(list: readonly T[] | undefined, indexes: readonly number[]): T[] | undefined =>
    list && list.map((_, index) => index).sort((x, y) => indexes[x]! - indexes[y]!).map(index => list[index]!);
  /** The list placed at its call indexes; an index the call sent no entry for stays empty. */
  const atCallIndex = <T>(list: readonly T[] | undefined, indexes: readonly number[]): T[] | undefined => {
    if (!list) return undefined;
    const placed: T[] = [];
    list.forEach((entry, index) => { placed[indexes[index]!] = entry; });
    return placed;
  };
  /** A leaf indexes the held list: its section is found by key; a dropped section has no leaf. */
  const heldLeaves = (leaves: PresentResultRepairAuthorization['sectionTextLeaves'], listed: readonly ({ label?: string } | undefined)[] | undefined, draft: PresentResultInput) => {
    const keys = (draft.sections ?? []).map(sectionKey);
    const mapped = leaves?.flatMap(leaf => {
      const key = sectionKey(listed?.[leaf.index] ?? {});
      const index = keys[leaf.index] === key ? leaf.index : keys.indexOf(key);
      return index < 0 ? [] : [{ ...leaf, index }];
    });
    return mapped?.length ? mapped : undefined;
  };
  // The sent labels, not the merged draft: a held-draft merge has already applied its removes.
  const unknownRemoves = unknownRemoveFaults(input as { remove_sections?: unknown }, retainableSections, held);
  if (unknownRemoves.length > 0) return rejectWithCallFaults(...unknownRemoves);
  if (retainableSections) {
    const retained = resolveRetainedSections(presentInput.sections, presentInput.remove_sections, retainableSections, new Set(resolvedNodeIds));
    if (retained.unknownLabels.length > 0) {
      return rejectWithCallFaults(keepTextFault(retainableSections, !leaves.sectionTextLeaves, ['sections'], resolvedNodeIds[0]));
    }
    const keptCount = retained.sections.length - (presentInput.sections ?? []).filter(sec => typeof sec.text === 'string' && sec.text.trim().length > 0).length;
    if (keptCount > 0) {
      s.logger.debug(`[Presentation] ${keptCount} of ${retained.sections.length} section(s) kept from the committed report — run=${sess.explorationRunId ?? '(none)'}`);
    }
    presentInput.sections = retained.sections;
  }

  if (held && authorization) {
    // The merged draft is checked as the call that sends it whole, with nothing held; the merge
    // has applied its removals.
    const fullStage = PresentResultDraftSchema.check(presentResultHeldCheck(null, null, null)).safeParse({ ...presentInput, remove_sections: undefined });
    if (!fullStage.success) {
      const failed = new Set(fullStage.error.issues.map(issue => String(issue.path[0] ?? '')));
      const owed = new Set<string>([
        ...failed,
        ...authorization.fields.filter(field => presentInput[field] === undefined),
      ]);
      // The call's evidence and node-id faults join the schema faults, at the call's own pointers:
      // no fault waits for the next reply.
      const otherFaults = [...callFaults(input, s, sess, false), ...graphEditFaults()];
      const failedEntries = nodeIdFaultEntries(otherFaults.flatMap(fault => fault.issuePaths ?? []), input as PresentResultRepairPatch);
      for (const field of faultFields(otherFaults)) owed.add(field);
      const fields = REPAIRABLE_FIELDS.filter(field => owed.has(field));
      const draft = heldDraft(failedEntries);
      const sectionsHeld = (draft.sections?.length ?? 0) > 0;
      const sectionTextLeaves = sectionsHeld ? heldLeaves(sectionTextLeavesFromIssues(fullStage.error.issues), presentInput.sections, draft) : undefined;
      sess.presentResultRepairDraft.hold(draft, {
        fields,
        ...heldOrder(failedEntries),
        ...(sectionTextLeaves ? { sectionTextLeaves } : {}),
      });
      const schemaFault = rejectionFromZodError(fullStage.error, {
        code: REJECTION_CODES.invalidInput,
        input: presentInput,
        schema,
        jsonSource: rawInput,
      });
      return reject(otherFaults.length > 0 ? combineToolRejections([schemaFault, ...otherFaults]) : schemaFault);
    }
  }

  const sectionAt = callIndexes(presentInput.sections, (input as PresentResultRepairPatch).sections, sectionKey, leaves.sectionTextLeaves !== undefined);
  const notesAt = callIndexes(presentInput.notes, (input as PresentResultRepairPatch).notes, note => noteKey(note, model.identifierCaseSensitive === true));
  const scan: EvidenceScan = { unknown: [], malformed: [] };
  const { blocks: evidenceBlocks } = assignEvidenceIds(sess.memory.getResult().detail_slots);
  const sources = new Map<string | number, Map<number, string>>();
  let renderInput: PresentResultInput = presentInput;
  if (presentInput.sections?.length) {
    const expand = (text: string, fieldPath: string, field: string | number = fieldPath): string => {
      const owners = new Map<number, string>();
      const expanded = expandChecked(text, fieldPath, evidenceBlocks, scan, owners);
      if (owners.size) sources.set(field, owners);
      return expanded;
    };
    const expandOptional = (text: string | undefined, fieldPath: string): string | undefined =>
      text === undefined ? text : expand(text, fieldPath);
    renderInput = {
      ...presentInput,
      title: expandOptional(presentInput.title, 'title'),
      intro: expandOptional(presentInput.intro, 'intro'),
      closing: expandOptional(presentInput.closing, 'closing'),
      sections: presentInput.sections.map((sec, index) => {
        const expanded = expand(sec.text, `sections.${sectionAt[index]}.text`, index);
        return expanded === sec.text ? sec : { ...sec, text: expanded };
      }),
    };
    const slotChars = sess.memory.getResult().detail_slots
      .reduce((total, slot) => total + slot.sections.reduce((sum, section) => sum + section.text.length, 0), 0);
    const coverage = evidenceCoverage(evidenceBlocks, [renderInput.title, renderInput.intro, renderInput.closing, ...(renderInput.sections ?? []).map(sec => sec.text)].filter((text): text is string => text !== undefined));
    s.logger.debug(
      `[Presentation] retention — slotChars=${slotChars} sectionChars=${presentInput.sections.reduce((sum, sec) => sum + sec.text.length, 0)} ` +
      `sections(nodes:chars)=[${presentInput.sections.map(sec => `${sec.node_ids?.length ?? 0}:${sec.text.length}`).join(', ')}] ` +
      `fences served=${coverage.served} shown=${coverage.served - coverage.unusedIds.length} unused=[${coverage.unusedIds.join(', ')}]`,
    );
  }

  s.logger.debug(`presentResult section[0] preview: ${trunc(renderInput.sections?.[0]?.text ?? '(empty)', 200)}`);

  const renderedNodeIds = new Set(resolvedNodeIds);
  const detailSlotIds = sess.memory.notedNodeIds;
  const unrenderedSlotIds = findUnrenderedDetailSlotIds(
    requiredDetailSlotIds(detailSlotIds, renderedNodeIds),
    renderInput,
  );
  if (unrenderedSlotIds.length > 0) {
    s.logger.debug(`[Presentation] ${unrenderedSlotIds.length} of ${sess.memory.slotCount} detail slot(s) reached no section — ${trunc(unrenderedSlotIds.join(', '), 200)}`);
  }

  let assembledBadges: Array<{ node_id: string; text: string }> = [];
  let assembledDescription: string | undefined = undefined;
  if (renderInput.sections?.length) {
    const nodeMap = getModelNodeMap(model);
    const columnChainPreface = resultGraph.columnAspect
      ? buildColumnChainPreface(resultGraph.columnAspect.edges, nodeMap, model.identifierCaseSensitive,
        { node: resultGraph.originNodeId!, columns: resultGraph.columnAspect.target_columns ?? [] })
      : undefined;
    const assembled = orderAndAssemble(
      renderInput.sections,
      {
        title: renderInput.title,
        intro: renderInput.intro,
        closing: renderInput.closing,
        nodeMap,
        sources,
        blocks: evidenceBlocks,
        getDdl: id => sess.columnStore.getDdl(id),
        ...(columnChainPreface ? { preface: columnChainPreface } : {}),
      },
    );
    assembledBadges = assembled.badges;
    assembledDescription = assembled.description;
    if (assembled.droppedSectionLinks.length > 0) {
      s.logger.debug(`[Presentation] ${assembled.droppedSectionLinks.length} duplicate section link(s) dropped (first section keeps the badge) — ${trunc(assembled.droppedSectionLinks.map(d => `${d.node_id}: "${d.dropped_from}" → kept in "${d.kept_in}"`).join(', '), 300)}`);
    }
  }

  s.logger.info(
    `[Presentation] Output assembled — sections=${presentInput.sections?.length ?? 0} badges=${assembledBadges.length} desc=${assembledDescription?.length ?? 0}chars classification=${sess.classification ?? '(none)'} slots=${sess.memory.slotCount} slotsUnrendered=${unrenderedSlotIds.length}`
  );
  s.logger.debug(`[Presentation] Output assembled title="${trunc(presentInput.title ?? '(none)', 60)}"`);

  const linkedIds = new Set((renderInput.sections ?? []).flatMap(sec => sec.node_ids ?? []));
  const callNotedIds = (renderInput.notes ?? []).map(note => note.node_id);
  const retainedNotes = isAmendment
    ? resultGraph.notes?.filter(note => renderedNodeIds.has(note.nodeId) && note.summary)
    : undefined;
  const notedIds = new Set([...callNotedIds, ...(retainedNotes ?? []).map(note => note.nodeId)]);
  const prunedIds = (resultGraph.node_states ?? [])
    .filter(state => state.action === 'prune').map(state => state.nodeId);
  const ctChainIds = new Set(requiredCtChainNodeIds(
    resultGraph.columnAspect?.edges ?? [], resolvedNodeIds, [...detailSlotIds, ...prunedIds],
    id => schemaKey(id, model.identifierCaseSensitive),
  ));
  const externalViolations: PresentResultViolation[] = [...graphEditViolations, ...scan.malformed];
  // A column-trace follow-up serves no graph edit, so a committed link the render lost leaves an
  // unlinked fixed object. The call is rejected, and its retry owes the summary sentence. Known
  // trade-off: any dropped committed link owes it, requested or not; the sentence stays true.
  const committedLinks = new Set((retainableSections ?? []).flatMap(sec => sec.node_ids ?? []));
  const unlinked = isAmendment && !graphEdits ? resolvedNodeIds.filter(id => committedLinks.has(id) && !linkedIds.has(id)) : [];
  if (unlinked.length > 0) {
    sess.presentResultRepairDraft.markOwed();
    // Any section this call sends takes the ids ({@link linkedIds}); a call that sends none is
    // pointed at its first entry. The pointers are feedback 2's fact.
    const sent = isRecord(input) && Array.isArray(input.sections) ? input.sections.length : 0;
    const sections = Array.from({ length: Math.max(sent, 1) }, (_, at) => `sections.${at}.node_ids`);
    // A lost committed link failed its check and is not held: a retry keeps the committed body and
    // link by sending the section of the same label, or by removing it with its replacements.
    const lost = new Set(unlinked);
    const committedKeys = new Set((retainableSections ?? []).map(sectionKey));
    const lostKeys = new Set((retainableSections ?? []).filter(sec => (sec.node_ids ?? []).some(id => lost.has(id))).map(sectionKey));
    const callRemoves = isRecord(input) && Array.isArray(input.remove_sections) ? input.remove_sections : [];
    const failedRemoves = callRemoves.flatMap((label, at) => (typeof label === 'string' && lostKeys.has(sectionKey({ label })) ? [`remove_sections.${at}`] : []));
    const failedSections = (presentInput.sections ?? []).flatMap((sec, index) => (
      lostKeys.has(sectionKey(sec)) || (failedRemoves.length > 0 && !committedKeys.has(sectionKey(sec))) ? [`sections.${sectionAt[index]}`] : []));
    externalViolations.push({
      field: 'sections',
      messages: [`/sections/*/node_ids: the committed link of ${quoteIds(unlinked)} is missing and the objects of this preview are fixed. Link each id in node_ids of any section this call sends.`],
      repairFields: ['sections'],
      paths: ['sections', ...failedSections, ...failedRemoves],
      entryIds: unlinked,
      faults: [{ path: 'sections', code: REJECTION_CODES.validation, variant: 'link_fixed', stated: true, values: unlinked }],
      checks: sections.map(path => ({ path, accepts: unlinked })),
    });
  }
  if (sess.presentResultRepairDraft.owed && !presentInput.summary?.includes(OBJECTS_FIXED_TEXT)) {
    const linkedSections = renderInput.sections?.length ?? 0;
    externalViolations.push({
      field: 'summary',
      messages: [`/summary: include "${OBJECTS_FIXED_TEXT}" exactly, claim no change of objects, and send the other requested edits in this same call.`],
      repairFields: ['summary'],
      paths: ['summary'],
      faults: [{ path: 'summary', code: REJECTION_CODES.validation, stated: true, example: { path: 'summary', value: `${OBJECTS_FIXED_TEXT} The preview keeps all ${resolvedNodeIds.length} objects, linked in ${linkedSections} section${linkedSections === 1 ? '' : 's'}.` } }],
    });
  }
  const coverageFrom = externalViolations.length;
  const ctNodesMissingBoth = [...ctChainIds].filter(id => !linkedIds.has(id) && !notedIds.has(id));
  if (ctNodesMissingBoth.length > 0) {
    externalViolations.push({
      field: 'sections',
      messages: [
        `/sections or /notes: CT column-chain node(s) missing from final presentation: ${quoteIds(ctNodesMissingBoth)}.`,
        'For each one: add one grounded /notes entry and link the id in /sections/*/node_ids. Tables carry their column-chain columns, direct or indirect, even when they have no detail slot.',
      ],
      repairFields: ['sections', 'notes'],
      paths: ['sections', 'notes'],
      entryIds: ctNodesMissingBoth,
      // At /notes, its other home, so its step stays apart from a detail slot's /sections step.
      faults: [{ path: 'notes', code: REJECTION_CODES.chainNodeUncovered, stated: true, values: ctNodesMissingBoth }],
    });
  }
  if (unrenderedSlotIds.length > 0) {
    const repairFields: PresentResultViolation['repairFields'] = unrenderedSlotIds.some(id => !notedIds.has(id)) ? ['sections', 'notes'] : ['sections'];
    externalViolations.push({
      field: 'sections',
      messages: [
        `Detail slot(s) reached no section: ${quoteIds(unrenderedSlotIds)}.`,
        'Add each id to a section\'s node_ids, write that object\'s captured findings into the same section\'s text and give it one grounded /notes entry.',
      ],
      repairFields,
      paths: repairFields,
      entryIds: unrenderedSlotIds,
      faults: [{ path: 'sections', code: REJECTION_CODES.sectionNodeUncovered, stated: true, values: unrenderedSlotIds }],
    });
  }
  // An invalid link or note ID defers general coverage until the retry. CT chain coverage still
  // reports a missing link or note in the same response.
  const namedIds = new Set(externalViolations.flatMap(violation => violation.entryIds ?? []));
  const allIdsInView = [...linkedIds, ...callNotedIds].every(id => renderedNodeIds.has(id));
  const unnamedIds = resolvedNodeIds.filter(id => !namedIds.has(id) && (allIdsInView || ctChainIds.has(id)));
  externalViolations.push(
    ...nodeCoverageFault(unnamedIds.filter(id => !linkedIds.has(id) && !notedIds.has(id)), 'both'),
    ...missingNoteCoverage(unnamedIds, linkedIds, notedIds),
    ...nodeCoverageFault(unnamedIds.filter(id => !linkedIds.has(id) && notedIds.has(id)), 'section'),
  );
  // A section the last rejection did not hold (it failed a check) and this call does not send is
  // the cause of the coverage gap: the first coverage line states it.
  const sentKeys = new Set((presentInput.sections ?? []).map(sectionKey));
  const unheld = (heldAuthorization?.sectionOrder ?? []).filter(key => !sentKeys.has(key));
  const firstGap = externalViolations[coverageFrom];
  if (unheld.length > 0 && firstGap) {
    externalViolations[coverageFrom] = { ...firstGap, messages: [...firstGap.messages, `Section(s) not held because a check failed: ${quoteIds(unheld)}. For each one: send it again or leave it out.`] };
  }
  externalViolations.push(...unknownEvidenceViolation(scan, evidenceBlocks));

  let smSnapshot: SmState | null | undefined;
  const nodeIdState: PresentNodeIdStateLookup = (nodeId): PresentNodeIdState => {
    if (!modelNodeMap.has(nodeId)) return 'not_in_model';
    if (smSnapshot === undefined) smSnapshot = sess.stateMachine?.toJSON() ?? null;
    if (!smSnapshot) return 'out_of_scope';
    if (smSnapshot.removedSet.includes(nodeId)) return 'pruned';
    if ((smSnapshot.renderDroppedNodeIds ?? []).includes(nodeId)) return 'render_dropped';
    if (smSnapshot.scopeNodeIds.includes(nodeId)) return 'in_scope_undispositioned';
    return 'out_of_scope';
  };
  const callSections = inCallOrder(renderInput.sections, sectionAt);
  const callNotes = inCallOrder(renderInput.notes, notesAt);
  // What the validator's pointers index: the entries at the index the call sent them.
  const sectionsAtCall = atCallIndex(renderInput.sections, sectionAt);
  const notesAtCall = atCallIndex(renderInput.notes, notesAt);
  const validation = validatePresentResult(
    { ...renderInput, ...(callSections ? { sections: callSections } : {}), ...(callNotes ? { notes: callNotes } : {}) },
    resolvedNodeIds, assembledBadges, assembledDescription, externalViolations, graphEdits, nodeIdState,
    { sections: inCallOrder(sectionAt, sectionAt), notes: inCallOrder(notesAt, notesAt) },
  );

  if (!validation.success) {
    let resend: Resend | undefined;
    if (validation.repairable) {
      const paths = validation.rejection.issuePaths ?? [];
      // Under a held draft `presentInput` is the merged draft, not a call's own fields; the paths
      // index the call's order.
      const scopedHint = scan.malformed.length > 0 && !held
        ? holdRejectedPresentResult(
          sess.presentResultRepairDraft,
          { ...presentInput, sections: atCallIndex(presentInput.sections, sectionAt) },
          paths,
          retainableSections,
          graphEdits,
          model.identifierCaseSensitive,
        )
        : null;
      if (scopedHint) {
        resend = scopedHint.resend;
      } else {
        const narrowLeaves = held
          ? leafRepairsFromPaths(
            paths,
            leaves.highlightLabelIndexes ? presentInput.highlight_groups : undefined,
            leaves.sectionTextLeaves || scan.malformed.length > 0 ? sectionsAtCall : undefined,
          )
          : {};
        const { highlightLabelIndexes } = narrowLeaves;
        // A text its repair authorizes by index stays held; any other failed text is resent.
        const failedEntries = nodeIdFaultEntries(narrowLeaves.sectionTextLeaves ? paths.filter(path => !path.endsWith('.text')) : paths, { sections: sectionsAtCall, notes: notesAtCall, remove_sections: isRecord(input) && Array.isArray(input.remove_sections) ? input.remove_sections : undefined });
        const draft = heldDraft(failedEntries);
        const sectionTextLeaves = heldLeaves(narrowLeaves.sectionTextLeaves, sectionsAtCall, draft);
        sess.presentResultRepairDraft.hold(draft, {
          fields: validation.repairFields,
          ...heldOrder(failedEntries),
          ...(highlightLabelIndexes ? { highlightLabelIndexes } : {}),
          ...(sectionTextLeaves ? { sectionTextLeaves } : {}),
        });
      }
    }
    return reject(validation.rejectionWith(resend));
  }

  const runId = sess.explorationRunId ?? sess.id;
  const renderedNotes = isAmendment
    ? mergeAmendedNotes(retainedNotes, validation.notes)
    : validation.notes.map(n => ({ nodeId: n.node_id, text: n.caption }));
  // Merged after validation: rejection paths and the held draft name only the sent groups.
  const highlightGroups = committedView.highlight_groups && !keptGroups
    ? mergeHighlightGroups(committedView.highlight_groups, renderedNodeIds, resultGraph.originNodeId, validation.highlight_groups)
    : validation.highlight_groups;
  const aiMetadata: PresentationArtifact['aiMetadata'] = {
    ...buildPreviewMetadata({ ...validation, highlight_groups: highlightGroups, notes: renderedNotes }, { modelName: sess.modelName ?? 'unknown', runId }),
    ...(resultGraph.columnAspect ? {
      columnAspect: {
        edges: resultGraph.columnAspect.edges.map(e => ({
          hopNode:  e.hop_node,
          fromNode: e.from_node,
          toNode:   e.to_node,
          fromCol:  e.from_col,
          toCol:    e.to_col,
          ...(e.transforms ? { transforms: e.transforms } : {}),
          ...(e.note ? { note: e.note } : {}),
          ...(e.indirect ? { indirect: e.indirect } : {}),
        })),
      },
      nodeVerdicts: buildColumnAspectNodeVerdicts(validation.node_ids, resultGraph.columnAspect, resultGraph.node_states, model.identifierCaseSensitive),
    } : {}),
  };
  const checkpoint = sess.stateMachine?.toJSON();
  const committedSections = Array.isArray(renderInput.sections)
    ? renderInput.sections.map(sec => ({ label: sec.label, node_ids: [...(sec.node_ids ?? [])] }))
    : undefined;
  const artifact: PresentationArtifact = {
    name: validation.name,
    nodeIds: [...validation.node_ids],
    aiMetadata,
    ...(committedSections ? { sections: committedSections } : {}),
    ...(checkpoint ? { runId, checkpoint } : {}),
  };

  let autoDispatched = false;
  let previewFailure: 'preview_post_failed' | 'preview_dispatch' | null = null;
  s.signal?.throwIfAborted();
  try {
    const delivery = await s.deliverPreview(
      { type: 'ai-view-preview', name: validation.name, nodeIds: validation.node_ids, aiMetadata },
    );
    autoDispatched = delivery === 'delivered';
    // A cancel ends the turn, but a preview the canvas already shows is committed first so the
    // session matches the screen; an undrawn preview is dropped.
    if (!autoDispatched) s.signal?.throwIfAborted();
    if (delivery === 'post_failed') {
      s.logger.warn('AI preview post failed');
      previewFailure = 'preview_post_failed';
    }
  } catch (error) {
    if (isCancellationOutcome(error, s.signal)) throw error;
    s.logger.warn(`AI preview dispatch failed: ${error instanceof Error ? error.name : 'Error'}`);
    previewFailure = 'preview_dispatch';
  }

  const repeatedSuccess = sess.presentResultCalledThisTurn;
  sess.commitPresentResultSuccess(artifact, autoDispatched);
  // The latest present decides the recorded delivery outcome.
  if (previewFailure) sess.markSynthesisRenderDegraded(previewFailure);
  else sess.clearPreviewDeliveryDegraded();
  if (isAmendment || graphEdited) {
    resultGraph.nodeIds = resolvedNodeIds;
    resultGraph.edges = resolvedEdges;
  }
  resultGraph.notes = renderedNotes.map(n => ({ nodeId: n.nodeId, summary: n.text }));
  resultGraph.description = validation.description ?? undefined;
  resultGraph.summary = validation.summary ?? undefined;
  resultGraph.title = renderInput.title ?? undefined;
  resultGraph.intro = renderInput.intro ?? undefined;
  resultGraph.closing = renderInput.closing ?? undefined;
  if (Array.isArray(renderInput.sections)) {
    resultGraph.sections = renderInput.sections.map(sec => ({ label: sec.label, node_ids: sec.node_ids, text: sec.text }));
    resultGraph.sectionsRunId = sess.explorationRunId ?? undefined;
  }
  if (repeatedSuccess) {
    s.logger.debug(`[Presentation] repeated present_result in one turn (success #${sess.presentResultAttemptCountThisTurn}) — single-shot guard may have regressed`);
  }

  s.logger.debug(`AI view name="${trunc(validation.name, 60)}"`);
  s.logger.info(`AI view displayed — nodes=${validation.node_ids.length} sections=${presentInput.sections?.length ?? 0} highlights=${highlightGroups.length} badges=${validation.badges.length} classification=${sess.classification ?? '(none)'} attempts=${sess.presentResultAttemptCountThisTurn}`);
  return s.logAndReturn('lineage_present_result', {}, rawInput);
}

/**
 * Maps merged-sections validation issues to the indexed `label`/`text` leaves a repair may replace.
 * Only issues under `sections[<number>]` qualify; the leaf is `text` when the path names it, else
 * `label`.
 *
 * @returns The leaves, or `undefined` when no issue addresses an indexed section, so the caller
 *   holds a fields-only repair.
 */
function sectionTextLeavesFromIssues(
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): Array<{ index: number; fields: Array<'label' | 'text'> }> | undefined {
  const byIndex = new Map<number, Set<'label' | 'text'>>();
  for (const { path } of issues) {
    const index = path[1];
    if (path[0] !== 'sections' || typeof index !== 'number' || !Number.isInteger(index) || index < 0) continue;
    const field = path[2] === 'text' ? 'text' : 'label';
    const fields = byIndex.get(index) ?? new Set();
    fields.add(field);
    byIndex.set(index, fields);
  }
  if (byIndex.size === 0) return undefined;
  return [...byIndex].sort(([a], [b]) => a - b).map(([index, fields]) => ({ index, fields: [...fields].sort() }));
}
