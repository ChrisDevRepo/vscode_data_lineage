/**
 * The model port for one `ai.models` entry or live VS Code language model: reads the entry list, the
 * selected entry and, for an API entry, its key from SecretStorage, and returns the port the turn
 * runs on. Failures are port errors whose text names the entry id only, never a key, URL or header.
 */
import { ModelPortError } from '../model/modelPort';
import { ProviderModelPort, type ProviderModelPortOptions } from '../model/providerModelPort';
import { apiKeySecretName, isNamedEntry, LIVE_MODEL_ID_PREFIX, parseAiProviderMode, parseModelEntries, type AiProviderMode, type NamedModelEntry } from './modelEntries';
import { createNamedModelPort, type Credential } from './namedProviders';
import { createProviderModelPort } from './openAiTransport';
import { createVscodeLmChat, type LmModelInfo } from './vscodeLmTransport';
import { NO_MODEL_MESSAGE } from '../../engine/shared/chatContract';

/** Where the entry list and the keys live; the VS Code API fits it. */
export interface ModelPortSources {
  /** Active transport mode (`vscode-lm` vs `api-key`); `undefined` allows either entry kind. */
  readonly provider?: AiProviderMode;
  /** The raw `dataLineageViz.ai.models` value. */
  readonly models: unknown;
  readonly secrets: { get(key: string): PromiseLike<string | undefined> };
  /**
   * The sign-in token of an entry with `auth: sign-in`, renewed as the host sees fit; asked for on
   * every request.
   */
  readonly token?: (entry: NamedModelEntry) => Promise<string>;
  /**
   * The thinking level the chat picked for the entry; `undefined` leaves the entry's own `effort`.
   */
  readonly effort?: (entryId: string) => string | undefined;
  /** The language model a live selection id resolves to right now. */
  readonly lmModel: (id: string) => LmModelInfo | undefined;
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
  const mode = parseAiProviderMode(sources.provider);
  const { entryId, ...portOptions } = options;
  if (entryId.startsWith(LIVE_MODEL_ID_PREFIX)) {
    if (mode === 'api-key') throw new ModelPortError('invalid_request', NO_MODEL_MESSAGE);
    const info = sources.lmModel(entryId);
    if (!info) throw new ModelPortError('model_not_found', `No VS Code language model matches model entry "${entryId}".`);
    return new ProviderModelPort(createVscodeLmChat(info.model), portOptions);
  }
  const { entries, invalid } = parseModelEntries(sources.models);
  const entry = mode === 'vscode-lm' ? undefined : entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    const named = invalid.find((candidate) => candidate.name === entryId);
    throw new ModelPortError('invalid_request', named
      ? `Model entry "${named.name}" is invalid in ai.models.`
      : NO_MODEL_MESSAGE);
  }
  if (isNamedEntry(entry) && entry.auth === 'sign-in') {
    const { token } = sources;
    if (!token) throw new ModelPortError('no_permission', `Model entry "${entry.id}" signs in, and this host offers no sign-in.`);
    const credential: Credential = { kind: 'token', getToken: () => token(entry) };
    return createNamedModelPort(entry, credential, sources.effort?.(entry.id), portOptions);
  }
  const apiKey = (await sources.secrets.get(apiKeySecretName(entry.id)))?.trim();
  if (!apiKey) {
    throw new ModelPortError(
      'no_permission',
      `No API key is stored for model entry "${entry.id}"; run Data Lineage: Update AI Model Key.`,
    );
  }
  return isNamedEntry(entry)
    ? createNamedModelPort(entry, { kind: 'api-key', apiKey }, sources.effort?.(entry.id), portOptions)
    : createProviderModelPort(entry, apiKey, portOptions);
}
