/**
 * The model port for one `ai.models` entry or live VS Code language model: reads the entry list, the
 * selected entry and, for an API entry, its key from SecretStorage, and returns the port the turn
 * runs on. Failures are port errors whose text names the entry id only, never a key, URL or header.
 */
import { ModelPortError } from '../model/modelPort';
import { ProviderModelPort, type ProviderModelPortOptions } from '../model/providerModelPort';
import { apiKeySecretName, LIVE_MODEL_ID_PREFIX, parseAiProviderMode, parseModelEntries, type AiProviderMode, type VscodeLmModelEntry } from './modelEntries';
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
  /** The language model a `vscode-lm` entry id or a live selection id resolves to right now. */
  readonly lmModel: (id: string) => LmModelInfo | undefined;
}

/**
 * Builds the port for `entryId`, the model the chat picker selected. `effort` replaces the
 * entry's own `reasoningEffort` for this port's requests.
 *
 * An `entryId` with the live-model prefix names a language model VS Code lists, which needs no
 * entry and sends no `modelOptions`.
 *
 * @throws `ModelPortError` `invalid_request` when no valid entry is selected, `no_permission` when
 * the entry has no stored key, `model_not_found` when no language model matches a `vscode-lm` entry
 * or live selection.
 */
export async function createConfiguredModelPort(
  sources: ModelPortSources,
  options: ProviderModelPortOptions & { readonly entryId: string; readonly effort?: string },
): Promise<ProviderModelPort> {
  const mode = parseAiProviderMode(sources.provider);
  const { entryId, ...portOptions } = options;
  if (entryId.startsWith(LIVE_MODEL_ID_PREFIX)) {
    if (mode === 'api-key') throw new ModelPortError('invalid_request', NO_MODEL_MESSAGE);
    const info = sources.lmModel(entryId);
    return lmPort(info, { id: entryId, name: info?.name ?? entryId, apiType: 'vscode-lm', selector: {}, forcedToolChoice: true }, portOptions);
  }
  const { entries, invalid } = parseModelEntries(sources.models);
  const entry = entries.find((candidate) => candidate.id === entryId && (
    mode === undefined || (mode === 'vscode-lm' ? candidate.apiType === 'vscode-lm' : candidate.apiType !== 'vscode-lm')
  ));
  if (!entry) {
    const named = invalid.find((candidate) => candidate.name === entryId);
    throw new ModelPortError('invalid_request', named
      ? `Model entry "${named.name}" is invalid in ai.models.`
      : NO_MODEL_MESSAGE);
  }
  if (entry.apiType === 'vscode-lm') return lmPort(sources.lmModel(entry.id), entry, portOptions);
  const apiKey = (await sources.secrets.get(apiKeySecretName(entry.id)))?.trim();
  if (!apiKey) {
    throw new ModelPortError(
      'no_permission',
      `No API key is stored for model entry "${entry.id}"; run Data Lineage: Update AI Model Key.`,
    );
  }
  return createProviderModelPort(entry, apiKey, portOptions);
}

function lmPort(info: LmModelInfo | undefined, entry: VscodeLmModelEntry, options: ProviderModelPortOptions): ProviderModelPort {
  if (!info) throw new ModelPortError('model_not_found', `No VS Code language model matches model entry "${entry.id}".`);
  return new ProviderModelPort(createVscodeLmChat(entry, info.model), options);
}
