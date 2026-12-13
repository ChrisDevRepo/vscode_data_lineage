/**
 * The `dataLineageViz.ai.models` entry list: one entry per endpoint, either a named provider
 * (`azure`, `openai`, `anthropic`; see `namedProviders.ts`) or, with no `provider` or
 * `openai-compatible`, an OpenAI-compatible endpoint whose settings go to the endpoint as written.
 * VS Code language models are never entries; they come live from `vscode.lm`. Field names follow
 * VS Code's own custom-endpoint model entry. Keys never live in an entry; they sit in SecretStorage
 * under {@link apiKeySecretName}. No `vscode` import, so tests and the headless lane read entries
 * the way the extension does.
 */
import { z } from 'zod';
import { isRecord } from '../../utils/isRecord';
import { isFoundryEndpoint } from './foundryAuth';

/** Wire formats of one endpoint: the OpenAI Chat Completions and Responses APIs. */
const MODEL_API_TYPES = ['chat-completions', 'responses'] as const;

/**
 * The providers that have their own LangChain chat class; any other endpoint is OpenAI-compatible.
 */
export const NAMED_PROVIDER_IDS = ['azure', 'openai', 'anthropic'] as const;

/** A provider with its own LangChain chat class. */
export type NamedProviderId = (typeof NAMED_PROVIDER_IDS)[number];

/**
 * What the user sees and what signing in means, per named provider; `signIn` is absent where the
 * provider takes a key only. The provider table (`namedProviders.ts`) and the entry schema read it.
 */
const NAMED_PROVIDER_FACTS: Readonly<Record<NamedProviderId, { readonly label: string; readonly signIn?: 'chatgpt' | 'microsoft' }>> = {
  azure: { label: 'Azure AI Foundry', signIn: 'microsoft' },
  openai: { label: 'OpenAI', signIn: 'chatgpt' },
  anthropic: { label: 'Anthropic' },
};

/** The provider's name for the user. */
export const providerLabel = (provider: NamedProviderId): string => NAMED_PROVIDER_FACTS[provider].label;

/**
 * The account the provider's `auth: sign-in` uses; `undefined` where the provider takes a key only.
 */
export const signInAccountOf = (provider: NamedProviderId) => NAMED_PROVIDER_FACTS[provider].signIn;

/**
 * How a named entry signs in: with a key from SecretStorage, or with a token the host obtains
 * for the provider's account.
 */
const ENTRY_AUTHS = ['api-key', 'sign-in'] as const;

/**
 * Active AI transport modes: VS Code language models (`vscode.lm`) vs. direct OpenAI-compatible API
 * keys.
 */
export type AiProviderMode = 'vscode-lm' | 'api-key';

/**
 * Reads a raw `dataLineageViz.ai.provider` value to its lane; `vscode-lm`, the setting's default,
 * when absent or unknown.
 */
export function parseAiProviderMode(raw: unknown): AiProviderMode {
  return raw === 'api-key' ? 'api-key' : 'vscode-lm';
}

/**
 * An entry is invalid if its request body names a field that the port uses for the conversation,
 * tool offer, stream shape or output cap. `maxOutputTokens` sets the cap, and `input` is the
 * Responses name of `messages`.
 */
const PORT_OWNED_BODY_KEYS: readonly string[] = [
  'model', 'messages', 'input', 'tools', 'tool_choice', 'stream', 'stream_options',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens',
];

/** Prefix of the id a live VS Code language model is offered under; no id may start with it. */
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

/** Stable identifier, also naming the SecretStorage entry of a key; never the live-model prefix. */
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
function checkUrl(url: string | undefined, ctx: z.RefinementCtx): void {
  const fault = url === undefined ? undefined : baseUrlFault(url);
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
      ctx.addIssue({ code: 'custom', path: ['requestHeaders', name], message: `requestHeaders "${name}" looks like a credential; keys go through Update AI Model Key` });
    }
  }
});

/** A valid OpenAI-compatible entry. */
export type OpenAiModelEntry = z.output<typeof OpenAiEntrySchema>;

/**
 * A named-provider entry: the provider's own LangChain class sends the request, so the entry holds
 * no request body, headers or wire format. `model` is the model name (Azure: the deployment name).
 * `url` is the required Azure resource endpoint or an API-key provider endpoint override.
 */
const NamedEntrySchema = EntryBase.extend({
  provider: z.enum(NAMED_PROVIDER_IDS),
  url: z.string().min(1).optional(),
  auth: z.enum(ENTRY_AUTHS).optional(),
  /**
   * The thinking levels the picker offers, as the provider's model listing reported them; absent:
   * the provider's documented list, empty: none.
   */
  efforts: z.array(z.string().min(1)).optional(),
  /** The thinking level used until the picker chooses one; absent: the provider's own default. */
  effort: z.string().min(1).optional(),
}).superRefine((entry, ctx) => {
  if (entry.provider === 'azure' && !entry.url) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: 'url is required for azure (the resource endpoint)' });
  }
  checkUrl(entry.url, ctx);
  if (entry.auth === 'sign-in') {
    if (!signInAccountOf(entry.provider)) {
      ctx.addIssue({ code: 'custom', path: ['auth'], message: `${providerLabel(entry.provider)} requires an API key. Set auth to api-key and run Data Lineage: Update AI Model Key.` });
    } else if (entry.provider === 'azure') {
      if (entry.url && !isFoundryEndpoint(entry.url)) {
        ctx.addIssue({ code: 'custom', path: ['url'], message: 'Microsoft sign-in requires a public Azure OpenAI or Foundry resource endpoint.' });
      }
    } else if (entry.url !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: 'Sign in requires the provider endpoint. Remove url.' });
    }
  }
  if (entry.effort !== undefined && entry.efforts && !entry.efforts.includes(entry.effort)) {
    ctx.addIssue({ code: 'custom', path: ['effort'], message: 'effort must be one of efforts' });
  }
});

/** A valid named-provider entry. */
export type NamedModelEntry = z.output<typeof NamedEntrySchema>;

/** A valid entry of any provider. */
export type ModelEntry = OpenAiModelEntry | NamedModelEntry;

/** Whether the entry is spoken to through a named provider's LangChain class. */
export function isNamedEntry(entry: ModelEntry): entry is NamedModelEntry {
  return entry.provider !== undefined && entry.provider !== 'openai-compatible';
}

/** Whether the host must authorize the configured Azure resource and deployment. */
export function isFoundrySignIn(entry: ModelEntry): entry is NamedModelEntry & { provider: 'azure'; auth: 'sign-in' } {
  return entry.provider === 'azure' && entry.auth === 'sign-in';
}

/** Whether the entry signs in under a ChatGPT plan, whose requests follow the plan-usage rules. */
export function isChatGptSignIn(entry: ModelEntry): boolean {
  return isNamedEntry(entry) && entry.auth === 'sign-in' && signInAccountOf(entry.provider) === 'chatgpt';
}

/**
 * The thinking levels every model that takes the option accepts; a model listing or the entry's
 * `efforts` narrows or widens them.
 */
const COMMON_EFFORTS: readonly string[] = ['low', 'medium', 'high'];

/**
 * The thinking levels the chat picker offers for an entry: its `efforts`, else the provider's
 * documented levels. Empty for a generic entry, whose level is its own `requestBody`.
 */
export function effortLevels(entry: ModelEntry): readonly string[] {
  return isNamedEntry(entry) ? entry.efforts ?? COMMON_EFFORTS : [];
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

/** SecretStorage key of an entry's API key. */
export function apiKeySecretName(entryId: string): string {
  return `dataLineageViz.ai.apiKey.${entryId}`;
}

/**
 * The schema of the entry's provider; an unknown provider reads as a named entry, which names the
 * valid ones.
 */
function entrySchema(item: unknown): typeof OpenAiEntrySchema | typeof NamedEntrySchema {
  const provider = (isRecord(item) ? item.provider : undefined);
  return provider === undefined || provider === 'openai-compatible' ? OpenAiEntrySchema : NamedEntrySchema;
}

/** Reads the raw `ai.models` value: valid entries are offered, each invalid one is named. */
export function parseModelEntries(raw: unknown): ModelEntryRead {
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
    } else {
      entries.push(parsed.data);
    }
  });
  return { entries, invalid };
}
