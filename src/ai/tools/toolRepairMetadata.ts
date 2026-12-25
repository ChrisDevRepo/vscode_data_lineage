import { z } from 'zod';

/** Unserved metadata for locating prose and identifying node-id inputs during repair. */
export const toolRepairMetadata = z.registry<{
  prose?: readonly string[];
  acceptsMisplacedProse?: true;
  screenNodeId?: true;
}>();

/** Call-out for a fact the loaded model cannot confirm. */
export const MISSING_MODEL_FACT_HEADING = '"Not in the loaded model:"';
