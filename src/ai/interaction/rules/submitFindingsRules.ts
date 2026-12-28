import type { ClassificationValue } from '../../session/classification';
import { CLASSIFICATION_KEPT_ANGLES, sectionField } from '../../session/classification';
import type { CapturedSection } from '../../session/memoryManager';
import { REJECTION_CODES } from '../../support/rejectionCodes';
import { makeRejection, type ToolRejection } from '../../support/toolErrorEnvelope';

/**
 * Checks the section fields the locked classification requires. The `submit_findings` schema
 * already rejects off-lock fields, so only a missing locked angle reaches here. Unlocked, one
 * section of either angle suffices.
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
  return makeRejection({ fault: { code: REJECTION_CODES.invalidInput, variant, facts, typed: false }, issuePaths: fields });
}

/**
 * Reads section fields of a `submit_findings` payload (validated or held-rejected). Tolerant by
 * design: a blank or non-string body counts as absent, so it never covers a section or overwrites
 * a held body.
 */
export function extractRawSectionAngles(input: Readonly<Record<string, unknown>>): CapturedSection[] {
  return CLASSIFICATION_KEPT_ANGLES.both.flatMap(angle => {
    const text = input[sectionField(angle)];
    return typeof text === 'string' && text.trim() !== '' ? [{ angle, text }] : [];
  });
}
