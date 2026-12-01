/**
 * Executes validation, assembly and persistence for `lineage_present_result`. Provider-neutral
 * validation and assembly helpers stay in the sibling `presentResult.ts`; this handler owns session
 * persistence and the validated webview effect. Raw arguments are admitted once against the same
 * live stage/repair schema the provider sees, before normalization or held-content merge.
 * Cancellation and effect serialization stay in the registry wrapper.
 */
import { type AiSession } from '../../session/session';
import { trunc, sanitizeForLog } from '../../../utils/log';
import { schemaKey } from '../../../utils/sql';
import {
  validatePresentResult, orderAndAssemble, buildPreviewMetadata, findDisconnectedViewNodes, findConnectingViewNodes,
  findBareNonPrunedNodes, findUnrenderedDetailSlotIds, requiredDetailSlotIds, buildColumnChainPreface,
  mergePresentResultRepairPatch,
  holdRejectedPresentResult,
  leafRepairsFromPaths,
  requiredCtChainNodeIds,
  findTextlessNewSectionLabels,
  unkeptSectionIndexes,
  unknownRemoveIndexes,
  unknownNoteRemoveIndexes,
  sectionBodyKeys,
  noteKey,
  type PresentResultRepairAuthorization,
  leafRepairsSent,
  sectionKey,
  presentResultRepairInstruction,
  assignEvidenceIds,
  expandEvidenceRefs,
  evidenceCoverage,
  cappedAcceptedIds,
  mergedFaults,
  type PresentResultViolation,
  type PresentResultInput,
  type PresentResultRepairPatch,
  type PresentResultStage,
  type PresentNodeIdState,
  type PresentNodeIdStateLookup,
} from '../../tools/presentResult';
import { PRESENT_RESULT_GRAPH_EDIT_FIELDS, PRESENT_RESULT_REPAIR_FIELDS, normalizePresentSectionLabel, presentResultSchemaForPhase, type PresentResultRepairField } from '../../tools/toolSchemas';
import { edgeApiType } from '../../support/aiPresenter';
import { prunePreserveOnly } from '../../support/viewPrune';
import { resolveModelNodeId, resolveModelNodeIds } from '../../support/inputNormalization';
import { combineToolRejections, EVIDENCE_ID_TEXT, jsonPointer, makeRejection, rejectionFromZodError, zodFieldRepairHint, type ToolRejection } from '../../support/toolErrorEnvelope';
import { quoteIds } from '../../support/text';
import { type ToolServices, getModelNodeMap } from './toolServices';
import type { ResultGraph, PresentationArtifact } from '../../session/types';
import type { SmState } from '../../sm/navigationSnapshotSchema';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { isCancellationOutcome } from '../../support/cancellation';
import { RepairDraftStore } from '../../support/repairDraftStore';
import { toModelJsonSchema } from '../jsonSchema';

function findUncoveredCtChainNodes(
  resultGraph: AiSession['resultGraph'],
  input: PresentResultInput,
  resolvedNodeIds: string[],
  slottedNodeIds: readonly string[],
  identifierCaseSensitive = false,
): string[] {
  const lc = (id: string): string => schemaKey(id, identifierCaseSensitive);
  const pruned = (resultGraph?.node_states ?? []).filter(state => state.action === 'prune').map(state => state.nodeId);
  const required = requiredCtChainNodeIds(resultGraph?.columnAspect?.edges ?? [], resolvedNodeIds, [...slottedNodeIds, ...pruned], lc);
  if (required.length === 0) return [];

  const linked = new Set<string>();
  for (const sec of input.sections ?? []) {
    for (const id of sec.node_ids ?? []) linked.add(lc(id));
  }
  for (const note of input.notes ?? []) linked.add(lc(note.node_id));
  return required.filter(id => !linked.has(lc(id)));
}

/**
 * Merges a render that amends a committed report into a complete section array by the one keyed
 * rule a held-draft repair uses ({@link RepairDraftStore.mergeByKey}): every committed section
 * stays in its committed order, a supplied label that names one replaces it in place, `remove`
 * drops it, and a label not on file is appended. An omitted `sections` keeps the committed report.
 * A named section with empty or omitted text keeps its committed body, and omitted `node_ids` keep
 * its committed links, narrowed to nodes this render still shows so a retained section cannot
 * re-link a node the same call pruned. Supplied node ids are left alone. Committed text is stored
 * with evidence references already expanded, so a retained body keeps its SQL verbatim.
 *
 * @returns The complete sections, or the labels that have no text to send or keep.
 */
function resolveRetainedSections(
  supplied: ReadonlyArray<{ label: string; node_ids?: string[]; text?: string; remove?: boolean }> | undefined,
  committed: NonNullable<ResultGraph['sections']>,
  renderedNodeIds: ReadonlySet<string>,
): { sections: Array<{ label: string; node_ids: string[]; text: string }>; unknownLabels: string[] } {
  const base = committed.map(sec => ({
    label: sec.label,
    node_ids: sec.node_ids?.filter(id => renderedNodeIds.has(id)) ?? [],
    text: sec.text ?? '',
  }));
  const patch = (supplied ?? []).map(({ text, ...sec }) => (text?.trim() ? { ...sec, text } : sec));
  const sections = RepairDraftStore.mergeByKey(base, patch, sec => normalizePresentSectionLabel(sec.label ?? ''));
  return { sections, unknownLabels: sections.filter(sec => !sec.text).map(sec => sec.label) };
}

/**
 * The notes an amendment renders: the committed captions for nodes still shown, overlaid by this
 * call's notes by node id. The one merge both the rendered view and the committed
 * `resultGraph.notes` take, so editing one caption does not blank every other.
 */
function mergeAmendedNotes(
  committed: ReadonlyArray<{ nodeId: string; summary: string }> | undefined,
  supplied: ReadonlyArray<{ node_id: string; caption: string }>,
  renderedNodeIds: readonly string[],
): Array<{ nodeId: string; text: string }> {
  const rendered = new Set(renderedNodeIds);
  const byNode = new Map<string, string>();
  for (const note of committed ?? []) if (rendered.has(note.nodeId) && note.summary) byNode.set(note.nodeId, note.summary);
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

function captureCheckpoint(sess: AiSession, logger: ToolServices['logger']): PresentationArtifact['checkpoint'] {
  if (!sess.stateMachine) return undefined;
  try {
    return sess.stateMachine.toJSON();
  } catch (error) {
    logger.debug(`presentResult checkpoint capture skipped: ${error instanceof Error ? error.name : 'Error'}`);
    return undefined;
  }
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
function expandChecked(text: string, fieldPath: string, blocks: Parameters<typeof expandEvidenceRefs>[1], scan: EvidenceScan): string {
  const expanded = expandEvidenceRefs(text, blocks);
  scan.unknown.push(...expanded.unknownIds.map(id => ({ id, path: fieldPath })));
  if (expanded.malformedRefs.length > 0) {
    const field = fieldPath.startsWith('sections.') ? 'sections' : fieldPath as 'title' | 'intro' | 'closing';
    scan.malformed.push({
      field,
      messages: [`Unclosed SQL fence in ${jsonPointer(fieldPath.split('.'))}. Close each block with a bare triple-backtick marker; another language opener is not a closing marker. Retain every surrounding business paragraph.`],
      repairFields: [field],
      paths: [fieldPath],
    });
  }
  return expanded.text;
}

/**
 * The violation of the evidence ids that name no captured SQL block, by the fields that carry
 * them. Each carrying text is a fault of its own (`faults`, feedback 3's step); the captured ids
 * ride the checks (feedback 2).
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
      paths: [field],
      entryIds: [...new Set(own.map(({ id }) => id))],
      faults: paths.map(path => ({ path, code: REJECTION_CODES.evidenceIdUnknown, stated: true as const, ...(ids.length > 0 ? { values: [ids[0]!] } : {}) })),
      ...(ids.length > 0 ? { checks: paths.map(path => ({ path, available_routes: capped.ids, ...(capped.omitted > 0 ? { routes_omitted: capped.omitted } : {}) })) } : {}),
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
      const text = typeof section === 'object' && section !== null ? (section as { text?: unknown }).text : undefined;
      if (typeof text === 'string') expandChecked(text, `sections.${index}.text`, blocks, scan);
    });
  }
  const violations = [...scan.malformed, ...unknownEvidenceViolation(scan, blocks)];
  if (violations.length === 0) return undefined;
  const issuePaths = [...new Set(scan.malformed.flatMap(violation => violation.paths).concat(scan.unknown.map(({ path }) => path)))];
  const errors = mergedFaults(issuePaths, violations.flatMap(violation => violation.faults ?? []));
  const checks = violations.flatMap(violation => violation.checks ?? []);
  return makeRejection({
    code: REJECTION_CODES.validation,
    reason: violations.flatMap(violation => violation.messages).join('\n'),
    issuePaths,
    ...(errors ? { errors } : {}),
    ...(checks.length > 0 ? { detail: { checks } } : {}),
  });
}

/** The route to a canonical id for an add, the one id field served with no accepted-id list. */
const SEARCH_OBJECTS_HINT = 'Use lineage_search_objects to resolve canonical IDs.';

/**
 * The node ids of a call that failed the schema that name no loaded object, by pointer: a metadata
 * check that needs no valid call is reported with the schema faults, in one rejection. Graph edits
 * count when `graphEdits` (the stage serves them). The ids a field accepts ride `detail` for
 * feedback 2, once per field: the view at the first link fault of each linked field, the view without
 * its origin at the first prune fault.
 */
function rawNodeIdRejection(input: unknown, s: ToolServices, sess: AiSession, stage: PresentResultStage, graphEdits = stage === 'completed'): ToolRejection | undefined {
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
  // The first fault of each linked field: a check holds its facts for the faults of its own field, so every field the model must repair has one.
  const fieldOf = (path: string) => path.replace(/\d+/g, '*');
  const links = unknown.filter(({ path }) => !path.startsWith('prune_node_ids') && !path.startsWith('add_node_ids'))
    .filter(({ path }, at, all) => all.findIndex(other => fieldOf(other.path) === fieldOf(path)) === at);
  const check = (site: { path: string; id: unknown }, accepted: readonly string[]) => {
    const { ids, omitted } = cappedAcceptedIds(accepted, site.id);
    return { path: site.path, available_routes: ids, ...(omitted > 0 ? { routes_omitted: omitted } : {}) };
  };
  const checks = [
    ...(prune ? [check(prune, view.filter(id => id !== sess.resultGraph?.originNodeId))] : []),
    ...links.map(site => check(site, view)),
  ];
  return makeRejection({
    code: REJECTION_CODES.validation,
    reason: `${unknown.map(({ path }) => jsonPointer(path.split('.'))).join(', ')}: not an object of the loaded model after bracket/case normalization.`,
    ...(unknown.some(({ path }) => path.startsWith('add_node_ids')) ? { hint: SEARCH_OBJECTS_HINT } : {}),
    issuePaths: unknown.map(({ path }) => path),
    ...(checks.length > 0 ? { detail: checks } : {}),
  });
}

/**
 * The faults of a rejected call that need no valid call: its unknown evidence references and node
 * ids (graph edits when `graphEdits`, else they were checked as edits). They join the first fault
 * found, so one rejection names every fault.
 */
function callFaults(input: unknown, s: ToolServices, sess: AiSession, stage: PresentResultStage, graphEdits = stage === 'completed'): ToolRejection[] {
  return [rawEvidenceRejection(input, sess), rawNodeIdRejection(input, s, sess, stage, graphEdits)]
    .filter((fault): fault is ToolRejection => fault !== undefined);
}

/**
 * The rejection of a section that keeps text for a label the committed report has no body for. It
 * offers the text route only when the served `sections` schema takes text (`textServed`).
 */
function keepTextFault(
  labels: readonly string[],
  committed: NonNullable<ResultGraph['sections']>,
  textServed: boolean,
  issuePaths: string[] = ['sections'],
  acceptedNodeId?: string,
): ToolRejection {
  const route = `use a label from the committed report: ${quoteIds(committed.map(sec => sec.label))}.`;
  return makeRejection({
    code: REJECTION_CODES.validation,
    reason: `sections[] asks to keep text for ${quoteIds(labels)}, which the committed report has no body for.`,
    hint: textServed ? `Send that section with its own text, or ${route}` : `${route[0]!.toUpperCase()}${route.slice(1)}`,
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
 * The faults of the `remove` entries the call sent that name no label or note of what holds them: a section needs
 * a committed report or a held draft, a note a held draft. A source the call has none of builds no fault.
 */
function unknownRemoveFaults(
  sent: { sections?: unknown; notes?: unknown },
  retainableSections: ReadonlyArray<{ label: string }> | null,
  held: PresentResultInput | null | undefined,
  identifierCaseSensitive: boolean,
): ToolRejection[] {
  const fault = (field: 'sections' | 'notes', ids: readonly string[], known: readonly string[], source: string, indexes: readonly number[]): ToolRejection => {
    const offered = [...new Set(known)];
    return makeRejection({
      code: REJECTION_CODES.validation,
      reason: `${indexes.map(index => jsonPointer([field, String(index)])).join(', ')} remove a ${field === 'sections' ? 'label' : 'note'} the ${source} does not have: ${quoteIds(ids)}.`,
      hint: offered.length > 0 ? `Use a ${field === 'sections' ? 'label' : 'node_id'} from the ${source}: ${quoteIds(offered)}.` : undefined,
      issuePaths: indexes.map(index => `${field}.${index}`),
    });
  };
  const faults: ToolRejection[] = [];
  const sources = [
    ...retainableSections ? [['committed report', retainableSections] as const] : [],
    ...held ? [['held draft', (held.sections ?? []).filter(sec => !(sec as { remove?: true }).remove)] as const] : [],
  ];
  const sections = unknownRemoveIndexes(sent.sections, retainableSections ?? undefined, held?.sections);
  if (sections.length > 0 && sources.length > 0) {
    faults.push(fault('sections', sections.map(index => (sent.sections as Array<{ label: string }>)[index]!.label), sources.flatMap(([, list]) => list.map(sec => sec.label)), sources.map(([name]) => name).join(' or '), sections));
  }
  const notes = held ? unknownNoteRemoveIndexes(sent.notes, held.notes, identifierCaseSensitive) : [];
  if (notes.length > 0) {
    faults.push(fault('notes', notes.map(index => (sent.notes as Array<{ node_id: string }>)[index]!.node_id), (held?.notes ?? []).map(note => note.node_id), 'held draft', notes));
  }
  return faults;
}

/** The top-level fields the faults name. */
function faultFields(faults: readonly Pick<ToolRejection, 'issuePaths'>[]): Set<string> {
  return new Set(faults.flatMap(fault => fault.issuePaths ?? []).map(path => path.split('.')[0]!));
}

/** Every field a held-draft repair may ask to resend, in the stage schema's order. */
const REPAIRABLE_FIELDS: readonly PresentResultRepairField[] = [...PRESENT_RESULT_REPAIR_FIELDS, ...PRESENT_RESULT_GRAPH_EDIT_FIELDS];

/** Builds and persists the final lineage presentation for the active turn. */
export async function executePresentResult(input: unknown, s: ToolServices): Promise<string> {
    try {
      const sess = s.getSession();
      const rawInput = input;
      sess.beginPresentResultAttempt();
      const model = s.requireModel();

      const reject = (rejection: ToolRejection): string => {
        sess.recordPresentResultFailure();
        return s.logAndReturn('lineage_present_result', rejection, rawInput);
      };

      const presentResultStage: PresentResultStage = sess.phase.kind === 'completed' ? 'completed' : 'synthesis';
      const retainableSections = sess.retainableReportSections();
      const leaves = leafRepairsSent(input, {
        highlightLabelIndexes: sess.presentResultRepairHighlightLabelIndexes ?? undefined,
        sectionTextLeaves: sess.presentResultRepairSectionTextLeaves ?? undefined,
      });
      const schema = presentResultSchemaForPhase(
        presentResultStage, sess.presentResultRepairFields, retainableSections !== null,
        leaves.highlightLabelIndexes, leaves.sectionTextLeaves, sess.presentResultRepairSectionsHeld,
      );
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        const schemaFault = rejectionFromZodError(parsed.error, { code: REJECTION_CODES.invalidInput, input, schema });
        // A textless new label is a fault of the call as much as the schema's: one rejection names both.
        const rawSections = typeof input === 'object' && input !== null ? (input as { sections?: unknown }).sections : undefined;
        const unkept = retainableSections && !leaves.sectionTextLeaves
          ? unkeptSectionIndexes(rawSections, sectionBodyKeys(retainableSections, sess.presentResultRepairDraft.get()?.sections))
          : [];
        const unkeptFault = retainableSections && unkept.length > 0
          ? [keepTextFault(unkept.map(index => (rawSections as Array<{ label: string }>)[index]!.label), retainableSections, !leaves.sectionTextLeaves, unkept.map(index => `sections.${index}`), sess.resultGraph?.nodeIds[0])]
          : [];
        const heldDraft = sess.presentResultRepairDraft.get();
        const rawNotes = typeof input === 'object' && input !== null ? (input as { notes?: unknown }).notes : undefined;
        const rejection = combineToolRejections([schemaFault, ...unkeptFault, ...unknownRemoveFaults({ sections: rawSections, notes: rawNotes }, retainableSections, heldDraft, model.identifierCaseSensitive === true), ...callFaults(input, s, sess, presentResultStage)]);
        const repair = holdRejectedPresentResult(sess.presentResultRepairDraft, input, rejection.issuePaths ?? [], retainableSections, presentResultStage === 'completed', model.identifierCaseSensitive);
        const authorization = sess.presentResultRepairDraft.getAuthorization();
        const held = sess.presentResultRepairDraft.get();
        if (held && authorization) {
          // A key the served schema lacks is no field to send.
          const served = new Set(Object.keys((toModelJsonSchema(schema) as { properties?: object }).properties ?? {}));
          const failedKeySet = new Set((rejection.issuePaths ?? []).map(path => path.split('.')[0]).filter(key => served.has(key)));
          const retryFields = repair
            ? authorization.fields
            : REPAIRABLE_FIELDS.filter(field => failedKeySet.has(field)
              || (authorization.fields.includes(field) && (field === 'sections'
                ? (!retainableSections && (authorization.sectionOrder ? (held.sections?.length ?? 0) < authorization.sectionOrder.length : !(held.sections?.length)))
                : held[field] === undefined)));
          // The retry requires what this rejection asks to resend: a failed field not held is never dropped unsent.
          if (!repair) sess.presentResultRepairDraft.hold(held, { ...authorization, fields: retryFields });
          const committedLabels = (retainableSections ?? []).filter(sec => sec.text).map(sec => sec.label);
          if (committedLabels.length > 0 && authorization.fields.includes('sections') && !rejection.detail) {
            rejection.detail = [{ path: 'sections.0.label', available_routes: committedLabels }];
          }
          rejection.hint = [
            zodFieldRepairHint(parsed.error, input, schema),
            repair ?? presentResultRepairInstruction(retryFields,
              (held.sections?.length ?? 0) > 0, authorization.highlightLabelIndexes, authorization.sectionTextLeaves, retainableSections !== null),
          ].filter(Boolean).join(' ');
        }
        return reject(rejection);
      }
      input = parsed.data;

      const held = sess.presentResultRepairDraft.get();
      const authorization = sess.presentResultRepairDraft.getAuthorization();
      let presentInput: PresentResultInput;
      /**
       * Under a held draft the retry owes every field the rejection names, so no feedback calls a
       * field required that the repair does not ask for. The call's valid fields join the held
       * draft; a call with none leaves it unchanged.
       *
       * @returns The fields owed and the repair sentence when valid fields were held.
       */
      const oweFailedFields = (faults: readonly Pick<ToolRejection, 'issuePaths'>[]): { fields: readonly PresentResultRepairField[]; repair: string | null } => {
        if (!held || !authorization) return { fields: [], repair: null };
        const failed = faultFields(faults);
        const repair = holdRejectedPresentResult(sess.presentResultRepairDraft, input, [...failed], retainableSections, presentResultStage === 'completed', model.identifierCaseSensitive);
        if (repair) return { fields: sess.presentResultRepairDraft.getAuthorization()!.fields, repair };
        const fields = [...authorization.fields, ...REPAIRABLE_FIELDS.filter(field => failed.has(field) && !authorization.fields.includes(field))];
        sess.presentResultRepairDraft.hold(held, { ...authorization, fields });
        return { fields, repair: null };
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
          const others = callFaults(input, s, sess, presentResultStage);
          const { fields, repair } = oweFailedFields([{ issuePaths: ['sections'] }, ...others]);
          const acceptedNodeId = sess.resultGraph?.nodeIds[0];
          return reject(combineToolRejections([makeRejection({
            code: REJECTION_CODES.validation,
            reason: `sections[] names label(s) not on file with no text: ${quoteIds(textlessNewLabels)}.`,
            hint: [
              `To fix: add text: under the offending label, or move its node_ids into an exact held label.${repair ? '' : ' Nothing from the rejected call was stored.'}`,
              repair ?? presentResultRepairInstruction(fields,
                (held.sections?.length ?? 0) > 0, authorization.highlightLabelIndexes, undefined, retainableSections !== null),
            ].join(' '),
            issuePaths: ['sections'],
            errors: [{
              path: 'sections',
              code: REJECTION_CODES.sectionTextRequired,
              stated: true as const,
              ...(acceptedNodeId ? { values: [acceptedNodeId] } : {}),
            }],
          }), ...others]));
        }
        presentInput = mergePresentResultRepairPatch(held, patch, { ...authorization, highlightLabelIndexes: leaves.highlightLabelIndexes, sectionTextLeaves: leaves.sectionTextLeaves }, model.identifierCaseSensitive, retainableSections !== null);
      } else {
        // A copy: the call as sent stays readable, the retained sections replace only the render's list.
        presentInput = { ...(input as PresentResultInput) };
      }
      // A failed graph edit is not applied; its fault joins the validation's, so one rejection names every fault.
      const graphEditViolations: PresentResultViolation[] = [];

      const isAmendment = sess.phase.kind === 'completed' && presentInput.is_update === true;

      const resultGraph = sess.resultGraph;
      if (!resultGraph) {
        return reject(makeRejection({
          code: REJECTION_CODES.missingResultGraph,
          reason: 'No presentation source is available.',
          hint: 'Complete the active exploration first.',
        }));
      }

      let resolvedNodeIds: string[] = [...resultGraph.nodeIds];
      let resolvedEdges: [string, string, string][] = [...resultGraph.edges];
      const graphSource = resultGraph.source;
      const modelNodeMap = getModelNodeMap(model);
      // A completed-phase graph edit changes the rendered view, so its ids and edges commit with
      // it.
      let graphEdited = false;

      /** The JSON Pointers of the entries of a node id list the model does not hold. */
      const unknownEntries = (field: string, ids: readonly string[]): string => ids
        .flatMap((id, index) => (resolveModelNodeId(id, modelNodeMap, model.identifierCaseSensitive) ? [] : [`/${field}/${index}`])).join(', ');

      const canonicalNodeId = (id: string, field: string): string => {
        const resolved = resolveModelNodeId(id, modelNodeMap, model.identifierCaseSensitive) ?? id;
        if (resolved !== id) {
          s.logger.debug(
            `[Normalize] tool=present_result field=${field} from=${sanitizeForLog(id)} to=${sanitizeForLog(resolved)}`,
          );
        }
        return resolved;
      };
      if (Array.isArray(presentInput.sections) && presentInput.sections.length > 0) {
        presentInput.sections = presentInput.sections.map((sec, secIndex) => {
          if (!Array.isArray(sec.node_ids) || sec.node_ids.length === 0) return sec;
          const normalizedNodeIds = sec.node_ids.map((id, idIndex) =>
            canonicalNodeId(id, `sections.${secIndex}.node_ids.${idIndex}`));
          return { ...sec, node_ids: normalizedNodeIds };
        });
      }
      if (Array.isArray(presentInput.notes) && presentInput.notes.length > 0) {
        presentInput.notes = presentInput.notes.map((note, noteIndex) => ({
          ...note,
          node_id: canonicalNodeId(note.node_id, `notes.${noteIndex}.node_id`),
        }));
      }
      if (Array.isArray(presentInput.highlight_groups) && presentInput.highlight_groups.length > 0) {
        presentInput.highlight_groups = presentInput.highlight_groups.map((group, groupIndex) => ({
          ...group,
          node_ids: group.node_ids.map((id, idIndex) =>
            canonicalNodeId(id, `highlight_groups.${groupIndex}.node_ids.${idIndex}`)),
        }));
      }

      const unknownEdit = (field: 'add_node_ids' | 'prune_node_ids', ids: readonly string[], routes?: readonly string[]): PresentResultViolation => {
        // Every id the model lacks has its path; the first one's check facts cover the field.
        const unknownAt = ids.flatMap((id, at) => (resolveModelNodeId(id, modelNodeMap, model.identifierCaseSensitive) ? [] : [at]));
        const index = unknownAt[0]!;
        const capped = routes ? cappedAcceptedIds(routes, ids[index]) : undefined;
        return {
          field,
          messages: [`${unknownEntries(field, ids)}: not an object of the loaded model after bracket/case normalization.`],
          ...(routes ? {} : { hint: SEARCH_OBJECTS_HINT }),
          repairFields: [field],
          paths: unknownAt.map(at => `${field}.${at}`),
          ...(capped ? { checks: [{ path: `${field}.${index}`, available_routes: capped.ids, ...(capped.omitted > 0 ? { routes_omitted: capped.omitted } : {}) }] } : {}),
        };
      };
      if (sess.phase.kind === 'completed' && presentInput.add_node_ids?.length) {
        const currentSet = new Set(resolvedNodeIds);
        const addResolution = resolveModelNodeIds(presentInput.add_node_ids, modelNodeMap, model.identifierCaseSensitive);
        const toAdd = addResolution.resolved.filter(id => !currentSet.has(id));
        const engine = sess.stateMachine;
        const scope = engine ? new Set(engine.toJSON().scopeNodeIds) : null;
        const outOfScope = engine && scope
          ? toAdd.filter(id => !scope.has(id) && !engine.provesFollowUpNode(id))
          : [];
        if (addResolution.unresolved.length > 0) {
          graphEditViolations.push(unknownEdit('add_node_ids', presentInput.add_node_ids));
        } else if (outOfScope.length > 0) {
          graphEditViolations.push({
            field: 'add_node_ids',
            messages: [`/add_node_ids names ${outOfScope.length} object(s) outside the approved exploration scope that need new analysis.`],
            hint: 'If the user asked to add these objects, send a fresh lineage_start_exploration proposal for the user to approve. Otherwise do not render them: name them in your chat answer and ask which to add.',
            repairFields: ['add_node_ids'],
            paths: ['add_node_ids'],
          });
        } else {
          resolvedNodeIds.push(...toAdd);
          const newSet = new Set(resolvedNodeIds);
          resolvedEdges = model.edges
            .filter(e => newSet.has(e.source) && newSet.has(e.target))
            .map(e => [e.source, e.target, edgeApiType(e, modelNodeMap.get(e.source)?.type ?? '')] as [string, string, string]);
          graphEdited = true;
        }
      }

      if (sess.phase.kind === 'completed' && presentInput.prune_node_ids?.length) {
        const pruneResolution = resolveModelNodeIds(presentInput.prune_node_ids, modelNodeMap, model.identifierCaseSensitive);
        if (pruneResolution.unresolved.length > 0) {
          // The view's nodes other than the origin are the ids a prune accepts (feedback 2).
          graphEditViolations.push(unknownEdit('prune_node_ids', presentInput.prune_node_ids, resolvedNodeIds.filter(node => node !== resultGraph.originNodeId)));
        } else {
          const pruned = prunePreserveOnly(resolvedNodeIds, resolvedEdges, pruneResolution.resolved);
          resolvedNodeIds = pruned.nodeIds;
          resolvedEdges = pruned.edges;
          graphEdited = true;
        }
      }

      const graphEditFaults = (): ToolRejection[] => graphEditViolations.map(violation => makeRejection({
        code: REJECTION_CODES.validation,
        reason: violation.messages.join('\n'),
        ...(violation.hint ? { hint: violation.hint } : {}),
        issuePaths: [...violation.paths],
        ...(violation.checks ? { detail: [...violation.checks] } : {}),
      }));
      /** A fault found after the graph edits joins the call's id faults in one rejection. */
      const rejectWithCallFaults = (...found: ToolRejection[]): string => {
        const faults = [...found, ...callFaults(presentInput, s, sess, presentResultStage, false), ...graphEditFaults()];
        oweFailedFields(faults);
        return reject(combineToolRejections(faults));
      };

      if (resultGraph.originNodeId) {
        if (!resolvedNodeIds.includes(resultGraph.originNodeId)) {
          return rejectWithCallFaults(makeRejection({
            code: REJECTION_CODES.validation,
            reason: `Closed-graph invariant failed: origin \`${resultGraph.originNodeId}\` is missing from the result view.`,
            hint: 'Keep the starting node in the view; remove it from prune_node_ids.',
            issuePaths: ['prune_node_ids'],
          }));
        }
        const disconnected = findDisconnectedViewNodes(resolvedNodeIds, resolvedEdges, resultGraph.originNodeId);
        if (disconnected.length > 0) {
          const connecting = findConnectingViewNodes(resolvedNodeIds, disconnected, resultGraph.originNodeId, model.edges);
          return rejectWithCallFaults(makeRejection({
            code: REJECTION_CODES.validation,
            reason: `Closed-graph invariant failed: ${quoteIds(disconnected)} ${disconnected.length === 1 ? 'is' : 'are'} disconnected from origin \`${resultGraph.originNodeId}\`.`,
            hint: connecting.length > 0
              ? `Keep or add connecting ${connecting.length === 1 ? 'object' : 'objects'} ${quoteIds(connecting)}, or adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.`
              : 'Adjust add_node_ids / prune_node_ids so the view remains connected from the starting node.',
          }));
        }
      }

      const sentSections = presentInput.sections;
      /**
       * The entries of the keyed lists a node id fault names: section and note keys, highlight group
       * positions. `listed` is the list each pointer indexes (the call's, or the validated one).
       */
      const nodeIdFaultEntries = (paths: readonly string[], listed: { sections?: readonly ({ label?: string } | undefined)[]; notes?: readonly ({ node_id?: string } | undefined)[] }) => {
        const entries = { sections: new Set<string>(), notes: new Set<string>(), highlight_groups: new Set<number>(), texts: new Set<'title' | 'intro' | 'closing'>() };
        for (const path of paths) {
          if (path === 'title' || path === 'intro' || path === 'closing') entries.texts.add(path);
          const [, field, at] = /^(sections|notes|highlight_groups)\.(\d+)(?:\.node_ids?(?:\.\d+)?)?$/.exec(path) ?? [];
          const index = Number(at);
          if (field === 'highlight_groups') entries.highlight_groups.add(index);
          if (field === 'sections' && listed.sections?.[index]) entries.sections.add(sectionKey(listed.sections[index]!));
          if (field === 'notes' && listed.notes?.[index]) entries.notes.add(noteKey(listed.notes[index]!, model.identifierCaseSensitive === true));
        }
        return entries;
      };
      type FailedEntries = ReturnType<typeof nodeIdFaultEntries>;
      // The draft holds the call, not what the view derived: the committed sections are resolved again
      // on the next call's view. A failed graph edit was not applied and an entry that failed its check
      // is not held; the retry resends it under its key, a section keeping its authored place.
      const heldDraft = (failed: FailedEntries): PresentResultInput => {
        const { sections: _resolved, ...kept } = presentInput;
        for (const { field } of graphEditViolations) delete kept[field as 'add_node_ids' | 'prune_node_ids'];
        // A text that failed its check is not held: the retry resends it.
        for (const field of failed.texts) delete kept[field];
        const sections = failed.sections.size > 0 ? sentSections?.filter(sec => !failed.sections.has(sectionKey(sec))) : sentSections;
        const notes = failed.notes.size > 0 ? kept.notes?.filter(note => !failed.notes.has(noteKey(note, model.identifierCaseSensitive === true))) : kept.notes;
        const highlight_groups = failed.highlight_groups.size > 0 ? kept.highlight_groups?.filter((_, index) => !failed.highlight_groups.has(index)) : kept.highlight_groups;
        const draft = { ...kept, ...(sections ? { sections } : {}), ...(notes ? { notes } : {}), ...(highlight_groups ? { highlight_groups } : {}) };
        // An emptied list is no held list.
        for (const field of ['sections', 'notes', 'highlight_groups'] as const) if (failed[field].size > 0 && draft[field]?.length === 0) delete draft[field];
        return draft as PresentResultInput;
      };
      const heldOrder = (failed: FailedEntries) => (failed.sections.size > 0 && sentSections
        ? { sectionOrder: sentSections.map(sectionKey) }
        : {});
      /**
       * The index the call sent each entry of a merged keyed list at, the unsent ones after the sent: a fault names the
       * index the call used, never the entry's place in the merged list (a removal the merge dropped leaves its index empty).
       * A leaf repair indexes the held list as it is.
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
      /** The list placed at its call indexes, an index the call sent no entry for left empty: what a pointer of the call indexes. */
      const atCallIndex = <T>(list: readonly T[] | undefined, indexes: readonly number[]): T[] | undefined => {
        if (!list) return undefined;
        const placed: T[] = [];
        list.forEach((entry, index) => { placed[indexes[index]!] = entry; });
        return placed;
      };
      /** A leaf indexes the held list: its section is found by key, and a dropped section has no leaf. */
      const heldLeaves = (leaves: PresentResultRepairAuthorization['sectionTextLeaves'], listed: readonly ({ label?: string } | undefined)[] | undefined, draft: PresentResultInput) => {
        const keys = (draft.sections ?? []).map(sectionKey);
        const mapped = leaves?.flatMap(leaf => {
          const key = sectionKey(listed?.[leaf.index] ?? {});
          const index = keys[leaf.index] === key ? leaf.index : keys.indexOf(key);
          return index < 0 ? [] : [{ ...leaf, index }];
        });
        return mapped?.length ? mapped : undefined;
      };
      // The sent entries, not the merged lists: a held-draft merge has already applied its removes.
      const unknownRemoves = unknownRemoveFaults(input as { sections?: unknown; notes?: unknown }, retainableSections, held, model.identifierCaseSensitive === true);
      if (unknownRemoves.length > 0) return rejectWithCallFaults(...unknownRemoves);
      if (retainableSections) {
        const retained = resolveRetainedSections(presentInput.sections, retainableSections, new Set(resolvedNodeIds));
        if (retained.unknownLabels.length > 0) {
          return rejectWithCallFaults(keepTextFault(retained.unknownLabels, retainableSections, !leaves.sectionTextLeaves, ['sections'], resolvedNodeIds[0]));
        }
        const keptCount = retained.sections.length - (presentInput.sections ?? []).filter(sec => typeof sec.text === 'string' && sec.text.trim().length > 0).length;
        if (keptCount > 0) {
          s.logger.debug(`[Presentation] ${keptCount} of ${retained.sections.length} section(s) kept from the committed report — run=${sess.explorationRunId ?? '(none)'}`);
        }
        presentInput.sections = retained.sections;
      }

      if (held && authorization) {
        const stageSchema = presentResultSchemaForPhase(
          presentResultStage, null, retainableSections !== null,
        );
        const fullStage = stageSchema.safeParse(presentInput);
        if (!fullStage.success) {
          const failed = new Set(fullStage.error.issues.map(issue => String(issue.path[0] ?? '')));
          const owed = new Set<string>([
            ...failed,
            ...authorization.fields.filter(field => presentInput[field] === undefined),
          ]);
          // The call's evidence and node-id faults join the schema faults, at the call's own pointers: no fault waits for the next reply.
          const otherFaults = [...callFaults(input, s, sess, presentResultStage, false), ...graphEditFaults()];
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
            schema: stageSchema,
            hint: [
              zodFieldRepairHint(fullStage.error, presentInput, stageSchema),
              presentResultRepairInstruction(fields, sectionsHeld, undefined, sectionTextLeaves, retainableSections !== null),
            ].filter(Boolean).join(' '),
          });
          return reject(otherFaults.length > 0 ? combineToolRejections([schemaFault, ...otherFaults]) : schemaFault);
        }
      }

      const sectionAt = callIndexes(presentInput.sections, (input as PresentResultRepairPatch).sections, sectionKey, leaves.sectionTextLeaves !== undefined);
      const notesAt = callIndexes(presentInput.notes, (input as PresentResultRepairPatch).notes, note => noteKey(note, model.identifierCaseSensitive === true));
      const scan: EvidenceScan = { unknown: [], malformed: [] };
      const { blocks: evidenceBlocks } = assignEvidenceIds(sess.memory.getResult().detail_slots);
      let renderInput: PresentResultInput = presentInput;
      if (presentInput.sections?.length) {
        const expand = (text: string, fieldPath: string): string => expandChecked(text, fieldPath, evidenceBlocks, scan);
        const expandOptional = (text: string | undefined, fieldPath: string): string | undefined =>
          text === undefined ? text : expand(text, fieldPath);
        renderInput = {
          ...presentInput,
          title: expandOptional(presentInput.title, 'title'),
          intro: expandOptional(presentInput.intro, 'intro'),
          closing: expandOptional(presentInput.closing, 'closing'),
          sections: presentInput.sections.map((sec, index) => {
            const expanded = expand(sec.text, `sections.${sectionAt[index]}.text`);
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

      const bareNodeIds = findBareNonPrunedNodes(resultGraph, renderInput, resolvedNodeIds);
      if (bareNodeIds.length > 0) {
        s.logger.debug(`[Presentation] ${bareNodeIds.length} non-pruned node(s) left bare by the AI (rendered unlabeled/uncolored) — ${trunc(bareNodeIds.join(', '), 200)}`);
      }

      const renderedNodeIds = new Set(resolvedNodeIds);
      const unrenderedSlotIds = findUnrenderedDetailSlotIds(
        requiredDetailSlotIds(sess.memory.notedNodeIds, renderedNodeIds),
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
          ? buildColumnChainPreface(resultGraph.columnAspect.edges, nodeMap)
          : undefined;
        const assembled = orderAndAssemble(
          renderInput.sections,
          {
            title: renderInput.title,
            intro: renderInput.intro,
            closing: renderInput.closing,
            nodeMap,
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

      const externalViolations: PresentResultViolation[] = [...graphEditViolations, ...scan.malformed];
      const uncoveredCtNodes = findUncoveredCtChainNodes(resultGraph, renderInput, resolvedNodeIds, sess.memory.notedNodeIds, model.identifierCaseSensitive);
      if (uncoveredCtNodes.length > 0) {
        externalViolations.push({
          field: 'sections',
          messages: [
            `/sections or /notes: CT column-chain node(s) missing from final presentation: ${quoteIds(uncoveredCtNodes)}.`,
            'For each one: add its id to a sections[].node_ids, or give it one grounded notes[] entry. Tables carry their column-chain columns, direct or indirect, even when they have no detail slot.',
          ],
          repairFields: ['sections', 'notes'],
          paths: ['sections', 'notes'],
          entryIds: uncoveredCtNodes,
        });
      }
      if (unrenderedSlotIds.length > 0) {
        externalViolations.push({
          field: 'sections',
          messages: [
            `Detail slot(s) reached no section: ${quoteIds(unrenderedSlotIds)}.`,
            'Add each id to a section\'s node_ids and write that object\'s captured findings into the same section\'s text; a notes caption or a highlight color does not carry them.',
          ],
          repairFields: ['sections'],
          paths: ['sections'],
          entryIds: unrenderedSlotIds,
        });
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
        resolvedNodeIds, assembledBadges, assembledDescription, externalViolations, presentResultStage, nodeIdState, retainableSections !== null,
        { sections: inCallOrder(sectionAt, sectionAt), notes: inCallOrder(notesAt, notesAt) },
      );

      if (!validation.success) {
        if (validation.repairable) {
          const paths = validation.rejection.issuePaths ?? [];
          // Under a held draft `presentInput` is the merged draft, not a call's own fields; the paths index the call's order.
          const scopedHint = scan.malformed.length > 0 && !held
            ? holdRejectedPresentResult(
              sess.presentResultRepairDraft,
              { ...presentInput, sections: atCallIndex(presentInput.sections, sectionAt) },
              paths,
              retainableSections,
              presentResultStage === 'completed',
              model.identifierCaseSensitive,
            )
            : null;
          if (scopedHint) {
            validation.rejection.hint = [validation.faultHint, scopedHint].filter(Boolean).join(' ');
          } else {
            const narrowLeaves = held
              ? leafRepairsFromPaths(
                paths,
                leaves.highlightLabelIndexes ? presentInput.highlight_groups : undefined,
                leaves.sectionTextLeaves || scan.malformed.length > 0 ? sectionsAtCall : undefined,
              )
              : {};
            const { highlightLabelIndexes } = narrowLeaves;
            const failedEntries = nodeIdFaultEntries(paths, { sections: sectionsAtCall, notes: notesAtCall });
            const draft = heldDraft(failedEntries);
            const sectionTextLeaves = heldLeaves(narrowLeaves.sectionTextLeaves, sectionsAtCall, draft);
            sess.presentResultRepairDraft.hold(draft, {
              fields: validation.repairFields,
              ...heldOrder(failedEntries),
              ...(highlightLabelIndexes ? { highlightLabelIndexes } : {}),
              ...(sectionTextLeaves ? { sectionTextLeaves } : {}),
            });
            if (highlightLabelIndexes || sectionTextLeaves) {
              const leafHint = presentResultRepairInstruction(
                validation.repairFields,
                (draft.sections?.length ?? 0) > 0,
                highlightLabelIndexes,
                sectionTextLeaves,
                retainableSections !== null,
              );
              validation.rejection.hint = [validation.faultHint, leafHint].filter(Boolean).join(' ');
            }
          }
        }
        return reject(validation.rejection);
      }

      const runId = sess.explorationRunId ?? sess.id;
      const renderedNotes = isAmendment
        ? mergeAmendedNotes(resultGraph.notes, validation.notes, validation.node_ids)
        : validation.notes.map(n => ({ nodeId: n.node_id, text: n.caption }));
      const aiMetadata: PresentationArtifact['aiMetadata'] = {
        ...buildPreviewMetadata({ ...validation, notes: renderedNotes }, { modelName: sess.modelName ?? 'unknown', runId }),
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
      const checkpoint = captureCheckpoint(sess, s.logger);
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
      {
        resultGraph.description = validation.description ?? undefined;
        resultGraph.summary = validation.summary ?? undefined;
        resultGraph.title = renderInput.title ?? undefined;
        resultGraph.intro = renderInput.intro ?? undefined;
        resultGraph.closing = renderInput.closing ?? undefined;
        if (Array.isArray(renderInput.sections)) {
          resultGraph.sections = renderInput.sections.map(sec => ({ label: sec.label, node_ids: sec.node_ids, text: sec.text }));
          resultGraph.sectionsRunId = sess.explorationRunId ?? undefined;
        }
      }
      if (repeatedSuccess) {
        s.logger.debug(`[Presentation] repeated present_result in one turn (success #${sess.presentResultAttemptCountThisTurn}) — single-shot guard may have regressed`);
      }

      s.logger.debug(`AI view name="${trunc(validation.name, 60)}"`);
      s.logger.info(`AI view displayed — nodes=${validation.node_ids.length} sections=${presentInput.sections?.length ?? 0} highlights=${validation.highlight_groups.length} badges=${validation.badges.length} classification=${sess.classification ?? '(none)'} attempts=${sess.presentResultAttemptCountThisTurn} failures=${sess.presentResultFailureCountThisTurn}`);
      return s.logAndReturn('lineage_present_result', { success: true, view_name: validation.name, node_count: validation.node_ids.length, graph_source: graphSource }, rawInput);
    } catch (err) {
      if (isCancellationOutcome(err, s.signal)) throw err;
      return s.toolError('present_result', err);
    }
}

/**
 * Maps merged-sections validation issues to the indexed `label`/`text` leaves a repair may replace.
 * Only issues under `sections[<number>]` qualify; the leaf is `text` when the issue path names it,
 * else `label`. Leaves are deduped per index.
 *
 * @returns The leaves, or `undefined` when no issue addresses an indexed section, so the caller
 *   holds a fields-only repair instead of an indexless/NaN leaf.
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
