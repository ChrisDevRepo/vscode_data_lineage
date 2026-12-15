/**
 * The `dataLineageViz.ai.models` entry list: one entry per endpoint, either a named provider
 * (`azure`, `openai`, `anthropic`; see `namedProviders.ts`) or, with no `provider` or
 * `openai-compatible`, an OpenAI-compatible endpoint whose settings go to the endpoint as written.
 * A live lane supplies its own catalog. Stored model keys live in the host's secret store under
 * {@link apiKeySecretName}.
 */
import { z } from 'zod';
import { isRecord } from '../../utils/isRecord';

/** Wire formats of one endpoint: the OpenAI Chat Completions and Responses APIs. */
const MODEL_API_TYPES = ['chat-completions', 'responses'] as const;

/**
 * The providers that have their own LangChain chat class; any other endpoint is OpenAI-compatible.
 */
export const NAMED_PROVIDER_IDS = ['azure', 'openai', 'anthropic'] as const;

/** A provider with its own LangChain chat class. */
export type NamedProviderId = (typeof NAMED_PROVIDER_IDS)[number];

const NAMED_PROVIDER_LABELS: Readonly<Record<NamedProviderId, string>> = {
  azure: 'Azure AI Foundry',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
};

/** The provider's name for the user. */
export const providerLabel = (provider: NamedProviderId): string => NAMED_PROVIDER_LABELS[provider];

/**
 * An entry is invalid if its request body names a field that the port uses for the conversation,
 * tool offer, stream shape or output cap. `maxOutputTokens` sets the cap, and `input` is the
 * Responses name of `messages`.
 */
const PORT_OWNED_BODY_KEYS: readonly string[] = [
  'model', 'messages', 'input', 'tools', 'tool_choice', 'stream', 'stream_options',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens',
];

/** Prefix reserved for live models and excluded from configured entry ids. */
export const LIVE_MODEL_ID_PREFIX = 'lm:';

/** Header names that carry a credential; a key never belongs in a settings file. */
const CREDENTIAL_HEADER = /authorization|api[-_]?key|subscription[-_]?key|token|secret|cookie/i;

/** Longest display name of an entry. */
export const MAX_ENTRY_NAME_LENGTH = 256;

const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]'];

/** Why a base URL cannot serve as the OpenAI client's `baseURL`; `undefined` when it can. */
export function baseUrlFault(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute URL';
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname))) {
    return 'must use https (http only on 127.0.0.1, localhost or [::1])';
  }
  if (url.username || url.password) return 'must not carry credentials';
  if (url.search || url.hash) return 'must be a base URL without query or fragment (the client appends the API path)';
  return undefined;
}

const AZURE_ORIGIN_FORMS =
  'https://<resource>.openai.azure.com or https://<resource>.services.ai.azure.com';

/** Azure settings shared by the entry parser and the model picker. */
export const azureEndpoint = {
  prompt: `Origin of the Azure resource: ${AZURE_ORIGIN_FORMS}`,
  fault(value: string): string | undefined {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (url && (url.pathname !== '/' || url.search || url.hash)) {
      return `must be the resource origin, ${AZURE_ORIGIN_FORMS}, without a path, query or fragment`;
    }
    return baseUrlFault(value);
  },
};

/** Stable configured entry id. */
const EntryIdSchema = z.string().min(1).max(128).refine((id) => !id.startsWith(LIVE_MODEL_ID_PREFIX), `id must not start with "${LIVE_MODEL_ID_PREFIX}"`);
const EntryNameSchema = z.string().min(1).max(MAX_ENTRY_NAME_LENGTH);

/**
 * The keys every entry holds, whatever its provider. Strict: an unknown key, `apiKey` above all,
 * is invalid.
 */
const EntryBase = z.strictObject({
  id: EntryIdSchema,
  name: EntryNameSchema,
  model: z.string().min(1),
  maxInputTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
});

/** Adds the issue of a `url` that cannot serve as the client's `baseURL`. */
function checkUrl(url: string | undefined, ctx: z.RefinementCtx, validate = baseUrlFault): void {
  const fault = url === undefined ? undefined : validate(url);
  if (fault) ctx.addIssue({ code: 'custom', path: ['url'], message: `url ${fault}` });
}

/** An OpenAI-compatible endpoint as stored in settings. */
const OpenAiEntrySchema = EntryBase.extend({
  provider: z.literal('openai-compatible').optional(),
  /** Base URL of the OpenAI-compatible API, e.g. `https://host/openai/v1/`. */
  url: z.string().min(1),
  apiType: z.enum(MODEL_API_TYPES),
  /**
   * True sends a forced tool choice on a Chat Completions or Responses endpoint; absent or false
   * sends `auto`.
   */
  forcedToolChoice: z.boolean().optional(),
  /** Extra request parameters, sent unchanged; a null temperature or top_p omits that parameter. */
  requestBody: z.record(z.string().min(1), z.unknown()).optional(),
  /** Extra request headers; never a credential. */
  requestHeaders: z.record(z.string().min(1), z.string()).optional(),
}).superRefine((entry, ctx) => {
  checkUrl(entry.url, ctx);
  for (const key of Object.keys(entry.requestBody ?? {})) {
    if (PORT_OWNED_BODY_KEYS.includes(key)) {
      ctx.addIssue({ code: 'custom', path: ['requestBody', key], message: `requestBody key "${key}" is owned by the port` });
    }
  }
  for (const name of Object.keys(entry.requestHeaders ?? {})) {
    if (CREDENTIAL_HEADER.test(name)) {
      ctx.addIssue({ code: 'custom', path: ['requestHeaders', name], message: `requestHeaders "${name}" looks like a credential; store credentials separately from model settings` });
    }
  }
});

/** A valid OpenAI-compatible entry. */
export type OpenAiModelEntry = z.output<typeof OpenAiEntrySchema>;

/**
 * A named-provider entry: the provider's own LangChain class sends the request, so the entry holds
 * no request body, headers or wire format. `model` is the model name (Azure: the deployment name).
 * `url` is the Azure resource endpoint (required unless the host routes the entry) or an API-key
 * provider endpoint override.
 */
const NamedEntrySchema = EntryBase.extend({
  provider: z.enum(NAMED_PROVIDER_IDS),
  url: z.string().min(1).optional(),
  /** Requested thinking level. Defaults to the host setting or medium. */
  effort: z.string().min(1).optional(),
}).superRefine((entry, ctx) => (
  checkUrl(entry.url, ctx, entry.provider === 'azure' ? azureEndpoint.fault : baseUrlFault)
));

/** A valid named-provider entry. */
export type NamedModelEntry = z.output<typeof NamedEntrySchema>;

/** A valid entry of any provider. */
export type ModelEntry = OpenAiModelEntry | NamedModelEntry;

/** Whether the entry is spoken to through a named provider's LangChain class. */
export function isNamedEntry(entry: ModelEntry): entry is NamedModelEntry {
  return entry.provider !== undefined && entry.provider !== 'openai-compatible';
}

/** An entry that failed validation, named so the user can find it; `issues` never echo a value. */
interface InvalidModelEntry {
  readonly name: string;
  readonly issues: readonly string[];
}

/** Result of reading the list: the entries to offer and the ones named as invalid. */
export interface ModelEntryRead {
  readonly entries: readonly ModelEntry[];
  readonly invalid: readonly InvalidModelEntry[];
}

/**
 * The thinking level an entry's `requestBody` sets, for display beside its name: the value of
 * `reasoning_effort` (Chat Completions), `reasoning.effort` (Responses) or
 * `thinking.budget_tokens` (Anthropic); `undefined` when the body sets none.
 */
export function thinkingLevel(requestBody: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const { reasoning_effort: effort, reasoning, thinking } = requestBody ?? {};
  const level = effort ?? (isRecord(reasoning) ? reasoning.effort : undefined) ?? (isRecord(thinking) ? thinking.budget_tokens : undefined);
  return typeof level === 'string' || typeof level === 'number' ? String(level) : undefined;
}

/** Secret store key for the entry's provider and exact configured endpoint. */
export function apiKeySecretName(entry: ModelEntry): string {
  const endpoint = [entry.id, entry.provider ?? 'openai-compatible', entry.url];
  return `dataLineageViz.ai.endpointKey.${JSON.stringify(endpoint)}`;
}

/**
 * The schema of the entry's provider; an unknown provider reads as a named entry, which names the
 * valid ones.
 */
function entrySchema(item: unknown): typeof OpenAiEntrySchema | typeof NamedEntrySchema {
  const provider = (isRecord(item) ? item.provider : undefined);
  return provider === undefined || provider === 'openai-compatible' ? OpenAiEntrySchema : NamedEntrySchema;
}

/**
 * Reads the raw `ai.models` value: valid entries are offered and each invalid one is named.
 * When the host routes requests and owns their endpoint, an Azure entry may omit its `url`.
 */
export function parseModelEntries(raw: unknown, hostRouted = false): ModelEntryRead {
  if (raw === undefined) return { entries: [], invalid: [] };
  if (!Array.isArray(raw)) return { entries: [], invalid: [{ name: 'ai.models', issues: ['must be a list of entries'] }] };
  const entries: ModelEntry[] = [];
  const invalid: InvalidModelEntry[] = [];
  raw.forEach((item: unknown, index) => {
    const idValue = (isRecord(item) ? item.id : undefined);
    const name = typeof idValue === 'string' && idValue ? idValue : `entry ${index + 1}`;
    const parsed = entrySchema(item).safeParse(item);
    if (!parsed.success) {
      invalid.push({ name, issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'entry'}: ${i.message}`) });
    } else if (entries.some((e) => e.id === parsed.data.id)) {
      invalid.push({ name, issues: ['id: duplicate of an earlier entry'] });
    } else if (parsed.data.provider === 'azure' && !parsed.data.url && !hostRouted) {
      invalid.push({ name, issues: ['url: url is required for azure (the resource endpoint)'] });
    } else {
      entries.push(parsed.data);
    }
  });
  return { entries, invalid };
}
