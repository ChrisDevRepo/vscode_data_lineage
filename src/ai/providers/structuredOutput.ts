/** Provider-neutral names and the rejection error for forced structured-output calls. */
import { REJECTION_CODES } from '../support/rejectionCodes';

/** Synthetic tool every provider is offered for a forced structured-output call. */
export const STRUCTURED_OUTPUT_TOOL = 'structured_output';

/** Model-facing description attached to the synthetic structured-output tool. */
export const STRUCTURED_OUTPUT_TOOL_DESCRIPTION =
  'Return the structured result. Call this tool exactly once with the required fields.';

/** Stable structured-output rejection classifications used by graph recovery policy. */
export type StructuredOutputErrorCode =
  | typeof REJECTION_CODES.invalidStructuredOutput
  | typeof REJECTION_CODES.emptyStructuredOutput;

/** Bounded semantic failure returned to LangGraph without retaining raw provider output. */
export class StructuredOutputError extends Error {
  constructor(
    public readonly reason: string,
    /** Stable classification used by graph retry policy. */
    public readonly code: StructuredOutputErrorCode,
    /** Repair instruction: the schema-derived one, else the fixed correction of the code. */
    public readonly hint: string,
  ) {
    super(`Structured output was rejected: ${reason}.`);
    this.name = 'StructuredOutputError';
  }
}
