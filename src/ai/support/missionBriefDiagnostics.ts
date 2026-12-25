import { isRecord } from '../../utils/isRecord';

/**
 * Privacy-safe mission-brief diagnostics: mission text never reaches logs. Exact byte preservation
 * is verified by boundary tests, not a production fingerprint.
 */
/** Replaces mission text with provenance and length before diagnostics persist it. */
export function redactMissionBriefForLog(input: unknown): unknown {
  if (!isRecord(input) || !Object.hasOwn(input, 'mission_brief')) return input;
  const brief = input.mission_brief;
  return {
    ...input,
    mission_brief: {
      provenance: 'tool_payload',
      length: typeof brief === 'string' ? brief.length : null,
    },
  };
}
