import type { ClassificationValue } from '../../session/classification';
import { CLASSIFICATION_KEPT_ANGLES, sectionField } from '../../session/classification';
import type { CapturedSection } from '../../session/memoryManager';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { makeRejection, type ToolRejection } from '../../support/toolErrorEnvelope';

/**
 * Validates findings carry the section field(s) the locked classification requires, read from the
 * same {@link CLASSIFICATION_KEPT_ANGLES} the per-dispatch `submit_findings` schema serves. An
 * off-lock field fails that schema before this validator runs, so this rule only catches a locked
 * angle that is missing, not a surplus one. Without a lock, one section of either angle suffices.
 *
 * @returns The rejection at the missing fields, or `null` when the lock is met.
 */
export function validateSectionsAgainstClassification(
  sections: CapturedSection[] | undefined,
  classification: ClassificationValue | undefined,
): ToolRejection | null {
  const angles = new Set((sections ?? []).map(s => s.angle));
  const required = CLASSIFICATION_KEPT_ANGLES[classification ?? 'both'];
  const fields = (classification || angles.size === 0 ? required.filter(angle => !angles.has(angle)) : []).map(sectionField);
  if (fields.length === 0) return null;
  const facts = { classification, required: required.map(sectionField).join(' and '), missing: fields.join(classification ? ' and ' : ' or ') };
  const variant = classification ? 'locked' : 'unlocked';
  return makeRejection({ code: REJECTION_CODES.invalidInput, faults: [{ code: REJECTION_CODES.invalidInput, variant, facts, typed: false }], issuePaths: fields });
}

/**
 * Reads the section fields of a `submit_findings` payload into angle-bearing entries, for a
 * validated payload (`toHopFinding` in `toolSchemas.ts`) and a rejected one being held. Tolerant on
 * purpose: a blank or non-string body is absent, so it never counts toward coverage and never
 * overwrites a held body.
 *
 * @param input - The raw or normalized tool input.
 */
export function extractRawSectionAngles(input: Readonly<Record<string, unknown>>): CapturedSection[] {
  return CLASSIFICATION_KEPT_ANGLES.both.flatMap(angle => {
    const text = input[sectionField(angle)];
    return typeof text === 'string' && text.trim() !== '' ? [{ angle, text }] : [];
  });
}
