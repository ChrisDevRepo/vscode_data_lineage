/**
 * The `dataLineageViz.ai.models` entry list: one entry per OpenAI-compatible endpoint. VS Code
 * language models are never entries; they come live from `vscode.lm`. Field names follow VS Code's
 * own custom-endpoint model entry. Keys never live in an entry; they sit in SecretStorage under
 * {@link apiKeySecretName}. No `vscode` import, so tests and the headless lane read entries the way
 * the extension does.
 */
import * as yaml from 'js-yaml';
import { z } from 'zod';
import { isRecord } from '../../utils/isRecord';

/** Wire formats of one endpoint: the OpenAI Chat Completions and Responses APIs. */
const MODEL_API_TYPES = ['chat-completions', 'responses'] as const;

/** Active AI transport modes: VS Code language models (`vscode.lm`) vs. direct OpenAI-compatible API keys. */
export type AiProviderMode = 'vscode-lm' | 'api-key';

/** Normalizes a raw `dataLineageViz.ai.provider` value to a known mode (`undefined` when unset or invalid). */
export function parseAiProviderMode(raw: unknown): AiProviderMode | undefined {
  return raw === 'vscode-lm' || raw === 'api-key' ? raw : undefined;
}

/**
 * Request fields the port owns. `requestBody` carries everything else unchanged; a key of this
 * list would replace the conversation, tool offer, stream shape or output cap (`maxOutputTokens`
 * alone sets the cap), so an entry naming one is invalid. `input` is the Responses name of
 * `messages`.
 */
const PORT_OWNED_BODY_KEYS: readonly string[] = [
  'model', 'messages', 'input', 'tools', 'tool_choice', 'stream', 'stream_options',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens',
];

/** Prefix of the id a live VS Code language model is offered under; no entry id may start with it. */
export const LIVE_MODEL_ID_PREFIX = 'lm:';

/** Header names that carry a credential; a key never belongs in a settings file. */
const CREDENTIAL_HEADER = /authorization|api[-_]?key|token|secret|cookie/i;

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
 * An OpenAI-compatible endpoint as stored in settings. Strict: an unknown key, `apiKey` above all,
 * is invalid.
 */
const ModelEntryFields = z.strictObject({
  id: EntryIdSchema,
  name: EntryNameSchema,
  /** Base URL of the OpenAI-compatible API, e.g. `https://host/openai/v1/`. */
  url: z.string().min(1),
  model: z.string().min(1),
  apiType: z.enum(MODEL_API_TYPES),
  maxInputTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  /**
   * False for a Responses endpoint that rejects a forced tool choice (sends `auto`);
   * Chat Completions always sends `auto`.
   */
  forcedToolChoice: z.boolean().default(true),
  /** Extra request parameters, sent unchanged. */
  requestBody: z.record(z.string().min(1), z.unknown()).optional(),
  /** Seconds one request may take before the client gives up and retries; absent: the transport's default. */
  requestTimeoutSeconds: z.number().int().positive().optional(),
  /** Extra request headers; never a credential. */
  requestHeaders: z.record(z.string().min(1), z.string()).optional(),
});

const ModelEntrySchema = ModelEntryFields.superRefine((entry, ctx) => {
  const fault = baseUrlFault(entry.url);
  if (fault) ctx.addIssue({ code: 'custom', path: ['url'], message: `url ${fault}` });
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

/** A valid OpenAI-compatible entry with its defaults applied. */
export type OpenAiModelEntry = z.output<typeof ModelEntrySchema>;

/** An entry that failed validation, named so the user can find it; `issues` never echo a value. */
interface InvalidModelEntry {
  readonly name: string;
  readonly issues: readonly string[];
}

/** Result of reading the list: the entries to offer and the ones named as invalid. */
export interface ModelEntryRead {
  readonly entries: readonly OpenAiModelEntry[];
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

/**
 * One preset of the presets YAML: entry fields for a new entry whose base URL host is in `hosts`
 * (a subdomain matches too) and whose model is in `models`; an absent list admits any.
 */
const ModelPresetSchema = z.strictObject({
  id: z.string().min(1),
  hosts: z.array(z.string().min(1)).optional(),
  models: z.array(z.string().min(1)).optional(),
  entry: ModelEntryFields.pick({ apiType: true, maxInputTokens: true, maxOutputTokens: true, requestBody: true, requestTimeoutSeconds: true })
    .partial().extend({ forcedToolChoice: z.boolean().optional() }),
});

/** A valid preset of the presets YAML. */
export type ModelPreset = z.output<typeof ModelPresetSchema>;

/**
 * Parses the presets YAML text read from `path`.
 * @throws Error naming `path` and each invalid field.
 */
export function parseModelPresets(text: string, path: string): readonly ModelPreset[] {
  const parsed = z.strictObject({ presets: z.array(ModelPresetSchema) }).safeParse(yaml.load(text));
  if (!parsed.success) throw new Error(`Invalid AI model presets in ${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data.presets;
}

/**
 * The fields of every preset that admits the base URL and model, merged so that a preset higher
 * in the file wins a field.
 */
export function presetEntry(presets: readonly ModelPreset[], url: string, model: string): ModelPreset['entry'] {
  const host = new URL(url).hostname;
  const admits = ({ hosts, models }: ModelPreset) => (!hosts || hosts.some((name) => host === name || host.endsWith(`.${name}`)))
    && (!models || models.includes(model));
  return Object.assign({}, ...presets.filter(admits).reverse().map((preset) => preset.entry));
}

/** SecretStorage key of an entry's API key. */
export function apiKeySecretName(entryId: string): string {
  return `dataLineageViz.ai.apiKey.${entryId}`;
}

/** Reads the raw `ai.models` value: valid entries are offered, each invalid one is named. */
export function parseModelEntries(raw: unknown): ModelEntryRead {
  if (raw === undefined) return { entries: [], invalid: [] };
  if (!Array.isArray(raw)) return { entries: [], invalid: [{ name: 'ai.models', issues: ['must be a list of entries'] }] };
  const entries: OpenAiModelEntry[] = [];
  const invalid: InvalidModelEntry[] = [];
  raw.forEach((item: unknown, index) => {
    const idValue = (item as { id?: unknown } | null)?.id;
    const name = typeof idValue === 'string' && idValue ? idValue : `entry ${index + 1}`;
    const parsed = ModelEntrySchema.safeParse(item);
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
