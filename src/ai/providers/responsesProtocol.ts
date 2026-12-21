/** OpenAI and Azure Responses strict-schema refusal codes shared across runtimes. */
export const OPENAI_STRICT_SCHEMA_REFUSAL_CODES = Object.freeze([
  'invalid_json_schema',
  'invalid_function_parameters',
] as const);

/** Whether a provider error code is an OpenAI or Azure Responses strict-schema refusal. */
export function isResponsesStrictSchemaRefusal(code: string | null | undefined): boolean {
  return (
    typeof code === 'string' &&
    (OPENAI_STRICT_SCHEMA_REFUSAL_CODES as readonly string[]).includes(code)
  );
}
