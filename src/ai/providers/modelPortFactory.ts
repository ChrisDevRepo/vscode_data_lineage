/**
 * The model port for one `ai.models` entry or live VS Code language model: reads the entry list,
 * the selected entry and, for an API entry, its key from SecretStorage, and returns the port the
 * turn runs on. Failures are port errors whose text names the entry id only, never a key, URL or
 * header.
 */
import { z } from 'zod';
import { ModelPortError } from '../model/modelPort';
import { ProviderModelPort, type ProviderChat, type ProviderModelPortOptions } from '../model/providerModelPort';
import { apiKeySecretName, isFoundrySignIn, isNamedEntry, LIVE_MODEL_ID_PREFIX, parseModelEntries, type AiProviderMode, type NamedModelEntry } from './modelEntries';
import { createNamedModelPort, type AnthropicMessages, type AzureCredential, type Credential } from './namedProviders';
import type { BackgroundAccess } from './backgroundSynthesis';
import { createProviderModelPort } from './openAiTransport';
import { NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE } from '../../engine/shared/chatContract';
import type { SecretStore } from '../../ports';

const retryCount = z.int().nonnegative().optional();
const retryPolicy = z.strictObject({
  submissionRetries: retryCount,
  statusReadRetries: retryCount,
}).optional();

/** Where the entry list and the keys live; the VS Code API fits it. */
export interface ModelPortSources {
  /** Retry limits after the initial attempt. Omit a limit to keep its transport default. */
  readonly retryPolicy?: Readonly<z.infer<typeof retryPolicy>>;
  /** Opt in to background synthesis for verified, storage-authorized deployments. */
  readonly asyncSynthesis?: boolean;
  /**
   * Recheck viewer, deployment, turn and storage permissions without prompting.
   * Keep this function stable for the live grant. Replace it on revocation and refresh the chat.
   */
  readonly authorizeSynthesis?: (entry: NamedModelEntry) => ReturnType<BackgroundAccess['authorize']>;
  /** Active transport lane, read once from the `ai.provider` setting. */
  readonly provider: AiProviderMode;
  /** Suppress local setup instructions when the viewer cannot edit the catalog. */
  readonly readOnlyCatalog?: boolean;
  /** The raw `dataLineageViz.ai.models` value. */
  readonly models: unknown;
  /** When set, only the authorized Azure deployment can run. Stored keys are never read. */
  readonly azureCredential?: AzureCredential;
  /** Submit one authorized Messages request through the host without exposing a provider key. */
  readonly anthropicMessages?: AnthropicMessages;
  /** Resolve the Microsoft account binding only for an Azure sign-in entry. */
  readonly foundryCredential?: (entry: NamedModelEntry) => Promise<AzureCredential>;
  readonly secrets?: Pick<SecretStore, 'get'>;
  /**
   * The ChatGPT sign-in token, renewed as the host sees fit; asked for on
   * every request.
   */
  readonly token?: (entry: NamedModelEntry) => Promise<string>;
  /**
   * The thinking level the chat picked for the entry; `undefined` leaves the entry's own `effort`.
   */
  readonly effort?: (entryId: string) => string | undefined;
  /**
   * The `vscode-lm` lane: the chat a live selection id resolves to right now; the host injects it.
   * Absent on a host with no language-model catalog.
   */
  readonly lmChat?: (id: string) => ProviderChat | undefined;
}

/**
 * Builds the port for `entryId`, the model the chat picker selected.
 *
 * An `entryId` with the live-model prefix names a language model VS Code lists, which needs no
 * entry and sends no `modelOptions`.
 *
 * @throws `ModelPortError` `invalid_request` when no valid entry is selected or the picked thinking
 * level is not one it offers, `no_permission` when the entry has no stored key or the host no
 * sign-in, `model_not_found` when no language model matches a live selection.
 */
export async function createConfiguredModelPort(
  sources: ModelPortSources,
  options: ProviderModelPortOptions & { readonly entryId: string },
): Promise<ProviderModelPort> {
  const { provider: mode, azureCredential, asyncSynthesis, authorizeSynthesis } = sources;
  const policy = retryPolicy.safeParse(sources.retryPolicy);
  if (!policy.success) throw new ModelPortError('invalid_request', 'Invalid host retry policy.');
  const submissionRetries = policy.data?.submissionRetries;
  const missingModel = sources.readOnlyCatalog ? NO_AVAILABLE_MODELS : NO_MODEL_MESSAGE;
  const { entryId, ...portOptions } = options;
  if (!azureCredential && entryId.startsWith(LIVE_MODEL_ID_PREFIX)) {
    if (mode === 'api-key') throw new ModelPortError('invalid_request', missingModel);
    const chat = sources.lmChat?.(entryId);
    if (!chat) throw new ModelPortError('model_not_found', `No VS Code language model matches model entry "${entryId}".`);
    return new ProviderModelPort(chat, portOptions);
  }
  const { entries, invalid } = parseModelEntries(sources.models);
  const entry = mode === 'vscode-lm' ? undefined : entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    const named = invalid.find((candidate) => candidate.name === entryId);
    throw new ModelPortError('invalid_request', named
      ? `Model entry "${named.name}" is invalid in ai.models.`
      : missingModel);
  }
  const named = (model: NamedModelEntry, credential: Credential) => {
    const pause = options.pauseSynthesis;
    const background = asyncSynthesis === true && authorizeSynthesis && pause
      ? { authorize: () => authorizeSynthesis(model), pause, statusReadRetries: policy.data?.statusReadRetries ?? 0 }
      : undefined;
    return createNamedModelPort(model, credential, sources.effort?.(model.id), portOptions, {
      submissionRetries, background,
    });
  };
  if (azureCredential || isFoundrySignIn(entry)) {
    if (entry.provider !== 'azure') throw new ModelPortError('no_permission', 'An Azure deployment is required.');
    let binding = azureCredential;
    if (!binding) {
      try {
        binding = await sources.foundryCredential?.(entry);
      } catch {
        throw new ModelPortError('no_permission', 'Azure sign-in was denied.');
      }
    }
    if (!binding) throw new ModelPortError('no_permission', 'Azure sign-in is unavailable.');
    return named(entry, { kind: 'azure-token', binding });
  }
  if (entry.provider === 'anthropic' && sources.anthropicMessages) {
    return named(entry, { kind: 'anthropic-messages', send: sources.anthropicMessages });
  }
  // Browser pages and workers must never request stored API keys or subscription tokens.
  if (typeof self !== 'undefined') {
    throw new ModelPortError('no_permission', 'Browser inference requires a host-authorized transport.');
  }
  if (isNamedEntry(entry) && entry.auth === 'sign-in') {
    const { token } = sources;
    if (!token) throw new ModelPortError('no_permission', `Model entry "${entry.id}" signs in, and this host offers no sign-in.`);
    const credential: Credential = { kind: 'token', getToken: () => token(entry) };
    return named(entry, credential);
  }
  const apiKey = (await sources.secrets?.get(apiKeySecretName(entry.id)))?.trim();
  if (!apiKey) {
    throw new ModelPortError(
      'no_permission',
      sources.readOnlyCatalog
        ? `No API key is stored for model entry "${entry.id}".`
        : `No API key is stored for model entry "${entry.id}"; run Data Lineage: Update AI Model Key.`,
    );
  }
  return isNamedEntry(entry)
    ? named(entry, { kind: 'api-key', apiKey })
    : createProviderModelPort(entry, apiKey, portOptions, submissionRetries);
}
