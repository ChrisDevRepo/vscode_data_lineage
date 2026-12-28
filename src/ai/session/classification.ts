/**
 * Mission-type classification, selecting which synthesis subsections fire. A mechanical contract
 * (Zod enum): `business` omits the "#### Technical" subsection, `technical` treats the section body
 * as the technical write-up, `both` appends the subsection. The AI declares it as a REQUIRED
 * `start_exploration` parameter; Zod rejects missing or invalid values, so there is no engine-side
 * fallback. The gate states the value. The selection rule's one model-facing home is the field's
 * `.describe()`.
 */

import { z } from 'zod';

/** Zod enum for the mission-type classification value. */
export const ClassificationSchema = z.enum(['business', 'technical', 'both']);

export type ClassificationValue = z.infer<typeof ClassificationSchema>;

/** Short label per classification, for confirm-SM-start messages, banners and status lines. */
export const CLASSIFICATION_LABEL: Record<ClassificationValue, string> = {
  business: 'business-driven',
  technical: 'technical-driven',
  both: 'business + technical driven',
};

/**
 * Capture angle(s) a locked classification keeps. Shared by both readers that must not drift: the
 * `submit_findings` schema (`submitFindingsSchemaForMode`) and the lock validator
 * (`submitFindingsRules.ts`).
 */
export const CLASSIFICATION_KEPT_ANGLES: Record<ClassificationValue, readonly ('business' | 'technical')[]> = {
  business: ['business'],
  technical: ['technical'],
  both: ['business', 'technical'],
};

/**
 * The top-level `submit_findings` string field of one angle's section body. A string parameter,
 * so a provider that writes raw parameter text never JSON-escapes the prose.
 */
export const sectionField = (angle: 'business' | 'technical') => `${angle}_section` as const;
