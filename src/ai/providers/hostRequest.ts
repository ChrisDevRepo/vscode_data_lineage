import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  ANTHROPIC_ADAPTIVE_THINKING,
  ANTHROPIC_BETA_HEADER,
  ANTHROPIC_VERSION,
  ANTHROPIC_VERSION_HEADER,
  anthropicBetas,
} from './anthropicProtocol';
import { DEFAULT_EFFORT, effortOf, isAppFilledKey, entryBody, levelOf, type HostedModelEntry, type HostedCompatibleEntry, type NamedModelEntry } from './modelEntries';
import { isRecord } from '../../utils/isRecord';
import { hostRoutes, hasForbiddenOptionKey } from './hostRoutes';

/** Restrictions supplied by the trusted host for this model grant. */
export type HostRequestPolicy = {
  /** Function tool names permitted in definitions, choices and replay. Defaults to none. */
  readonly allowedTools?: readonly string[];
} & ({
  /** The authorized host effort setting used when the entry specifies none. */
  readonly defaultEffort?: string;
  readonly allowedEfforts?: never;
} | {
  /**
   * The levels a viewer may choose when the entry specifies none; a request without a level
   * stays valid.
   */
  readonly allowedEfforts: readonly string[];
  readonly defaultEffort?: never;
});

const object = z.record(z.string(), z.json());
const text = z.strictObject({ type: z.literal('text'), text: z.string() });
const status = z.enum(['in_progress', 'completed', 'incomplete']).optional();
/** Exactly the value the entry holds. */
const exactly = (value: unknown) => z.json().refine(actual => isDeepStrictEqual(actual, value));
const exactFields = (held: Record<string, unknown>) => (
  Object.fromEntries(Object.entries(held).map(([key, value]) => [key, exactly(value)]))
);
const responsePart = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('input_text'), text: z.string() }),
  z.strictObject({ type: z.literal('output_text'), text: z.string(), annotations: z.array(object),
    logprobs: z.array(object).optional() }),
  z.strictObject({ type: z.literal('refusal'), refusal: z.string() }),
]);

const textFormat = z.strictObject({ type: z.literal('json_schema'), name: z.string(), schema: object,
  description: z.string().optional(), strict: z.boolean().optional() }).optional();
const outputFormat = z.strictObject({ type: z.literal('json_schema'), schema: object }).optional();

function responses(entry: HostedModelEntry, name: z.ZodType<string>, effort: z.ZodType | undefined) {
  const item = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('message'), role: z.enum(['system', 'developer', 'user', 'assistant']),
      content: z.union([z.string(), z.array(responsePart)]), id: z.string().optional(), status,
      phase: z.enum(['commentary', 'final_answer']).nullable().optional() }),
    z.strictObject({ type: z.literal('reasoning'), id: z.string(), status,
      summary: z.array(z.strictObject({ type: z.literal('summary_text'), text: z.string() })),
      content: z.array(z.strictObject({ type: z.literal('reasoning_text'), text: z.string() })).optional(),
      encrypted_content: z.string().nullable().optional() }),
    z.strictObject({ type: z.literal('function_call'), name, arguments: z.string(), call_id: z.string(),
      id: z.string().optional(), status }),
    z.strictObject({ type: z.literal('function_call_output'), call_id: z.string(), output: z.string(),
      id: z.string().optional(), status }),
  ]);
  return z.strictObject({
    model: z.literal(entry.model),
    input: z.array(item).min(1),
    stream: z.boolean().optional(),
    // A parameter the entry holds replaces this with its exact value.
    max_output_tokens: z.never().optional(),
    reasoning: (effort ? z.strictObject({ effort }) : z.never()).optional(),
    text: z.strictObject({ format: textFormat }).optional(),
    tools: z.array(z.strictObject({ type: z.literal('function'), name, description: z.string().optional(),
      parameters: object, strict: z.boolean().optional() })).optional(),
    tool_choice: z.union([z.enum(['auto', 'required', 'none']),
      z.strictObject({ type: z.literal('function'), name })]).optional(),
    ...(entry.provider === 'azure' ? { parallel_tool_calls: z.literal(false).optional() } : {}),
  });
}

function completions(entry: HostedCompatibleEntry, name: z.ZodType<string>) {
  const content = z.union([z.string(), z.array(text)]);
  const call = z.strictObject({
    type: z.literal('function'), id: z.string(),
    function: z.strictObject({ name, arguments: z.string() }),
  });
  const message = z.discriminatedUnion('role', [
    z.strictObject({ role: z.enum(['system', 'developer', 'user']), content }),
    z.strictObject({ role: z.literal('assistant'), content: content.nullable(),
      tool_calls: z.array(call).optional() }),
    z.strictObject({ role: z.literal('tool'), name: name.optional(), tool_call_id: z.string(), content }),
  ]);
  return z.strictObject({
    model: z.literal(entry.model),
    messages: z.array(message).min(1),
    stream: z.boolean().optional(),
    stream_options: z.strictObject({ include_usage: z.literal(true) }).optional(),
    tools: z.array(z.strictObject({ type: z.literal('function'),
      function: z.strictObject({ name, description: z.string().optional(), parameters: object,
        strict: z.boolean().optional() }) })).optional(),
    tool_choice: z.union([z.enum(['auto', 'required', 'none']),
      z.strictObject({ type: z.literal('function'), function: z.strictObject({ name }) })]).optional(),
  });
}

function messages(entry: NamedModelEntry, name: z.ZodType<string>, effort: z.ZodType | undefined) {
  const block = z.discriminatedUnion('type', [
    text,
    z.strictObject({ type: z.literal('thinking'), thinking: z.string(), signature: z.string() }),
    z.strictObject({ type: z.literal('redacted_thinking'), data: z.string() }),
    z.strictObject({ type: z.literal('tool_use'), name, id: z.string(), input: object,
      caller: z.strictObject({ type: z.literal('direct') }).optional() }),
    z.strictObject({ type: z.literal('tool_result'), tool_use_id: z.string(),
      is_error: z.boolean().optional(), content: z.union([z.string(), z.array(text)]) }),
  ]);
  return z.strictObject({
    model: z.literal(entry.model),
    max_tokens: z.never().optional(),
    stream: z.boolean().optional(),
    thinking: z.strictObject({
      type: z.literal(ANTHROPIC_ADAPTIVE_THINKING.type),
      block_binding: z.strictObject({ prefix_mismatch_behavior:
        z.literal(ANTHROPIC_ADAPTIVE_THINKING.block_binding.prefix_mismatch_behavior) }),
    }).optional(),
    output_config: z.strictObject({ effort: (effort ?? z.never()).optional(), format: outputFormat })
      .refine((v) => v.effort !== undefined || v.format !== undefined, 'output_config must set effort or format')
      .optional(),
    system: z.union([z.string(), z.array(text.extend({
      cache_control: z.strictObject({ type: z.literal('ephemeral') }).optional() }))]).optional(),
    messages: z.array(z.strictObject({ role: z.enum(['user', 'assistant']),
      content: z.union([z.string(), z.array(block)]) })).min(1),
    tool_choice: z.strictObject({ type: z.literal('auto') }).optional(),
    tools: z.array(z.strictObject({ name, description: z.string().optional(),
      input_schema: object, strict: z.boolean().optional() })).optional(),
  });
}

/**
 * One parameter the entry holds: exactly its value. Into `reasoning`, `text` and `output_config`
 * the app also adds the answer format, or the host's level where the entry states none.
 */
function entryParameter(
  entry: HostedModelEntry, key: string, value: unknown, effort: z.ZodType | undefined,
): z.ZodType {
  const anthropic = entry.provider === 'anthropic';
  const level = effort && { effort: effort.optional() };
  const filled = anthropic
    ? key === 'output_config' && { format: outputFormat, ...level }
    : (key === 'text' && { format: textFormat }) || (key === 'reasoning' && level);
  return filled && isRecord(value) ? z.strictObject({ ...filled, ...exactFields(value) }) : exactly(value);
}

/** A serialized request on one of the provider's authorized routes. */
export interface ValidatedHostRequest {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

/**
 * Non-auth protocol headers derived from the trusted entry and validated request.
 * Serverless proxies merge these with their own authentication headers.
 */
export function hostRequestHeaders(
  entry: HostedModelEntry, validated: ValidatedHostRequest,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (validated.method === 'POST') headers['content-type'] = 'application/json';
  if (entry.provider === 'anthropic') {
    headers[ANTHROPIC_VERSION_HEADER] = ANTHROPIC_VERSION;
    const { thinking, output_config: output } = validated.body ?? {};
    const betas = anthropicBetas(thinking, isRecord(output) && output.task_budget);
    if (betas.length) headers[ANTHROPIC_BETA_HEADER] = betas.join(',');
  }
  return headers;
}

/**
 * Validates the method, full pathname and JSON body of an untrusted serialized HostFetch call
 * against the entry and policy. The host owns authentication, destination, credentials and size
 * limits, and must send only the returned method, path and body. Throws outside the provider
 * contract.
 */
export function validateHostRequest(
  entry: HostedModelEntry, input: unknown, policy: HostRequestPolicy = {},
): ValidatedHostRequest {
  const name = z.string().min(1).refine(value => policy.allowedTools?.includes(value) === true);
  const levels = entry.provider === 'openai-compatible' ? [] : levelOf(entry) === undefined && policy.allowedEfforts
    ? policy.allowedEfforts.filter(level => level !== DEFAULT_EFFORT)
    : [effortOf(entry, policy)].filter(level => level !== undefined);
  const effort = levels.length > 0 ? z.literal(levels) : undefined;
  const compatible = entry.provider === 'openai-compatible';
  const body = entry.provider === 'anthropic' ? messages(entry, name, effort)
    : compatible && entry.apiType === 'chat-completions' ? completions(entry, name)
    : responses(entry, name, effort);
  const options = Object.fromEntries(Object.entries(compatible ? entryBody(entry) : entry.requestBody).map(([key, value]) => {
    // A host route stores no request: `store` passes only as false.
    if (isAppFilledKey(entry.provider, key)
        || ((key === 'text' || key === 'output_config') && isRecord(value) && 'format' in value)
        || (key === 'store' && (value !== false || entry.provider === 'anthropic'))
        || hasForbiddenOptionKey({ [key]: value })) {
      throw new Error('Invalid host request option.');
    }
    const expected = z.json().safeParse(value);
    if (!expected.success || !isDeepStrictEqual(value, expected.data)) {
      throw new Error('Invalid host request option.');
    }
    return [key, entryParameter(entry, key, expected.data, effort)];
  }));
  const post = z.strictObject({ method: z.literal('POST'), path: z.string(),
    body: body.extend(options) });
  const get = z.strictObject({ method: z.literal('GET'), path: z.string() });
  const result = z.discriminatedUnion('method', [get, post]).safeParse(input);
  // Zod's JSON records omit __proto__; reject a request if parsing changed any value.
  if (!result.success || !isDeepStrictEqual(input, result.data) ||
      (result.data.method === 'POST' && 'stream_options' in result.data.body && !result.data.body.stream) ||
      !hostRoutes(entry).includes(`${result.data.method} ${result.data.path}`)) {
    throw new Error('Unexpected host request.');
  }
  return result.data;
}
