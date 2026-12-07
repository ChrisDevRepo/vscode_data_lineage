/** Provider-neutral names and the rejection error for forced structured-output calls. */
import { REJECTION_CODES } from '../support/rejectionCodes';
import type { ToolRejection } from '../support/toolErrorEnvelope';

/** Synthetic tool every provider is offered for a forced structured-output call. */
export const STRUCTURED_OUTPUT_TOOL = 'structured_output';

/** Model-facing description attached to the synthetic structured-output tool. */
export const STRUCTURED_OUTPUT_TOOL_DESCRIPTION =
  'Return the structured result. Call this tool exactly once with the required fields.';

/** Model-facing description of the output format a `jsonSchema` lane answers in. */
export const STRUCTURED_OUTPUT_FORMAT_DESCRIPTION = 'The structured result, with the required fields.';

/** Stable structured-output rejection classifications used by graph recovery policy. */
export type StructuredOutputErrorCode =
  | typeof REJECTION_CODES.invalidStructuredOutput
  | typeof REJECTION_CODES.emptyStructuredOutput;

/** Bounded semantic failure returned to LangGraph without retaining raw provider output. */
export class StructuredOutputError extends Error {
  public readonly reason: string;

  constructor(
    /** The rejection the feedback ladder renders, as for a tool call. */
    public readonly rejection: ToolRejection,
    /** Stable classification used by graph retry policy. */
    public readonly code: StructuredOutputErrorCode,
  ) {
    super(`Structured output was rejected: ${rejection.reason}.`);
    this.reason = rejection.reason;
    this.name = 'StructuredOutputError';
  }
}
