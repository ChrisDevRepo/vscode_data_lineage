/** AI `present_result` contract: types, validation and deterministic markdown. */
import {
  conflictingNoteIndexes,
  noteKey,
  normalizePresentSectionLabel,
  PRESENT_RESULT_DEFINED_FIELDS,
  PRESENT_RESULT_GRAPH_EDIT_FIELDS,
  PRESENT_RESULT_REPAIR_FIELDS,
  PresentResultDraftSchema,
  type PresentResultCall,
  type PresentResultRepairField,
} from './toolSchemas';
import { sqlFenceAt } from '../support/inputNormalization';
import { RepairDraftStore } from '../support/repairDraftStore';
import { jsonPointer, patternPointer, makeRejection, repairHint, rowIssue, type CheckFact, type HeldDraftRepairContent, type HistoryReason, type Resend, type ToolError, type ToolRejection } from '../support/toolErrorEnvelope';
import { REJECTION_CODES } from '../support/rejectionCodes';
import { codeSpan } from '../support/text';
import { joinSqlLines } from '../../engine/shared/sqlSpans';
import { markSqlComments } from '../../utils/sqlComments';
import { computedColumns } from '../../engine/shared/columnFacts';
import { normalizeColName, quoteIdentifier } from '../../utils/sql';
import { FOCUS_NODE_HREF_PREFIX, isIndirectEdge, type AIViewMetadata, type ColumnTransformClass } from '../../engine/shared/bridgeContract';
import type { DetailSlot } from '../session/memoryManager';
import type { PresentationArtifact, ResultGraph } from '../session/types';
import { isRecord } from '../../utils/isRecord';
import { z } from 'zod';
import Graph from 'graphology';
import { connectedComponents } from 'graphology-components';

/** Input field a violation is attributed to; the held draft drops a failed graph edit by it. */
type PresentResultFailedField = 'name' | 'summary' | 'title' | 'intro' | 'closing' | 'sections' | 'notes' | 'highlight_groups' | 'add_node_ids' | 'prune_node_ids';

/**
 * The engine's state for a node id the result graph cannot link. Only one member of this union can
 * be a hallucination; the rest are real objects the render lacks, and calling those "unknown" would
 * make the model invent a replacement. The session supplies it via
 * {@link PresentNodeIdStateLookup}.
 */
export type PresentNodeIdState =
  | 'not_in_model'
  | 'pruned'
  | 'render_dropped'
  | 'in_scope_undispositioned'
  | 'out_of_scope';

/** Wording per {@link PresentNodeIdState}, in the vocabulary the engine already rejects with. */
const PRESENT_NODE_ID_STATE_TEXT: Readonly<Record<PresentNodeIdState, string>> = {
  not_in_model: 'not in the loaded model',
  pruned: 'already pruned on an earlier hop',
  render_dropped: 'in scope, dropped from the render',
  in_scope_undispositioned: 'in scope but never dispositioned',
  out_of_scope: 'outside the approved exploration scope',
};

/**
 * Classifies one unlinkable node id against the engine state the session holds.
 *
 * @remarks
 * Invoked only for ids the result graph rejects, so a passing call pays nothing for it. A caller
 * that holds no engine state omits it and every offender is reported as `not_in_model`.
 */
export type PresentNodeIdStateLookup = (nodeId: string) => PresentNodeIdState;

/** What `add_node_ids` reveals; the follow-up instruction and unknown-id route state it alike. */
export const ADD_NODE_IDS_REVEALS = 'reveals any object in the approved exploration scope, or a table read or written on an open side by a reviewed SQL object in the preview (`analyzed_ids` or `reviewed_passthrough_ids`), even past an exact depth';

/**
 * Route back for a real id the render does not carry, where the served schema takes graph edits.
 * `notes[].node_id` is not offered: it is validated against the same set, so it would repeat the
 * rejection.
 */
const PRESENT_REAL_ID_ROUTE = `A real id outside the result graph can be brought into the view with add_node_ids, which ${ADD_NODE_IDS_REVEALS}.`;

/** Unknown-node-id repair hint, the actions every calling stage accepts. */
const PRESENT_NODE_ID_HINT = 'Use the accepted canonical ids with their exact catalog casing. Remove the flagged ids. State any unlinked fact in /sections/*/text.';

/** At most this many accepted ids are served in one list; the count of the rest follows it. */
const PRESENT_ACCEPTED_ID_CAP = 20;

/**
 * The typed faults plus a generic fault for every issue path no typed fault names, so each
 * feedback level answers every path. `undefined` when no fault is typed.
 */
export function mergedFaults(issuePaths: Iterable<string>, typed: readonly ToolError[]): ToolError[] | undefined {
  if (typed.length === 0) return undefined;
  const generic = [...issuePaths].filter(path => !typed.some(fault => fault.path === path))
    .map(path => ({ path, code: REJECTION_CODES.validation, stated: true as const }));
  return [...generic, ...typed];
}

/**
 * The accepted ids served for a sent id: those whose name contains the sent text first, then the
 * rest in view order, capped at {@link PRESENT_ACCEPTED_ID_CAP}; `omitted` counts the rest.
 */
export function cappedAcceptedIds(accepted: readonly string[], sent?: unknown): { ids: string[]; omitted: number } {
  const key = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const probe = typeof sent === 'string' ? key(sent) : '';
  const ranked = probe ? [...accepted.filter(id => key(id).includes(probe)), ...accepted.filter(id => !key(id).includes(probe))] : [...accepted];
  return { ids: ranked.slice(0, PRESENT_ACCEPTED_ID_CAP), omitted: Math.max(0, ranked.length - PRESENT_ACCEPTED_ID_CAP) };
}

type CallGroup = PresentResultCall['highlight_groups'][number];
type CallSection = PresentResultCall['sections'][number];

/**
 * A `present_result` call held between replies and validated: the call's fields with the held
 * values its empty forms keep ({@link mergePresentResultRepairPatch}). The engine builds the
 * rendered document ({@link orderAndAssemble}); the dispatcher normalizes and validates only, and
 * never synthesizes labels, node links, captions or section text.
 *
 * Final `sections[]` is the graph/detail link surface: a label maps to one text body, and its
 * `node_ids[]` link nodes to that badge. A node in no `node_ids[]` has no section badge by design.
 */
export type PresentResultInput = z.infer<typeof PresentResultDraftSchema>;

/** A validated `present_result` call, or the valid fields of a rejected one. */
export type PresentResultRepairPatch = Partial<PresentResultCall>;

/** What a held-draft rejection authorized: the presentation fields a resend may patch. */
export interface PresentResultRepairAuthorization {
  readonly fields: readonly PresentResultRepairField[];
  /**
   * Zero-based highlight entries whose overlong labels may be replaced without resending the list.
   */
  readonly highlightLabelIndexes?: readonly number[];
  /** Zero-based held sections and their text leaves authorized for replacement. */
  readonly sectionTextLeaves?: readonly {
    readonly index: number;
    readonly fields: readonly ('label' | 'text')[];
  }[];
  /**
   * Section keys of the rejected call in authored order, when only some of its sections are held:
   * the repair puts a resent section back in its place.
   */
  readonly sectionOrder?: readonly string[];
}

type PresentSection = PresentResultInput['sections'][number];
type PresentSectionPatch = CallSection;

/**
 * The validated, engine-assembled result for the UI. `description` is built by
 * {@link orderAndAssemble}, never AI-supplied.
 */
type PresentResultRequest = {
  success: true;
  name: string;
  node_ids: string[];
  summary: string;
  description: string;
  /** Absent when the model omitted it — the view then follows the user's configured direction. */
  layout_direction?: 'LR' | 'TB';
  highlight_groups: NonNullable<PresentResultInput['highlight_groups']>;
  badges: Array<{ node_id: string; text: string }>;
  notes: Array<{ node_id: string; caption: string }>;
};

/**
 * A failed validation: the rejection the model receives plus what the handler needs to hold the
 * draft. `repairable` is set structurally where each error is added, never inferred from message
 * text.
 */
export type PresentResultFailure = {
  success: false;
  rejection: ToolRejection;
  /**
   * The rejection with another repair sentence in place of the default one, the fault hints kept: a
   * narrower repair of a held draft.
   */
  rejectionWith: (repair?: Resend) => ToolRejection;
  repairable: boolean;
  repairFields: PresentResultRepairField[];
};

/**
 * A defect found outside {@link validatePresentResult}, reported through its accumulator. Checks
 * needing context the validator lacks (captured evidence, the result graph) are passed in, so every
 * rule reports through one rejection.
 */
export interface PresentResultViolation {
  readonly field: PresentResultFailedField;
  readonly messages: readonly string[];
  readonly historyReason?: HistoryReason;
  /** Fields this violation authorizes for a repair resend. */
  readonly repairFields: readonly PresentResultRepairField[];
  /** Exact offending entry paths, empty when the violation is about the payload as a whole. */
  readonly paths: readonly string[];
  /**
   * Offending ids when the offender is an id rather than a field path. `paths` is a fixed root
   * (e.g. `sections`) that never shrinks as the model repairs, so cross-attempt comparison needs
   * these ids. Carried into `detail` only.
   */
  readonly entryIds?: readonly string[];
  /** The route out of the fault, served in the rejection's hint. */
  readonly hint?: string;
  /**
   * The typed faults of the violation, by their own path (a fault the path of `paths` does not
   * name), for feedback 3's steps.
   */
  readonly faults?: readonly ToolError[];
  /** The ids a failed path accepts, for feedback 2 and 3. */
  readonly checks?: readonly CheckFact[];
}

/** Identity of a held section: its normalized label. */
export const sectionKey = (section: { label?: string }): string => normalizePresentSectionLabel(section.label ?? '');

/**
 * Labels in a resent `sections` patch that match no held section and carry no text. The handler
 * rejects them with the draft still held, so a mistyped label does not discard it.
 */
export function findTextlessNewSectionLabels(
  held: readonly { label: string; text?: string }[] | undefined,
  resent: readonly PresentSectionPatch[],
  committed?: readonly { label: string; text?: string }[] | null,
): string[] {
  const knownBodies = sectionBodyKeys(held, committed ?? undefined);
  return resent
    .filter(section => !knownBodies.has(sectionKey(section)) && !section.text?.trim())
    .map(section => section.label);
}

/**
 * The held draft as the resend rule names it: its fields, and the lists whose resent entries merge
 * into the held ones (sections and notes by key, highlight groups by index).
 */
export function heldDraftForRepair(store: RepairDraftStore<PresentResultInput, PresentResultRepairAuthorization>): HeldDraftRepairContent | null {
  const held = store.get();
  if (!held) return null;
  const fields = Object.entries(held).filter(([, value]) => value !== undefined).map(([field]) => jsonPointer([field]));
  const authorization = store.getAuthorization();
  // A label fault is replaced by index; a text-only fault keeps the held-fields clause of the rule.
  const entries = [
    ...(authorization?.highlightLabelIndexes ?? []).map(index => jsonPointer(['highlight_groups', index])),
    ...(authorization?.sectionTextLeaves ?? []).filter(leaf => leaf.fields.includes('label')).map(leaf => jsonPointer(['sections', leaf.index])),
  ];
  return {
    fields,
    merged: ['/sections', '/notes', ...(authorization?.highlightLabelIndexes ? ['/highlight_groups'] : [])],
    entries,
    ...(held.sections?.length && !authorization?.sectionTextLeaves?.length ? { labelKeyed: ['/sections'] } : {}),
  };
}

/** Whether a list entry names a held entry by its `index`. */
const indexed = (entry: unknown): boolean => isRecord(entry) && typeof entry.index === 'number';

/**
 * The indexed repairs (highlight groups and sections addressed by `index`) a call is held to. An
 * unindexed list is a full resend whose values replace the held ones, so it carries none.
 */
export function leafRepairsSent(
  input: unknown,
  authorization: Pick<PresentResultRepairAuthorization, 'highlightLabelIndexes' | 'sectionTextLeaves'>,
): Pick<PresentResultRepairAuthorization, 'highlightLabelIndexes' | 'sectionTextLeaves'> {
  const whole = (field: 'highlight_groups' | 'sections'): boolean => {
    const list = isRecord(input) ? input[field] : undefined;
    return Array.isArray(list) && !list.some(indexed);
  };
  return {
    ...(authorization.highlightLabelIndexes && !whole('highlight_groups') ? { highlightLabelIndexes: authorization.highlightLabelIndexes } : {}),
    ...(authorization.sectionTextLeaves && !whole('sections') ? { sectionTextLeaves: authorization.sectionTextLeaves } : {}),
  };
}

/**
 * Leaf-only repair authorizations from dotted issue paths, when every fault inside an editable list
 * (`highlight_groups` labels, `sections` label/text) addresses a replaceable leaf.
 */
export function leafRepairsFromPaths(
  failedPaths: readonly string[],
  rawHighlightGroups: unknown,
  rawSections: unknown,
): Pick<PresentResultRepairAuthorization, 'highlightLabelIndexes' | 'sectionTextLeaves'> {
  // The `<field>.<index>.<leaf>` paths, when every failed path of the list is such a leaf.
  const leaves = (field: string, leaf: string, raw: unknown): string[][] | undefined => {
    const own = failedPaths.filter(path => path.startsWith(field));
    const leafPaths = own.filter(path => new RegExp(`^${field}\\.\\d+\\.(?:${leaf})$`).test(path));
    return leafPaths.length > 0 && leafPaths.length === own.length && Array.isArray(raw) && leafPaths.every(path => Number(path.split('.')[1]) < raw.length)
      ? leafPaths.map(path => path.split('.')) : undefined;
  };
  const indexesOf = (paths: readonly string[][]) => [...new Set(paths.map(([, index]) => Number(index)))].sort((left, right) => left - right);
  const labels = leaves('highlight_groups', 'label', rawHighlightGroups);
  const texts = leaves('sections', 'label|text', rawSections);
  return {
    ...(labels ? { highlightLabelIndexes: indexesOf(labels) } : {}),
    ...(texts ? { sectionTextLeaves: indexesOf(texts).map(index => ({
      index,
      fields: [...new Set(texts.filter(parts => Number(parts[1]) === index).map(parts => parts[2] as 'label' | 'text'))].sort(),
    })) } : {}),
  };
}

/**
 * Indexes of sections-list entries that name a new label with no text and no body to keep (none
 * committed or held). One rejection carries them with the call's other faults.
 */
export function unkeptSectionIndexes(rawSections: unknown, bodies: ReadonlySet<string>): number[] {
  return Array.isArray(rawSections)
    ? rawSections.flatMap((sec, index) => (
      isRecord(sec)
        && !indexed(sec)
        && (sec.text === undefined || (typeof sec.text === 'string' && !sec.text.trim()))
        && typeof sec.label === 'string'
        && !bodies.has(sectionKey(sec))
        ? [index]
        : []
    ))
    : [];
}

/** The keys of sections that have a body to keep: the committed report's and the held draft's. */
export const sectionBodyKeys = (...lists: ReadonlyArray<ReadonlyArray<{ label: string; text?: string }> | undefined>): Set<string> =>
  new Set(lists.flatMap(list => list ?? []).filter(sec => sec.text).map(sectionKey));

/**
 * The indexes of the `remove_sections` labels that name no section of `known` (the committed
 * report's and the held draft's): the call names them, not the merge, which would ignore them.
 */
export function unknownRemoveIndexes(rawLabels: unknown, ...known: ReadonlyArray<ReadonlyArray<{ label: string }> | undefined>): number[] {
  const keys = new Set(known.flatMap(list => list ?? []).map(sectionKey));
  return Array.isArray(rawLabels) ? rawLabels.flatMap((label, index) => (typeof label === 'string' && !keys.has(sectionKey({ label })) ? [index] : [])) : [];
}

/**
 * Refinement of a `lineage_present_result` call by what the held draft and committed report keep,
 * which the static stage schema cannot state. An empty field that must be non-empty keeps a held or
 * committed value, else counts as unsent; a `remove_sections` label needs a held or committed
 * section; an `index` names an authorized held entry, and a list's entries are all indexed or none.
 * Reads the raw value, so one rejection names every fault.
 *
 * @param held - The held draft, or `null`.
 * @param authorization - The held draft's authorization, or `null`.
 * @param committed - The committed report sections a render keeps, or `null`.
 * @param committedView - The committed view fields a completed-stage call keeps, or `null`
 *   ({@link committedViewFields}).
 */
export function presentResultHeldCheck(
  held: PresentResultInput | null,
  authorization: PresentResultRepairAuthorization | null,
  committed: ReadonlyArray<{ label: string }> | null,
  committedView: Partial<PresentResultInput> | null = null,
  identifierCaseSensitive = false,
  resolveNoteKey?: (nodeId: string) => string,
) {
  const authorized = {
    highlight_groups: authorization?.highlightLabelIndexes ?? [],
    sections: authorization?.sectionTextLeaves?.map(leaf => leaf.index) ?? [],
  };
  return z.superRefine<unknown>((call, ctx) => {
    if (!isRecord(call)) return;
    for (const field of ['name', 'summary'] as const) {
      const keptValue = held?.[field] || committedView?.[field];
      if (typeof call[field] === 'string' && !call[field].trim() && !keptValue) {
        ctx.addIssue(rowIssue('missing', 'empty', [field]));
      }
    }
    const kept = {
      highlight_groups: (held?.highlight_groups?.length ?? 0) > 0
        || (committedView?.highlight_groups?.length ?? 0) > 0,
      sections: (held?.sections?.length ?? 0) > 0 || (committed?.length ?? 0) > 0,
    };
    for (const field of ['highlight_groups', 'sections'] as const) {
      const list = call[field];
      if (!Array.isArray(list)) continue;
      if (list.length === 0 && !kept[field]) ctx.addIssue(rowIssue('missing', 'empty', [field]));
      if (list.some(indexed) && !list.every(indexed)) {
        ctx.addIssue(rowIssue('invalid', 'index_mixed', [field]));
        continue;
      }
      const seen = new Set<number>();
      list.forEach((entry, at) => {
        if (!indexed(entry)) return;
        const index = (entry as { index: number }).index;
        if (!authorized[field].includes(index)) ctx.addIssue(rowIssue('invalid', 'index_unheld', [field, at, 'index'], { offered: authorized[field].join(', ') }));
        else if (seen.has(index)) ctx.addIssue(rowIssue('invalid', 'index_once', [field, at, 'index'], { entry: field === 'sections' ? 'Section' : 'Highlight group' }));
        seen.add(index);
      });
    }
    // With nothing held or committed, a section's text has no body to keep and a removal no
    // section to drop.
    if (!held && !committed) {
      for (const at of unkeptSectionIndexes(call.sections, new Set())) ctx.addIssue(rowIssue('missing', 'empty', ['sections', at, 'text']));
      if (Array.isArray(call.remove_sections)) {
        call.remove_sections.forEach((_, at) => ctx.addIssue(rowIssue('validation', 'remove_section', ['remove_sections', at], { at: jsonPointer(['remove_sections', at]), source: 'held draft or committed report', offered: '' })));
      }
    }
    // Catch note caption conflicts across CI case variants or resolved aliases before
    // mergeByKey can overwrite an earlier caption. Skip conflicts notesList already flagged.
    if (Array.isArray(call.notes)) {
      const valid: Array<{ index: number; note: { node_id: string; caption: string } }> = [];
      call.notes.forEach((entry, index) => {
        if (isRecord(entry) && typeof entry.node_id === 'string' && typeof entry.caption === 'string') {
          valid.push({ index, note: { node_id: entry.node_id, caption: entry.caption } });
        }
      });
      const notes = valid.map(item => item.note);
      const alreadyFlagged = new Set(conflictingNoteIndexes(notes, note => noteKey(note, true)));
      const keyOf = (note: { readonly node_id: string }): string =>
        resolveNoteKey ? resolveNoteKey(note.node_id) : noteKey(note, identifierCaseSensitive);
      for (const localIndex of conflictingNoteIndexes(notes, keyOf)) {
        if (alreadyFlagged.has(localIndex)) continue;
        ctx.addIssue(rowIssue('repeated_node_id', 'notes', ['notes', valid[localIndex]!.index, 'node_id']));
      }
    }
    // A label is dropped or sent, not both: both entries fail, so neither is held.
    if (Array.isArray(call.sections) && Array.isArray(call.remove_sections)) {
      const dropped = new Map(call.remove_sections.flatMap((label, at) => (typeof label === 'string' ? [[sectionKey({ label }), at] as const] : [])));
      call.sections.forEach((entry, at) => {
        const removed = isRecord(entry) && typeof entry.label === 'string' ? dropped.get(sectionKey({ label: entry.label })) : undefined;
        if (removed === undefined) return;
        ctx.addIssue(rowIssue('invalid', 'duplicate_label_held', ['sections', at, 'label']));
        ctx.addIssue(rowIssue('invalid', 'duplicate_label_held', ['remove_sections', removed]));
      });
    }
  }, { when: () => true });
}

/**
 * The view fields the committed presentation retains: what a completed-stage call keeps when it
 * sends their empty form (`""` for a text, `[]` highlight groups).
 *
 * @param report - The result graph, which stores title, intro and closing as authored (evidence
 *   references expanded), apart from the engine-built parts of the description.
 */
export function committedViewFields(
  artifact: PresentationArtifact | null,
  report: Pick<ResultGraph, 'title' | 'intro' | 'closing'> | null,
): Partial<PresentResultInput> {
  if (!artifact) return {};
  const { summary, highlightGroups } = artifact.aiMetadata;
  return {
    ...(artifact.name ? { name: artifact.name } : {}),
    ...(summary ? { summary } : {}),
    ...(report?.title ? { title: report.title } : {}),
    ...(report?.intro ? { intro: report.intro } : {}),
    ...(report?.closing ? { closing: report.closing } : {}),
    ...(highlightGroups.length > 0
      ? {
        highlight_groups: highlightGroups.map(group => (
          { label: group.label, color: group.color, node_ids: [...group.nodeIds] }
        )),
      }
      : {}),
  };
}

/**
 * Holds the valid fields of a rejected `lineage_present_result` call, so the retry resends only the
 * failed fields and {@link mergePresentResultRepairPatch} restores the rest. Undefined top-level
 * keys are reported and left out; they do not stop valid fields being held.
 *
 * @param committed - Committed sections a call may keep text for, or `null`. A keep-text section
 *   whose label has no committed body is invalid, so `sections` is not held.
 * @param graphEdits - The stage serves the graph-edit fields (completed).
 * @param identifierCaseSensitive - Decides which note ids name one held note.
 * @returns `null` when nothing was held (not an object, a failed path names a field no repair may
 *   send, or only undefined keys failed). Under a held draft the valid fields are merged in and
 *   the fields still owed stay owed.
 */
export function holdRejectedPresentResult(
  store: RepairDraftStore<PresentResultInput, PresentResultRepairAuthorization>,
  input: unknown,
  failedPaths: readonly string[],
  committed: ReadonlyArray<{ label: string; text?: string }> | null = null,
  graphEdits = false,
  identifierCaseSensitive = false,
): { readonly resend?: Resend } | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input) || failedPaths.length === 0) return null;
  const repairable = new Set<string>([...PRESENT_RESULT_REPAIR_FIELDS, ...(graphEdits ? PRESENT_RESULT_GRAPH_EDIT_FIELDS : [])]);
  const failedKeys = [...new Set(failedPaths.map(path => path.split('.')[0]))];
  const undefinedKeys = new Set(failedKeys.filter(key => !PRESENT_RESULT_DEFINED_FIELDS.has(key)));
  const failed = failedKeys.filter(key => !undefinedKeys.has(key));
  if (failed.length === 0 || !failed.every(field => repairable.has(field))) return null;
  const held = store.get();
  const heldAuthorization = store.getAuthorization();
  const rawHighlightGroups = (input as Record<string, unknown>).highlight_groups;
  const rawSections = (input as Record<string, unknown>).sections;
  const leafRepairs = leafRepairsFromPaths(failedPaths, rawHighlightGroups, rawSections);
  const unkeptPointers = (committed ? unkeptSectionIndexes(rawSections, sectionBodyKeys(committed, held?.sections)) : []).map(index => `/sections/${index}`);
  // A call under a held draft sends a patch: its list indexes do not name held entries. A textless
  // new label is a fault no label leaf repairs, so no list narrows to its leaves while one stands.
  const highlightLabelIndexes = held ? undefined : leafRepairs.highlightLabelIndexes;
  const sectionTextLeaves = held || unkeptPointers.length > 0 ? undefined : leafRepairs.sectionTextLeaves;
  const sectionPaths = failedPaths.filter(path => path.startsWith('sections'));
  const hasLeafRepair = highlightLabelIndexes || sectionTextLeaves;
  if (unkeptPointers.length > 0 && !failed.includes('sections')) failed.push('sections');
  // A section that fails outside its label and text leaves fails alone; the sections that passed
  // are held and a resend keys on their labels. A sections patch under a held draft is held whole
  // or not at all.
  const failedSections = new Set(sectionPaths.map(path => Number(path.split('.')[1])));
  const passedSections = !held && failed.includes('sections') && !hasLeafRepair && unkeptPointers.length === 0
    && Array.isArray(rawSections) && sectionPaths.every(path => /^sections\.\d+(\.|$)/.test(path))
    ? rawSections.filter((_, index) => !failedSections.has(index))
    : [];
  const kept = hasLeafRepair
    ? Object.fromEntries(Object.entries(input).filter(([key]) => !undefinedKeys.has(key) && (
      (key === 'highlight_groups' && highlightLabelIndexes)
      || (key === 'sections' && sectionTextLeaves)
      || !failed.includes(key)
    )))
    : {
      ...Object.fromEntries(Object.entries(input).filter(([key]) => !undefinedKeys.has(key) && !failed.includes(key))),
      ...(passedSections.length > 0 ? { sections: passedSections } : {}),
    };
  if (Object.values(kept).every(emptyForm)) return null;
  const draft = mergePresentResultRepairPatch(held ?? EMPTY_DRAFT, kept as PresentResultRepairPatch, heldAuthorization ?? { fields: [] }, identifierCaseSensitive, committed !== null);
  // Under a held draft the retry owes the failed fields and every field the merged draft still
  // lacks.
  const owes = (field: PresentResultRepairField): boolean => failed.includes(field) || (heldAuthorization?.fields.includes(field) === true && (
    field === 'sections'
      ? committed === null && (heldAuthorization.sectionOrder ? (draft.sections?.length ?? 0) < heldAuthorization.sectionOrder.length : !draft.sections?.length)
      : draft[field] === undefined));
  const fields = (heldAuthorization ? [...PRESENT_RESULT_REPAIR_FIELDS, ...PRESENT_RESULT_GRAPH_EDIT_FIELDS].filter(owes) : failed) as PresentResultRepairField[];
  store.hold(draft, {
    fields,
    ...(fields.includes('highlight_groups') && heldAuthorization?.highlightLabelIndexes ? { highlightLabelIndexes: heldAuthorization.highlightLabelIndexes } : {}),
    ...(fields.includes('sections') && heldAuthorization?.sectionTextLeaves ? { sectionTextLeaves: heldAuthorization.sectionTextLeaves } : {}),
    ...(fields.includes('sections') && heldAuthorization?.sectionOrder ? { sectionOrder: heldAuthorization.sectionOrder } : {}),
    ...(highlightLabelIndexes ? { highlightLabelIndexes } : {}),
    ...(sectionTextLeaves ? { sectionTextLeaves } : {}),
    ...(passedSections.length > 0
      ? { sectionOrder: (rawSections as PresentSectionPatch[]).flatMap(sec => (typeof sec?.label === 'string' ? [sectionKey(sec)] : [])) }
      : {}),
  });
  return { ...(unkeptPointers.length > 0 ? { resend: repairHint('unheld', { at: unkeptPointers.join(', '), count: unkeptPointers.length }) } : {}) };
}

type PresentNote = NonNullable<PresentResultInput['notes']>[number];

/** The draft before any call: nothing held. */
const EMPTY_DRAFT: Partial<PresentResultInput> = {};

/** Whether a value is its field's empty form (`null`, blank, `[]`): it keeps the held one. */
const emptyForm = (value: unknown): boolean => value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);

/**
 * A section as the draft holds it: no `index`, its own node ids, `node_ids` left out to keep a
 * committed section's links.
 */
function heldSection(entry: CallSection, committedKept: boolean): PresentSection {
  const { index: _index, node_ids, ...section } = entry;
  return { ...section, ...(node_ids !== null ? { node_ids } : committedKept ? {} : { node_ids: [] }) } as PresentSection;
}

/**
 * Merges a `present_result` call into the held draft (empty for a call with nothing held). An
 * empty field (`null`, blank, `[]`) keeps the held value; any other value replaces it. Indexed
 * entries patch the held entries at those indexes; unindexed highlight groups replace the held
 * list, and unindexed sections and notes merge by key. `remove_sections` drops the held sections
 * under those labels, and a label sent again in `sections` is no longer dropped.
 *
 * @param identifierCaseSensitive - Decides which note ids name one note.
 * @param committedKept - A committed report supplies the sections the draft omits.
 * @returns The draft with the call's values merged in.
 */
export function mergePresentResultRepairPatch(
  draft: Partial<PresentResultInput>,
  patch: PresentResultRepairPatch,
  authorization: PresentResultRepairAuthorization,
  identifierCaseSensitive = false,
  committedKept = false,
): PresentResultInput {
  const updates: Partial<PresentResultInput> = {};
  const dropped = new Map([...(draft.remove_sections ?? []), ...(patch.remove_sections ?? [])].map(label => [sectionKey({ label }), label]));
  for (const { label } of patch.sections ?? []) if (typeof label === 'string') dropped.delete(sectionKey({ label }));
  for (const [key, value] of Object.entries(patch)) {
    if (emptyForm(value) || key === 'remove_sections') continue;
    if (key === 'highlight_groups') {
      const groups = value as CallGroup[];
      const group = ({ index: _index, ...rest }: CallGroup) => rest;
      updates.highlight_groups = groups.every(indexed)
        ? (draft.highlight_groups ?? []).map((held, at) => { const sent = groups.find(entry => entry.index === at); return sent ? group(sent) : held; })
        : groups.map(group);
      continue;
    }
    if (key === 'sections') {
      const sent = value as CallSection[];
      if (sent.every(indexed)) {
        // A removed held section goes even when a sent entry takes its label.
        const removed = new Set((draft.remove_sections ?? []).map(label => sectionKey({ label })));
        updates.sections = (draft.sections ?? []).flatMap((held, at) => {
          const entry = sent.find(item => item.index === at);
          if (!entry && removed.has(sectionKey(held))) return [];
          return entry ? { ...held, label: entry.label, ...(entry.node_ids !== null ? { node_ids: entry.node_ids } : {}), ...(entry.text ? { text: entry.text } : {}) } : held;
        });
        continue;
      }
      if (!draft.sections?.length) {
        updates.sections = sent.map(entry => heldSection(entry, committedKept));
        continue;
      }
      const rank = (section: PresentSection): number => {
        const index = authorization.sectionOrder?.indexOf(sectionKey(section)) ?? -1;
        return index < 0 ? Number.MAX_SAFE_INTEGER : index;
      };
      // Null node ids and "" text keep the held section's under the label.
      const patched = sent.map(({ index: _index, node_ids, text, ...rest }) => ({ ...rest, ...(node_ids !== null ? { node_ids } : {}), ...(text ? { text } : {}) }));
      // A list held for its failed text leaves is a full resend's: it replaces the held list, and
      // a failed text is not kept.
      const leaves = authorization.sectionTextLeaves;
      const heldList = draft.sections;
      const heldUnder = (entry: Partial<PresentSection>): Partial<PresentSection> => {
        const at = heldList.findIndex(section => sectionKey(section) === sectionKey(entry));
        return at < 0 ? {} : { ...heldList[at], ...(leaves?.some(leaf => leaf.index === at && leaf.fields.includes('text')) ? { text: '' } : {}) };
      };
      updates.sections = (leaves
        ? patched.map(entry => ({ ...heldUnder(entry), ...entry }) as PresentSection)
        : RepairDraftStore.mergeByKey<PresentSection>(heldList, patched, sectionKey))
        .map(section => ({ ...section, node_ids: section.node_ids ?? [] }))
        .sort((a, b) => rank(a) - rank(b));
      continue;
    }
    if (key === 'notes') {
      updates.notes = RepairDraftStore.mergeByKey<PresentNote>(draft.notes ?? [], value as PresentNote[], note => noteKey(note, identifierCaseSensitive));
      continue;
    }
    Object.assign(updates, { [key]: value });
  }
  if (patch.remove_sections?.length || draft.remove_sections) updates.remove_sections = [...dropped.values()];
  const listed = updates.sections ?? draft.sections;
  // While text leaves are owed, a rejected `sections` patch leaves the held list as is:
  // their indexes address it.
  if (listed && dropped.size > 0 && (patch.sections || !authorization.sectionTextLeaves)) updates.sections = listed.filter(section => !dropped.has(sectionKey(section)));
  // The draft is complete once its call has passed the held re-check
  // ({@link PresentResultDraftSchema}).
  return { ...draft, ...updates } as PresentResultInput;
}

/**
 * Encodes a node id for the `#focus-node:` destination of an engine-assembled object link. A
 * bracketed SQL identifier may contain characters that break the link: raw `%` makes the overlay's
 * `decodeURIComponent` throw (`Discount%`) or resolve to another id (`Rate%20Card`), so
 * `encodeURIComponent` is used; it leaves `(` and `)` alone, so those are escaped after it because
 * an unbalanced `)` ends a markdown link destination. Both are ordinary percent sequences, reversed
 * by the overlay's single `decodeURIComponent`.
 */
function encodeFocusNodeId(id: string): string {
  return encodeURIComponent(id).replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/** One fenced code block captured in a detail slot, addressable by a deterministic citation id. */
export interface EvidenceBlock {
  /** Citation id, e.g. `S7` — carried in the fence info string the envelope shows (`sql S7`). */
  readonly id: string;
  readonly nodeId: string;
  /**
   * The captured \`\`\`sql fence closed on a line of its own: body de-indented out of its list
   * or block-quote container, `sql S7` annotation excluded; rendered verbatim.
   */
  readonly raw: string;
}

/**
 * Reports which captured SQL blocks the rendered report shows, by whitespace-insensitive match of
 * the block body, so a block expanded from its id and one the author wrote out both count.
 *
 * @returns `served`: captured block count; `unusedIds`: ids of blocks no field shows, in id order.
 */
export function evidenceCoverage(
  blocks: ReadonlyMap<string, EvidenceBlock>,
  renderedTexts: readonly string[],
): { readonly served: number; readonly unusedIds: string[] } {
  const squash = (text: string): string => text.replace(/\s+/g, '');
  const rendered = squash(renderedTexts.join('\n'));
  const unusedIds: string[] = [];
  for (const block of blocks.values()) {
    const body = squash(block.raw.split('\n').slice(1, -1).join('\n'));
    if (!rendered.includes(body)) unusedIds.push(block.id);
  }
  return { served: blocks.size, unusedIds };
}

/** Container prefix of a line: block-quote markers, indentation and a list marker. */
const CONTAINER_PREFIX = /^(?:[ \t]*>)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?/;

const containerIndent = (prefix: string) => prefix.replace(/[^\s>]/g, ' ');

/** Info string of an evidence reference: optional info words, then the id (group 1). */
const EVIDENCE_ID_INFO = /^[ \t]*(?:[^\s`]+[ \t]+)*?(S\d+)[ \t]*$/;

/** One \`\`\`sql fence located by the {@link sqlFenceAt} rule. */
interface LocatedSqlFence {
  /** Offset of the \`\`\`sql marker. */
  readonly start: number;
  /** Offset just past the closing marker. */
  readonly end: number;
  /** Text after \`\`\`sql on the opening line; for a one-line fence, all between the markers. */
  readonly info: string;
  /** Code lines, de-indented out of the opening line's container; empty for a one-line fence. */
  readonly lines: readonly string[];
  /** Container prefix of the opening line. */
  readonly container: string;
}

/**
 * Every \`\`\`sql fence in `text`, in order, by the {@link sqlFenceAt} rule: the marker may open
 * mid-line after prose or a formula, and the closing marker may share a line with code or with
 * prose after it. An unclosed marker yields nothing.
 */
function* locateSqlFences(text: string): Generator<LocatedSqlFence> {
  const opener = /```sql/gi;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const fence = sqlFenceAt(text, match.index);
    if (!fence) continue;
    const inner = fence.slice('```sql'.length, -'```'.length);
    const newline = inner.indexOf('\n');
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1;
    const container = CONTAINER_PREFIX.exec(text.slice(lineStart, match.index))?.[0] ?? '';
    const lines = newline === -1 ? [] : inner.slice(newline + 1).split('\n')
      .map(line => (container.includes('>') ? line.replace(/^(?:[ \t]*>)+[ \t]?/, '') : line));
    if (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.length - line.trimStart().length));
    yield {
      start: match.index,
      end: match.index + fence.length,
      info: newline === -1 ? inner : inner.slice(0, newline),
      lines: lines.some(line => line.trim()) ? lines.map(line => line.slice(indent)) : [],
      container,
    };
    opener.lastIndex = match.index + fence.length;
  }
}

/**
 * Assigns one deterministic citation id to each captured \`\`\`sql fence with a body, numbered by
 * detail-slot then block order, appended to the fence's info string (\`\`\`sql S7). Never an inline
 * marker: brackets collide with T-SQL and Markdown links. Pure over `detailSlots`, so the envelope
 * builder and the handler agree on ids without shared state. `EvidenceBlock.raw` is the unannotated
 * block; the id exists only in the copy the model reads.
 *
 * @returns `slots`: the slots with ids in the fence info strings (new array; input unchanged);
 *   `blocks`: the id to block lookup {@link expandEvidenceRefs} resolves.
 */
export function assignEvidenceIds(
  detailSlots: readonly DetailSlot[],
): { readonly slots: DetailSlot[]; readonly blocks: ReadonlyMap<string, EvidenceBlock> } {
  const blocks = new Map<string, EvidenceBlock>();
  let n = 0;
  const slots = detailSlots.map(slot => ({
    ...slot,
    sections: slot.sections.map(section => {
      let cursor = 0;
      let text = '';
      for (const fence of locateSqlFences(section.text)) {
        if (fence.lines.length === 0) continue;
        n += 1;
        const id = `S${n}`;
        const info = fence.info.trimEnd();
        blocks.set(id, { id, nodeId: slot.nodeId, raw: [`\`\`\`sql${info}`, ...fence.lines, '```'].join('\n') });
        const infoEnd = fence.start + '```sql'.length + info.length;
        text += `${section.text.slice(cursor, infoEnd)} ${id}`;
        cursor = infoEnd;
      }
      if (cursor === 0) return section;
      return { ...section, text: text + section.text.slice(cursor) };
    }),
  }));
  return { slots, blocks };
}

/** Where a fence stands on its line, widened over a parenthesis pair that wraps only the fence. */
interface FenceExtent {
  readonly lineStart: number;
  /** Offset of the line's newline, or `text.length` on the last line. */
  readonly lineEnd: number;
  /** Start of the fence, or of the `(` that wraps it. */
  readonly from: number;
  /** End of the fence, or just past the `)` that wraps it. */
  readonly to: number;
}

/** Locates `fence` on its line; a `(` before and `)` after it, nothing between, join the extent. */
function fenceExtent(text: string, fence: LocatedSqlFence): FenceExtent {
  const lineStart = text.lastIndexOf('\n', fence.start - 1) + 1;
  const newline = text.indexOf('\n', fence.end);
  const lineEnd = newline === -1 ? text.length : newline;
  const open = /[ \t]*\([ \t]*$/.exec(text.slice(lineStart + fence.container.length, fence.start));
  const close = /^[ \t]*\)/.exec(text.slice(fence.end, lineEnd));
  const wrapped = open !== null && close !== null;
  const from = wrapped ? fence.start - open[0].length : fence.start;
  const to = wrapped ? fence.end + close[0].length : fence.end;
  return { lineStart, lineEnd, from, to };
}

/**
 * Renders `blockLines` where `fence` stands as a block that starts on its own line and ends before
 * a line break, indented to the fence's container so a list item or block quote keeps it. Prose
 * before the fence stays before it; prose after continues on a new line.
 *
 * @returns `out`: text from `cursor` through the block; `cursor`: where the caller resumes copying
 *   `text`.
 */
function placeFenceBlock(
  text: string,
  cursor: number,
  fence: LocatedSqlFence,
  extent: FenceExtent,
  blockLines: readonly string[],
): { out: string; cursor: number; offset: number } {
  const indent = containerIndent(fence.container);
  const ownStart = text.slice(extent.lineStart, extent.from) === fence.container;
  const before = ownStart ? text.slice(cursor, extent.from) : `${text.slice(cursor, extent.from).trimEnd()}\n`;
  const offset = before.length + (ownStart ? 0 : indent.length);
  const block = blockLines.map((line, k) => (line && (k > 0 || !ownStart) ? indent + line : line)).join('\n');
  const after = text.slice(extent.to, extent.lineEnd);
  const rest = after.trimStart();
  if (rest === '') return { out: before + block, cursor: extent.to, offset };
  return { out: `${before}${block}\n${indent}`, cursor: extent.to + after.length - rest.length, offset };
}

/**
 * Expands evidence references in one rendered text field: a \`\`\`sql fence whose info string ends
 * in a served id (closed with no body, or the one-line form) is replaced by the captured block.
 *
 * CommonMark opens a fenced block only at a line start, so the block starts on its own line,
 * indented to the enclosing list item or block quote; prose before and after stays on its own
 * lines. A `( )` pair wrapping only the reference is dropped with it. A fence that carries its own
 * SQL stays as written, and a reference expands even when the section already shows that SQL.
 * Unknown ids go to `unknownIds` and unclosed blocks to `malformedRefs`, so one rejection names
 * every fault. Only a rendering copy is expanded: the held draft keeps short references.
 *
 * @param text - One authored text field.
 * @param blocks - The id to block lookup from {@link assignEvidenceIds}.
 * @param sources - Records the quoted node per fence, before the citation ids disappear.
 */
export function expandEvidenceRefs(
  text: string,
  blocks: ReadonlyMap<string, EvidenceBlock>,
  sources?: Map<number, string>,
): { text: string; unknownIds: string[]; malformedRefs: string[] } {
  const fences = [...locateSqlFences(text)];
  const byStart = new Map(fences.map(fence => [fence.start, fence]));
  const malformedRefs: string[] = [];
  const unknownIds: string[] = [];
  let coveredUntil = 0;
  for (const marker of text.matchAll(/```sql([^\n`]*)/gi)) {
    if (marker.index < coveredUntil) continue;
    const valid = byStart.get(marker.index);
    if (valid) {
      coveredUntil = valid.end;
      continue;
    }
    const id = EVIDENCE_ID_INFO.exec(marker[1])?.[1];
    malformedRefs.push(id ?? 'unlabelled SQL');
    if (id && !blocks.has(id)) unknownIds.push(id);
  }
  let out = '';
  let cursor = 0;
  for (const fence of fences) {
    const id = EVIDENCE_ID_INFO.exec(fence.info)?.[1];
    if (!id || fence.lines.length > 0) continue;
    const block = blocks.get(id);
    if (!block) {
      unknownIds.push(id);
      continue;
    }
    const placed = placeFenceBlock(text, cursor, fence, fenceExtent(text, fence), block.raw.split('\n'));
    sources?.set(out.length + placed.offset, block.nodeId);
    out += placed.out;
    cursor = placed.cursor;
  }
  return { text: out + text.slice(cursor), unknownIds, malformedRefs };
}

/**
 * Final Markdown also accepts tilde fences and whitespace before the language. Skip other
 * languages as a whole, including examples that contain literal SQL fences.
 */
function* reportSqlBlocks(text: string) {
  const opener = /^([ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})([^\r\n]*)\r?\n/gm;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const [, prefix, marker, info] = match;
    const close = new RegExp(`^[ \\t>]*${marker[0]}{${marker.length},}[ \\t]*\\r?$`, 'gm');
    const start = opener.lastIndex;
    close.lastIndex = start;
    const end = close.exec(text)?.index ?? text.length;
    opener.lastIndex = end === text.length ? end : close.lastIndex;
    if (info.trim().toLowerCase() === 'sql') {
      yield { offset: match.index + prefix.length, start, end, indent: containerIndent(prefix) };
    }
  }
}

/**
 * Builds the rendered description markdown from the AI's structured parts, the sole source of the
 * blob shown in `AiDescriptionOverlay`. Section numbering, badge chips and object lines are
 * engine-owned.
 *
 * A node linked from several sections is normalized, not rejected: the first section keeps the
 * badge and object link, and later links are returned in `droppedSectionLinks`. Each section ends
 * with one `<small>Objects:` line; in the panel the names stay focus links.
 *
 * `title`, `intro`, `closing` and section text arrive with evidence references already expanded
 * ({@link expandEvidenceRefs}).
 *
 * @param sections - AI-authored sections (unique labels) with node associations and text.
 * @param opts - Optional wrapper blocks for the final document.
 * @returns The numbered badges, the assembled markdown description, and the first-wins dropped
 *   duplicate section links.
 */
export function orderAndAssemble(
  sections: Array<{ label: string; node_ids?: string[]; text?: string }>,
  opts?: {
    title?: string;
    intro?: string;
    /** Engine-owned block (e.g. the CT column chain) inserted between intro and first section. */
    preface?: string;
    closing?: string;
    /** Optional node lookup for the per-section object line. */
    nodeMap?: Map<string, { id: string; name: string }>;
    /** Only final previews annotate quoted SQL. A failed draft stays verbatim. */
    getDdl?: (id: string) => string | undefined;
    /** Citation owners by fence offset in each wrapper field or section index. */
    sources?: ReadonlyMap<string | number, ReadonlyMap<number, string>>;
    blocks?: ReadonlyMap<string, EvidenceBlock>;
  },
): {
  badges: Array<{ node_id: string; text: string }>;
  description: string;
  droppedSectionLinks: Array<{ node_id: string; dropped_from: string; kept_in: string }>;
} {
  const uniqueLabels = [...new Set(sections.map(sec => sec.label))];
  const labelToNumber = new Map(uniqueLabels.map((label, i) => [label, i + 1]));

  const nodeToLabel = new Map<string, string>();
  const labelToNodeIds = new Map<string, string[]>();
  const droppedSectionLinks: Array<{ node_id: string; dropped_from: string; kept_in: string }> = [];
  for (const { label, node_ids } of sections) {
    let kept = labelToNodeIds.get(label);
    if (!kept) { kept = []; labelToNodeIds.set(label, kept); }
    for (const id of node_ids ?? []) {
      const owner = nodeToLabel.get(id);
      if (owner !== undefined) {
        if (owner !== label) droppedSectionLinks.push({ node_id: id, dropped_from: label, kept_in: owner });
        continue;
      }
      nodeToLabel.set(id, label);
      kept.push(id);
    }
  }

  const badges = [...nodeToLabel].map(([node_id, label]) => ({ node_id, text: `${labelToNumber.get(label)} ${label}` }));

  // Amended sections keep the expanded SQL. A unique captured block still identifies its owner.
  const captured = new Map<string, string | null>();
  for (const block of opts?.blocks?.values() ?? []) {
    const body = block.raw.split('\n').slice(1, -1).join('\n').trim();
    const prior = captured.get(body);
    captured.set(body, prior === undefined || prior === block.nodeId ? block.nodeId : null);
  }
  let hasSql = false;
  const render = (text: string, field: string | number, ids: readonly string[] = []) => {
    if (!opts?.getDdl) return text;
    const sources = opts.sources?.get(field);
    let out = '', cursor = 0;
    for (const { offset, start, end, indent } of reportSqlBlocks(text)) {
      hasSql = true;
      const sql = text.slice(start, end);
      const body = indent ? sql.split('\n').map(line => line.startsWith(indent) ? line.slice(indent.length) : line).join('\n') : sql;
      const owner = sources?.get(offset) ?? captured.get(body.trim()) ?? (ids.length === 1 ? ids[0] : undefined);
      out += text.slice(cursor, start) + markSqlComments(sql, owner ? opts.getDdl(owner) : undefined);
      cursor = end;
    }
    return out + text.slice(cursor);
  };
  const parts: string[] = [];
  if (opts?.title)        parts.push(`# ${render(opts.title, 'title')}`);
  if (opts?.intro)        parts.push(render(opts.intro, 'intro'));
  if (opts?.preface)      parts.push(opts.preface);
  const sectionMap = new Map(sections.map((sec, i) => [sec.label, render(sec.text ?? '', i, sec.node_ids)]));
  for (const label of uniqueLabels) {
    const n = labelToNumber.get(label)!;
    const text = sectionMap.get(label) ?? '';
    const nodeIds = labelToNodeIds.get(label) ?? [];
    let objectLine = '';
    if (opts?.nodeMap && nodeIds.length > 0) {
      const links = nodeIds
        .map(id => opts.nodeMap!.get(id))
        .filter((node): node is { id: string; name: string } => !!node)
        .map(node => `[${node.name}](${FOCUS_NODE_HREF_PREFIX}${encodeFocusNodeId(node.id)})`);
      if (links.length > 0) objectLine = `<small>Objects: ${links.join(', ')}</small>`;
    }
    let section = `## ${n} ${label}`;
    if (text)       section += `\n\n${text}`;
    if (objectLine) section += `\n\n${objectLine}`;
    parts.push(section);
  }
  if (opts?.closing) parts.push(`---\n\n${render(opts.closing, 'closing')}`);
  if (hasSql) {
    parts.push('<small>`@ai` marks comments written by the AI. `-- ...` marks left-out lines. Neither is in the original SQL.</small>');
  }

  return { badges, description: parts.join('\n\n'), droppedSectionLinks };
}

/**
 * The `aiMetadata` of an `ai-view-preview`, built once for the panel's final presentation and the
 * graph preview from the validated view fields and {@link orderAndAssemble}'s badges and
 * description. Column-trace data is the caller's to add.
 */
export function buildPreviewMetadata<S extends string | undefined, D extends string | undefined>(
  view: {
    summary: S;
    description: D;
    layout_direction?: 'LR' | 'TB';
    highlight_groups: NonNullable<PresentResultInput['highlight_groups']>;
    badges: Array<{ node_id: string; text: string }>;
    notes: Array<{ nodeId: string; text: string }>;
  },
  origin: { modelName: string; runId?: string },
): AIViewMetadata & { summary: S; description: D } {
  return {
    summary: view.summary,
    description: view.description,
    createdAt: new Date().toISOString(),
    modelName: origin.modelName,
    runId: origin.runId,
    highlightGroups: view.highlight_groups.map(g => ({ label: g.label, color: g.color, nodeIds: g.node_ids })),
    badges: view.badges.map(b => ({ nodeId: b.node_id, text: b.text })),
    notes: view.notes,
    layoutDirection: view.layout_direction,
  };
}

/**
 * One validated CT column-flow edge, reduced to the structural fields the chain table reads.
 *
 * @remarks Structural on purpose: the sm-side `ColumnEdge` satisfies it without an import, so
 * this assembler stays a pure document builder with no dependency on navigation state.
 */
export type ColumnChainEdge = {
  /** Node the edge was analyzed at. */
  hop_node?: string;
  /** 1-based hop index the edge was traced at. */
  hop: number;
  /** Source node id. */
  from_node: string;
  /** Source column name. */
  from_col: string;
  /** Destination node id. */
  to_node: string;
  /** Destination column name. */
  to_col: string;
  /** Recorded contributor roles; omitted when not established. */
  transforms?: readonly ColumnTransformClass[];
  /** Set when the engine placed a value edge on the indirect side. */
  indirect?: true;
};

/**
 * Builds the engine-owned "Column Chain" preface of a CT result from the validated direct
 * column-flow edges (an indirect fact is not a chain step), as one deterministic
 * Output | Source | Role table, so it cannot drift from the recorded edges.
 * Rows are grouped by output in first-capture order, then by hop; each output is named on its
 * first row only; a row repeating an earlier row's source and roles (another writer of the same
 * column) is shown once. The hop index is not shown: it identifies evidence capture, not a
 * storage step.
 * The unnumbered `## Column Chain` heading takes no section number or navigation chip; the
 * renderer collapses it into supporting evidence.
 *
 * @param nodeMap - Catalog nodes by id: source-case `fullName`, a file source by its file name;
 *   marks computed table columns.
 * @param start - The traced object and its target columns: a computed one that no direct edge names
 *   gets an Output row of its own, with an empty Source.
 * @returns The preface markdown, or `undefined` when there is no row.
 */
export function buildColumnChainPreface(
  edges: readonly ColumnChainEdge[],
  nodeMap?: ReadonlyMap<string, { fullName: string; name?: string; externalType?: string; hasColumns?: boolean } & NonNullable<Parameters<typeof computedColumns>[0]>>,
  identifierCaseSensitive?: boolean,
  start?: { node: string; columns: readonly string[] },
): string | undefined {
  const direct = edges.filter(edge => !isIndirectEdge(edge));
  const columnKey = (node: string, col: string) => JSON.stringify([node, normalizeColName(col, identifierCaseSensitive)]);
  const scalar = (id: string, object = nodeMap?.get(id)) =>
    object?.type === 'function' && !object.hasColumns && !object.columns?.length;
  // A scalar function has no column: its hop's edges end at it, if it leads on to the same output.
  const shown = direct.map(edge => edge.hop_node && edge.from_node !== edge.hop_node
    && scalar(edge.hop_node) && direct.some(next => next.from_node === edge.hop_node
      && columnKey(next.to_node, next.to_col) === columnKey(edge.to_node, edge.to_col))
    ? { ...edge, to_node: edge.hop_node } : edge);
  const outputs = new Map<string, ColumnChainEdge[]>();
  for (const edge of shown.sort((a, b) => a.hop - b.hop)) {
    const key = JSON.stringify([edge.to_node, scalar(edge.to_node) || edge.to_col]);
    const group = outputs.get(key);
    if (group) group.push(edge);
    else outputs.set(key, [edge]);
  }
  const formulaOf = (node: string, col: string) =>
    computedColumns(nodeMap?.get(node), identifierCaseSensitive).get(normalizeColName(col, identifierCaseSensitive));
  const column = (node: string, col: string) => {
    const formula = formulaOf(node, col);
    const mark = formula ? ` computed: ${codeSpan(joinSqlLines(formula), { escapePipe: true })}` : formula === '' ? ' computed' : '';
    const object = nodeMap?.get(node);
    const owner = object?.externalType === 'file' && object.name ? quoteIdentifier(object.name) : object?.fullName ?? node;
    if (scalar(node)) return codeSpan(owner, { escapePipe: true });
    return codeSpan(`${owner}.${col}`, { escapePipe: true }) + mark;
  };
  const mapped = new Set(direct.flatMap(edge => [columnKey(edge.from_node, edge.from_col), columnKey(edge.to_node, edge.to_col)]));
  const unmapped = (start?.columns ?? []).filter(col => !mapped.has(columnKey(start!.node, col))
    && formulaOf(start!.node, col) !== undefined);
  if (direct.length === 0 && unmapped.length === 0) return undefined;
  const rows = [...outputs.values()].flatMap(group => {
    const cells = new Map(group.map(edge => {
      const cell = `${column(edge.from_node, edge.from_col)} | ${edge.transforms?.map(role => codeSpan(role, { escapePipe: true })).join(', ') ?? ''}`;
      return [JSON.stringify([edge.from_node, cell]), cell];
    }));
    return [...cells.values()].map((cell, i) => `| ${i === 0 ? column(group[0].to_node, group[0].to_col) : ''} | ${cell} |`);
  });
  const startRows = unmapped.map(col => `| ${column(start!.node, col)} |  |  |`);
  return ['## Column Chain', ['| Output | Source | Role |', '| --- | --- | --- |', ...startRows, ...rows].join('\n')].join('\n\n');
}

/**
 * Detail-slot node ids a present call must link from `sections[].node_ids[]`: slots whose node is
 * rendered. The envelope lists this set and {@link findUnrenderedDetailSlotIds} enforces it.
 */
export function requiredDetailSlotIds(
  slotNodeIds: readonly string[],
  renderedNodeIds: ReadonlySet<string>,
): string[] {
  return slotNodeIds.filter(id => renderedNodeIds.has(id));
}

/**
 * Column-chain node ids a present call must cover: nodes of the direct and indirect column edges
 * the render keeps that have no detail slot and are not pruned. The envelope lists this set and the
 * handler enforces it.
 *
 * @param exemptNodeIds - Node ids with a detail slot or a prune state.
 * @param keyOf - Identifier key under the model's case sensitivity.
 */
export function requiredCtChainNodeIds(
  edges: ReadonlyArray<{ from_node: string; to_node: string; hop_node: string }>,
  renderedNodeIds: readonly string[],
  exemptNodeIds: readonly string[],
  keyOf: (id: string) => string,
): string[] {
  if (edges.length === 0) return [];
  const exempt = new Set(exemptNodeIds.map(keyOf));
  const chain = new Set(edges.flatMap(edge => [keyOf(edge.from_node), keyOf(edge.to_node), keyOf(edge.hop_node)]));
  return renderedNodeIds.filter(id => chain.has(keyOf(id)) && !exempt.has(keyOf(id)));
}

/**
 * Reports which delivered `detail_slots[]` reached no rendered section. Only a
 * `sections[].node_ids[]` link places a slot's findings in the walkthrough: a note never counts.
 * Accepting notes let a CT render park every formula-bearing hop on a caption and ship a chain
 * table in place of the BB walkthrough. The caller reports each id as a
 * {@link PresentResultViolation} naming `sections` only.
 *
 * @param slotNodeIds - Delivered `detail_slots[].nodeId` values for nodes in the current result
 *   graph (a slot whose node the render dropped cannot be linked, so requiring it would contradict
 *   the node-id check).
 * @returns Slot ids absent from every `sections[].node_ids[]`, in `slotNodeIds` order; empty
 *   without authored sections or when all are linked.
 */
export function findUnrenderedDetailSlotIds(
  slotNodeIds: readonly string[],
  input: PresentResultInput,
): string[] {
  if (slotNodeIds.length === 0 || !input.sections || input.sections.length === 0) return [];
  const sectionNodeIds = new Set<string>();
  for (const sec of input.sections) for (const id of sec.node_ids ?? []) sectionNodeIds.add(id);
  return slotNodeIds.filter(id => !sectionNodeIds.has(id));
}

/**
 * Validates `present_result` input against contracts the schema cannot express: node-id resolution
 * against the result graph and highlight/section/note coverage. The served stage schema has already
 * checked shape. Markdown syntax is never validated; an unknown evidence id in the text does
 * reject. `assembledDescription` is engine-built and never read from `input`.
 *
 * @param externalViolations - Findings needing context this function lacks (captured evidence,
 *   result graph), reported with the structural rules.
 * @param graphEdits - The served schema takes graph edits, so the add-node route is offered.
 * @param nodeIdState - Classifies an id the result graph cannot link. Omitted, every offender is
 *   `not_in_model`.
 * @returns A request object, or a structured error with correction hints.
 */
export function validatePresentResult(
  input: PresentResultInput,
  resolvedNodeIds: string[],
  assembledBadges?: Array<{ node_id: string; text: string }>,
  assembledDescription?: string,
  externalViolations: readonly PresentResultViolation[] = [],
  graphEdits = true,
  nodeIdState?: PresentNodeIdStateLookup,
  entryIndexes: { readonly sections?: readonly number[]; readonly notes?: readonly number[] } = {},
): PresentResultRequest | PresentResultFailure {
  const errors: string[] = [];
  let allRepairable = true;
  const repairFields = new Set<PresentResultRepairField>();
  const issuePaths = new Set<string>();
  const pathUnlinkableIds = new Map<string, readonly string[]>();
  const pathEntryIds = new Map<string, readonly string[]>();
  const checks = externalViolations.flatMap(violation => violation.checks ?? []);
  const addError = (
    message: string,
    authorizedFields: readonly PresentResultRepairField[] = [],
    paths: readonly string[] = [],
    unlinkableIdsAtPath: readonly string[] = [],
    entryIds: readonly string[] = [],
  ): void => {
    errors.push(message);
    if (authorizedFields.length === 0) allRepairable = false;
    for (const f of authorizedFields) repairFields.add(f);
    for (const path of paths) {
      issuePaths.add(path);
      if (unlinkableIdsAtPath.length > 0) pathUnlinkableIds.set(path, unlinkableIdsAtPath);
      if (entryIds.length > 0) pathEntryIds.set(path, entryIds);
    }
  };

  for (const violation of externalViolations) {
    for (const message of violation.messages) {
      addError(message, violation.repairFields, violation.paths, [], violation.entryIds);
    }
  }

  // A state fault: no field of this call fixes an empty view, so it names none and is not
  // repairable.
  if (resolvedNodeIds.length === 0) {
    errors.push('No nodes in view — the result graph is empty');
    allRepairable = false;
  }

  const resolvedSet = new Set(resolvedNodeIds);
  // A list the call sent keeps the call's indexes in every pointer; an entry the call did not send
  // follows its entries.
  const sectionAt = (index: number): number => entryIndexes.sections?.[index] ?? index;
  const noteAt = (index: number): number => entryIndexes.notes?.[index] ?? index;
  const nodeIdStateCache = new Map<string, PresentNodeIdState>();
  const stateOf = (nodeId: string): PresentNodeIdState => {
    let state = nodeIdStateCache.get(nodeId);
    if (state === undefined) {
      state = nodeIdState?.(nodeId) ?? 'not_in_model';
      nodeIdStateCache.set(nodeId, state);
    }
    return state;
  };
  type NodeIdSite = { readonly path: readonly (string | number)[]; readonly id: string };
  const unlinkable: NodeIdSite[] = [
    ...(input.sections ?? []).flatMap((section, s) => (section.node_ids ?? []).map((id, i) => ({ path: ['sections', sectionAt(s), 'node_ids', i], id }))),
    ...(input.notes ?? []).map((note, n) => ({ path: ['notes', noteAt(n), 'node_id'], id: note.node_id })),
    ...(input.highlight_groups ?? []).flatMap((group, g) => (group.node_ids ?? []).map((id, i) => ({ path: ['highlight_groups', g, 'node_ids', i], id }))),
  ].filter(({ id }) => !resolvedSet.has(id));
  const unlinkableNodeIds = [...new Set(unlinkable.map(({ id }) => id))];
  const allHallucinated = unlinkableNodeIds.every(id => stateOf(id) === 'not_in_model');
  const routeServed = graphEdits
    ? unlinkableNodeIds.some(id => stateOf(id) !== 'not_in_model' && stateOf(id) !== 'out_of_scope')
    : !allHallucinated;
  const nodeIdNoun = allHallucinated ? 'contains unknown IDs' : 'names IDs the result graph cannot link';
  const historyReasons = externalViolations.flatMap(violation => violation.historyReason ?? []);
  const byIdState = (sites: readonly NodeIdSite[]) => {
    const byState = new Map<PresentNodeIdState, NodeIdSite[]>();
    for (const site of sites) {
      const state = stateOf(site.id);
      byState.set(state, [...(byState.get(state) ?? []), site]);
    }
    return [...byState];
  };
  let nodeIdHintNeeded = false;
  const rejectNodeIds = (field: 'sections' | 'notes' | 'highlight_groups', index: number, ids: readonly string[]) => {
    const prefix = [field, index];
    const sites = unlinkable.filter(({ path }) => path[0] === field && path[1] === index);
    const local = byIdState(sites);
    const elsewhere = nodeIdHintNeeded ? [] : byIdState(unlinkable.filter(site => !sites.includes(site)));
    const route = !nodeIdHintNeeded && routeServed ? ` ${graphEdits ? PRESENT_REAL_ID_ROUTE : 'The result graph is locked this stage.'}` : '';
    if (!nodeIdHintNeeded && graphEdits && routeServed) repairFields.add('add_node_ids');
    nodeIdHintNeeded = true;
    const render = (groups: ReturnType<typeof byIdState>, pointer: typeof jsonPointer) =>
      groups.map(([state, spots]) => `${spots.map(({ path }) => pointer(path)).join(', ')} — ${PRESENT_NODE_ID_STATE_TEXT[state]}`).join('; ');
    const body = (pointer: typeof jsonPointer) => `${nodeIdNoun}: ${render(local, pointer)}.`
      + (elsewhere.length > 0 ? ` Also unlinkable here: ${render(elsewhere, pointer)}.` : '') + route;
    const path = field === 'notes' ? [...prefix, 'node_id'] : prefix;
    if (field !== 'notes') {
      historyReasons.push({
        text: `node_ids ${body(patternPointer)}`, paths: [path.join('.')], code: REJECTION_CODES.validation,
        mentions: [...local, ...elsewhere].flatMap(([, spots]) => spots.map(site => site.path.join('.'))),
      });
    }
    addError(`${jsonPointer(path)}${field === 'notes' ? ' ' : ': node_ids '}${body(jsonPointer)}`, [field], [path.join('.')], ids);
  };

  for (const [sectionIndex, sec] of (input.sections ?? []).entries()) {
    const unknownIds = (sec.node_ids ?? []).filter(id => !resolvedSet.has(id));
    if (unknownIds.length > 0) rejectNodeIds('sections', sectionAt(sectionIndex), unknownIds);
  }
  for (const [noteIndex, note] of (input.notes ?? []).entries()) {
    if (!resolvedSet.has(note.node_id)) rejectNodeIds('notes', noteAt(noteIndex), [note.node_id]);
  }

  // A repair patch can leave a held draft without the field: the schema that requires it never saw
  // the merged draft.
  if (!input.highlight_groups) {
    addError('highlight_groups[] is required — provide at least 1 group using the Lineage palette (source / transform / target)', ['highlight_groups'], ['highlight_groups']);
  }
  for (const [groupIndex, g] of (input.highlight_groups ?? []).entries()) {
    const unknownIds = (g.node_ids ?? []).filter(nodeId => !resolvedSet.has(nodeId));
    if (unknownIds.length > 0) rejectNodeIds('highlight_groups', groupIndex, unknownIds);
  }

  if (errors.length > 0) {
    const resendList = [...repairFields];
    const faultHint = [
      ...new Set(externalViolations.flatMap(violation => violation.hint ?? [])),
      nodeIdHintNeeded ? PRESENT_NODE_ID_HINT : undefined,
    ].filter(Boolean).join(' ') || undefined;
    const unlinkable = [...pathUnlinkableIds].map(([path, ids], index) => {
      const accepted = index === 0 ? cappedAcceptedIds(resolvedNodeIds, ids[0]) : undefined;
      return {
        path,
        unlinkable: true as const,
        ...(accepted ? { accepts: accepted.ids, graph: true as const, ...(accepted.omitted > 0 ? { omitted: accepted.omitted } : {}) } : {}),
      };
    });
    const typedFaults = mergedFaults(issuePaths, externalViolations.flatMap(violation => violation.faults ?? []));
    const rejectionWith = (repair?: Resend): ToolRejection => {
      const hint = [faultHint, repair].filter(Boolean).join(' ');
      return makeRejection({
        fault: { code: REJECTION_CODES.validation, variant: 'messages', facts: { reason: errors.join('\n'), ...(hint ? { hint } : {}) }, typed: false },
        issuePaths: [...issuePaths],
        historyReasons,
        entryIds: [...new Set([...pathEntryIds.values()].flat())],
        ...(typedFaults ? { errors: typedFaults } : {}),
        ...(unlinkable.length > 0 || checks.length > 0 ? { checks: [...checks, ...unlinkable] } : {}),
      });
    };
    return {
      success: false,
      rejection: rejectionWith(),
      rejectionWith,
      repairable: allRepairable,
      repairFields: resendList,
    };
  }

  return {
    success: true,
    name: input.name,
    node_ids: resolvedNodeIds,
    summary: input.summary,
    description: assembledDescription!,
    layout_direction: input.layout_direction,
    highlight_groups: input.highlight_groups,
    badges: assembledBadges ?? [],
    notes: input.notes ?? [],
  };
}

/**
 * Nodes disconnected from the origin inside a result view, using undirected connectivity to match
 * the SM's lineage-closure semantics.
 *
 * @returns Sorted disconnected node ids; empty when closed.
 */
export function findDisconnectedViewNodes(
  nodeIds: ReadonlyArray<string>,
  edges: ReadonlyArray<[string, string, string]>,
  originNodeId: string,
): string[] {
  if (!originNodeId || !nodeIds.includes(originNodeId)) return [];
  const graph = new Graph({ type: 'undirected' });
  for (const id of nodeIds) graph.mergeNode(id);
  for (const [source, target] of edges) {
    if (graph.hasNode(source) && graph.hasNode(target)) graph.mergeEdge(source, target);
  }
  const reachable = new Set(connectedComponents(graph).find(component => component.includes(originNodeId)));
  return nodeIds.filter(id => !reachable.has(id)).sort();
}

/**
 * Finds sorted model node ids outside {@link viewNodeIds} along shortest undirected
 * {@link modelEdges} paths connecting {@link disconnectedIds} back to the connected component
 * rooted at {@link originNodeId}. Returns empty when none are reachable.
 */
export function findConnectingViewNodes(
  viewNodeIds: ReadonlyArray<string>,
  disconnectedIds: ReadonlyArray<string>,
  originNodeId: string,
  modelEdges: ReadonlyArray<{ readonly source: string; readonly target: string }>,
): string[] {
  if (!originNodeId || !viewNodeIds.includes(originNodeId) || disconnectedIds.length === 0) return [];
  const disconnectedSet = new Set(disconnectedIds);
  const viewSet = new Set(viewNodeIds);
  const connectedView = new Set(viewNodeIds.filter(id => !disconnectedSet.has(id)));
  const adj = new Map<string, Set<string>>();
  for (const { source, target } of modelEdges) {
    if (!adj.has(source)) adj.set(source, new Set());
    if (!adj.has(target)) adj.set(target, new Set());
    adj.get(source)!.add(target);
    adj.get(target)!.add(source);
  }
  const parent = new Map<string, string | null>();
  const queue = [...connectedView].sort();
  for (const id of queue) parent.set(id, null);
  for (let head = 0; head < queue.length; head++) {
    const neighbors = [...(adj.get(queue[head]!) ?? [])].sort();
    for (const neighbor of neighbors) {
      if (!parent.has(neighbor)) {
        parent.set(neighbor, queue[head]!);
        queue.push(neighbor);
      }
    }
  }
  const connecting = new Set<string>();
  for (const id of disconnectedIds) {
    if (!parent.has(id)) continue;
    for (let cur = parent.get(id) ?? null; cur !== null && !connectedView.has(cur); cur = parent.get(cur) ?? null) {
      if (!viewSet.has(cur)) connecting.add(cur);
    }
  }
  return [...connecting].sort();
}
