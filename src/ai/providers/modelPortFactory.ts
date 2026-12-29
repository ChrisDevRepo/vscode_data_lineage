/**
 * Creates the port for a configured model or a live model. For a locally keyed entry, it reads
 * the key from the host's secret store. Port errors identify the entry by id.
 */
import { z } from 'zod';
import { ModelPortError } from '../model/modelPort';
import { ProviderModelPort, type ProviderModelPortOptions } from '../model/providerModelPort';
import { apiKeySecretName, isNamedEntry, LIVE_MODEL_ID_PREFIX, parseModelEntries, type ModelEntry, type NamedModelEntry } from './modelEntries';
import { canHostCompatible, compatiblePath, HOST_ROUTED_ORIGIN, hostOptions } from './hostRoutes';
import { liveLaneOf, type ModelLane } from './modelLanes';
import { NAMED_PROVIDERS, createNamedModelPort, type Credential } from './namedProviders';
import type { BackgroundAccess } from './backgroundSynthesis';
import { createProviderModelPort } from './openAiTransport';
import { NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE } from '../../engine/shared/chatContract';
import type { HostEnvironment, HostFetch, SecretStore } from '../../ports';

/** @public Hosts can reject a transport request with a viewer-safe reason. */
export { ModelPortError };

const retryCount = z.int().nonnegative().optional();
const retryPolicy = z.strictObject({
  submissionRetries: retryCount,
  statusReadRetries: retryCount,
}).optional();

/** What the host supplies to resolve a model selection and its transport. */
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
   * registered lane with live models. Absent: `api-key`.
   */
  readonly provider?: string;
  /** The optional lanes this host registers; none leaves the API-key providers only. */
  readonly lanes?: readonly ModelLane[];
  /** Where the host runs. Only `node` reads a stored key. */
  readonly environment: HostEnvironment;
  /** Set to false when the viewer can add and manage models in chat. */
  readonly readOnlyCatalog?: boolean;
  /**
   * The host's thinking level for a named entry whose `requestBody` states none; absent or
   * `default`: none, so the provider's own default applies. Live-model lanes and generic entries
   * never get this option.
   */
  readonly reasoningEffort?: string;
  /** The raw configured model list, omitted when the host only lists live models. */
  readonly models?: unknown;
  /**
   * The host holds the key and endpoint for named entries and, in a browser, for explicit
   * OpenAI-compatible entries. Capabilities are scoped to this function and entry within
   * the chat session. Only Node can use a stored key. See {@link HostFetch} for errors.
   */
  readonly hostFetch?: HostFetch;
  readonly secrets?: Pick<SecretStore, 'get'>;
  /**
   * Sends the model requests that carry a stored key; absent: the global `fetch`. Node's own gives
   * up on a reply that takes more than 300 s, so a Node host supplies one without that limit.
   */
  readonly keyedFetch?: typeof fetch;
}

/** Whether a configured entry has a supported transport on this host. */
export function canUseModelEntry(entry: ModelEntry, sources: ModelPortSources): boolean {
  return sources.environment === 'node' || (!!sources.hostFetch && (isNamedEntry(entry)
    || (sources.environment === 'browser' && canHostCompatible(entry))));
}

/**
 * What {@link createConfiguredModelPort} takes: the port's options, the selected entry and the
 * pause hook.
 */
export type ConfiguredModelPortOptions = ProviderModelPortOptions & {
  readonly entryId: string;
  /** Stable identity of the authorized session. Omit for a standalone model port. */
  readonly providerSession?: object;
  /** Ends this turn's wait for the model's capabilities; the lookup the session shares goes on. */
  readonly signal?: AbortSignal;
  /** Wait for a user action on the same live turn after a status read fails repeatedly. */
  readonly pauseSynthesis?: (signal?: AbortSignal) => Promise<void>;
};

/**
 * Builds the port for `entryId`, the model the chat picker selected.
 *
 * An `entryId` with the live-model prefix names a model the active live lane lists, which needs no
 * entry and sends no `modelOptions`.
 *
 * @throws `ModelPortError` `invalid_request` when no valid entry is selected, `no_permission` when
 * the entry has no stored key or browser transport, `model_not_found` when no live model matches
 * a live selection.
 */
export async function createConfiguredModelPort(
  sources: ModelPortSources,
  options: ConfiguredModelPortOptions,
): Promise<ProviderModelPort> {
  const { asyncSynthesis, authorizeSynthesis } = sources;
  const lanes = sources.lanes ?? [];
  const live = liveLaneOf(lanes, sources.provider);
  const policy = retryPolicy.safeParse(sources.retryPolicy);
  if (!policy.success) throw new ModelPortError('invalid_request', 'Invalid host retry policy.');
  const submissionRetries = policy.data?.submissionRetries;
  const canEditCatalog = sources.readOnlyCatalog === false;
  const missingModel = canEditCatalog ? live?.emptyNotice ?? NO_MODEL_MESSAGE : NO_AVAILABLE_MODELS;
  const { entryId, providerSession = {}, pauseSynthesis, signal, ...portOptions } = options;
  if (entryId.startsWith(LIVE_MODEL_ID_PREFIX)) {
    if (!live) throw new ModelPortError('invalid_request', missingModel);
    const chat = live.chat(entryId);
    if (!chat) throw new ModelPortError('model_not_found', `No live language model matches model entry "${entryId}".`);
    return new ProviderModelPort(chat, portOptions);
  }
  if (live) throw new ModelPortError('invalid_request', missingModel);
  const { entries, invalid } = parseModelEntries(sources.models, !!sources.hostFetch);
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    const named = invalid.find((candidate) => candidate.name === entryId);
    throw new ModelPortError('invalid_request', named
      ? `Model entry "${named.name}" is invalid.`
      : missingModel);
  }
  // Browser pages and workers must never request stored API keys.
  if (!canUseModelEntry(entry, sources)) {
    throw new ModelPortError('no_permission', 'Browser inference requires a host-authorized transport.');
  }
  const named = async (model: NamedModelEntry, credential: Credential) => {
    const capabilities = await NAMED_PROVIDERS[model.provider].capabilities?.(
      model, credential, providerSession, options.logger, sources.environment, { submissionRetries, signal },
    );
    const background = asyncSynthesis === true && authorizeSynthesis && pauseSynthesis
      ? { authorize: () => authorizeSynthesis(model), pause: pauseSynthesis, statusReadRetries: policy.data?.statusReadRetries ?? 0 }
      : undefined;
    return createNamedModelPort(model, credential, portOptions, {
      submissionRetries, background, environment: sources.environment, defaultEffort: sources.reasoningEffort, capabilities,
    });
  };
  if (isNamedEntry(entry) && sources.hostFetch) {
    return named(entry, { kind: 'host', send: sources.hostFetch });
  }
  if (sources.environment === 'browser' && sources.hostFetch && canHostCompatible(entry)) {
    const connection = hostOptions(entry, sources.hostFetch, HOST_ROUTED_ORIGIN + compatiblePath(entry));
    return createProviderModelPort(entry, connection, portOptions, 0);
  }
  const apiKey = (await sources.secrets?.get(apiKeySecretName(entry)))?.trim();
  if (!apiKey) {
    throw new ModelPortError(
      'no_permission',
      `No API key is stored for model entry "${entry.id}".`
        + (canEditCatalog ? ' Use Manage models in the chat model picker to update the key.' : ''),
    );
  }
  return isNamedEntry(entry)
    ? named(entry, { kind: 'api-key', apiKey, fetch: sources.keyedFetch })
    : createProviderModelPort(entry, apiKey, portOptions, submissionRetries, sources.keyedFetch);
}
