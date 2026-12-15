/**
 * The model port for one `ai.models` entry or live VS Code language model: reads the entry list,
 * the selected entry and, for an API entry, its key from SecretStorage, and returns the port the
 * turn runs on. Failures are port errors whose text names the entry id only, never a key, URL or
 * header.
 */
import { z } from 'zod';
import { ModelPortError } from '../model/modelPort';
import { ProviderModelPort, type ProviderModelPortOptions } from '../model/providerModelPort';
import { apiKeySecretName, isFoundrySignIn, isNamedEntry, LIVE_MODEL_ID_PREFIX, parseModelEntries, type NamedModelEntry } from './modelEntries';
import { liveLaneOf, signInLaneOf, type ModelLane, type SignInRequest } from './modelLanes';
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models';
import { NAMED_PROVIDERS, createNamedModelPort, type HostFetch, type AzureCredential, type Credential } from './namedProviders';
import type { BackgroundAccess } from './backgroundSynthesis';
import { createProviderModelPort } from './openAiTransport';
import { NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE } from '../../engine/shared/chatContract';
import type { HostEnvironment, SecretStore } from '../../ports';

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
  /**
   * Active transport mode, read once from the host's settings: `api-key`, or the id of a
   * registered lane with live models.
   */
  readonly provider: string;
  /** The optional lanes this host registers; none leaves the API-key providers only. */
  readonly lanes?: readonly ModelLane[];
  /**
   * Where the host runs; required, never inferred. Only `node` reads a stored key or sign-in
   * token; any other value is refused.
   */
  readonly environment: HostEnvironment;
  /** Suppress local setup instructions when the viewer cannot edit the catalog. */
  readonly readOnlyCatalog?: boolean;
  /**
   * The thinking level of a named entry that sets no `effort`, read from the host's
   * `ai.reasoningEffort`; absent: `medium`. A live-model lane and a generic entry never get it.
   */
  readonly reasoningEffort?: string;
  /** The raw `dataLineageViz.ai.models` value. */
  readonly models: unknown;
  /** When set, only the authorized Azure deployment can run. Stored keys are never read. */
  readonly azureCredential?: AzureCredential;
  /**
   * Send every request of a named entry through the host, which holds the provider key and
   * endpoint. Without it the core uses the entry's stored key.
   */
  readonly hostFetch?: HostFetch;
  /** Resolve the Microsoft account binding only for an Azure sign-in entry. */
  readonly foundryCredential?: (entry: NamedModelEntry) => Promise<AzureCredential>;
  readonly secrets?: Pick<SecretStore, 'get'>;
}

/**
 * Builds the port for `entryId`, the model the chat picker selected.
 *
 * An `entryId` with the live-model prefix names a model the active live lane lists, which needs no
 * entry and sends no `modelOptions`.
 *
 * @throws `ModelPortError` `invalid_request` when no valid entry is selected, `no_permission` when
 * the entry has no stored key or the host no sign-in, `model_not_found` when no live model matches
 * a live selection.
 */
export async function createConfiguredModelPort(
  sources: ModelPortSources,
  options: ProviderModelPortOptions & { readonly entryId: string },
): Promise<ProviderModelPort> {
  const { azureCredential, asyncSynthesis, authorizeSynthesis } = sources;
  const lanes = sources.lanes ?? [];
  const live = liveLaneOf(lanes, sources.provider);
  const policy = retryPolicy.safeParse(sources.retryPolicy);
  if (!policy.success) throw new ModelPortError('invalid_request', 'Invalid host retry policy.');
  const submissionRetries = policy.data?.submissionRetries;
  const missingModel = sources.readOnlyCatalog ? NO_AVAILABLE_MODELS : NO_MODEL_MESSAGE;
  const { entryId, ...portOptions } = options;
  if (!azureCredential && entryId.startsWith(LIVE_MODEL_ID_PREFIX)) {
    if (!live) throw new ModelPortError('invalid_request', missingModel);
    const chat = live.chat(entryId);
    if (!chat) throw new ModelPortError('model_not_found', `No live language model matches model entry "${entryId}".`);
    return new ProviderModelPort(chat, portOptions);
  }
  const { entries, invalid } = parseModelEntries(sources.models, lanes, !!sources.hostFetch);
  const entry = live ? undefined : entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    const named = invalid.find((candidate) => candidate.name === entryId);
    throw new ModelPortError('invalid_request', named
      ? `Model entry "${named.name}" is invalid in ai.models.`
      : missingModel);
  }
  const named = (model: NamedModelEntry, credential: Credential, signIn?: SignInRequest, capabilities?: ModelCapabilities | null) => {
    const pause = options.pauseSynthesis;
    const background = asyncSynthesis === true && authorizeSynthesis && pause
      ? { authorize: () => authorizeSynthesis(model), pause, statusReadRetries: policy.data?.statusReadRetries ?? 0 }
      : undefined;
    return createNamedModelPort(model, credential, portOptions, {
      submissionRetries, background, environment: sources.environment, signIn, defaultEffort: sources.reasoningEffort, capabilities,
    });
  };
  const withCapabilities = async (model: NamedModelEntry, credential: Credential) =>
    named(model, credential, undefined, await NAMED_PROVIDERS[model.provider].capabilities?.(model, credential, options.logger));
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
  if (isNamedEntry(entry) && sources.hostFetch) {
    return withCapabilities(entry, { kind: 'host', send: sources.hostFetch });
  }
  // Browser pages and workers must never request stored API keys or subscription tokens.
  if (sources.environment !== 'node') {
    throw new ModelPortError('no_permission', 'Browser inference requires a host-authorized transport.');
  }
  if (isNamedEntry(entry) && entry.auth === 'sign-in') {
    const signIn = signInLaneOf(lanes, entry.provider);
    if (!signIn) throw new ModelPortError('no_permission', `Model entry "${entry.id}" signs in, and this host offers no sign-in.`);
    return named(entry, { kind: 'token', getToken: () => signIn.token(entry) }, signIn.request);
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
    ? withCapabilities(entry, { kind: 'api-key', apiKey })
    : createProviderModelPort(entry, apiKey, portOptions, submissionRetries);
}
