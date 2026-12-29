/**
 * AI model commands (Add, Edit, Remove, Update Key, Manage) and the add/edit wizard. An entry is a
 * `dataLineageViz.ai.models` item in user settings; its API key lives in SecretStorage, keyed by
 * entry id, provider and endpoint.
 */

import * as vscode from 'vscode';
import { modelUserMessage } from '../ai/model/modelPort';
import { providerErrorLine, toPortError } from '../ai/model/providerModelPort';
import {
  apiKeySecretName, baseUrlFault, DEFAULT_EFFORT, isNamedEntry, levelHolder, levelOf, MAX_ENTRY_NAME_LENGTH, NAMED_PROVIDER_IDS, parseModelEntries,
  providerLabel, type ModelEntry, type NamedProviderId,
} from '../ai/providers/modelEntries';
import { createConfiguredModelPort } from '../ai/providers/modelPortFactory';
import { NAMED_PROVIDERS, type ListedModel } from '../ai/providers/namedProviders';
import { readTurnSettings } from '../configCore';
import { calibrateTurnBudget } from '../ai/support/tokenBudget';
import { sanitizeProviderError } from '../ai/support/text';
import { errorMessage } from '../utils/errorMessage';
import { isRecord } from '../utils/isRecord';
import type { Logger } from '../utils/log';
import { withCancellableProgress } from './bridgeHost';
import { modelFetch } from './modelFetch';
import { notifyWarning } from './notices';
import { rawId, readRawList, withRawListWrite } from './rawSettingList';
import { parseAiProviderMode, type AiProviderMode } from './vscodeLmLane';
import { outcome, runSteps, wizardPrompts, type WizardStep } from './wizardSteps';

export const ADD_AI_MODEL_COMMAND = 'dataLineageViz.ai.addModel';
export const MANAGE_AI_MODELS_COMMAND = 'dataLineageViz.ai.manageModels';
const EDIT_AI_MODEL_COMMAND = 'dataLineageViz.ai.editModel';
const REMOVE_AI_MODEL_COMMAND = 'dataLineageViz.ai.removeModel';
const UPDATE_AI_MODEL_KEY_COMMAND = 'dataLineageViz.ai.updateModelKey';

const OPEN_SETTINGS_JSON = 'workbench.action.openSettingsJson';
const OPEN_SETTINGS = 'Open settings.json';
const SAVE_AND_OPEN = 'Save and open settings.json';

const WIZARD_TITLE = 'Add AI Model';
const { askInput, askPick } = wizardPrompts(WIZARD_TITLE);

/** Any reply proves the URL, key and model are accepted. */
const TEST_PROMPT = 'Reply with the single word OK.';

/** The provider a new entry is for; `openai-compatible` is the generic lane. */
type Lane = NamedProviderId | 'openai-compatible';

/** The provider choices of the add wizard. */
const LANE_ITEMS: readonly (vscode.QuickPickItem & { lane: Lane })[] = [
  ...NAMED_PROVIDER_IDS.map((lane) => ({ lane, label: providerLabel(lane), description: 'API key' })),
  { lane: 'openai-compatible', label: 'Other OpenAI-compatible', description: 'Any endpoint you give a base URL, such as a local server' },
];

const API_TYPES: readonly (vscode.QuickPickItem & { apiType: 'chat-completions' | 'responses' })[] = [
  { apiType: 'chat-completions', label: 'Chat Completions' },
  { apiType: 'responses', label: 'Responses' },
];

/** The levels the wizard offers a named provider; `Default` writes no parameter. */
const LEVEL_ITEMS: readonly (vscode.QuickPickItem & { level: string })[] = [
  { level: DEFAULT_EFFORT, label: 'Default', description: 'The provider\'s own default' },
  { level: 'low', label: 'Low' },
  { level: 'medium', label: 'Medium' },
  { level: 'high', label: 'High' },
];

/**
 * `requestBody` with `level` in the provider's {@link levelHolder}; `Default` removes it, and an
 * object it leaves empty.
 */
function withLevel(body: Record<string, unknown>, lane: NamedProviderId, level: string): Record<string, unknown> {
  const holder = levelHolder(lane);
  const { [holder]: held, ...rest } = body;
  const { effort: _effort, ...others } = isRecord(held) ? held : {};
  if (level !== DEFAULT_EFFORT) return { ...body, [holder]: { ...(isRecord(held) ? held : {}), effort: level } };
  return Object.keys(others).length > 0 ? { ...body, [holder]: others } : rest;
}

interface WizardState {
  lane: Lane;
  /** Base URL (generic), resource endpoint (Azure) or optional override; empty when unset. */
  url: string;
  model: string;
  key?: string;
  name: string;
  apiType?: 'chat-completions' | 'responses';
  /** The chosen thinking level of a named provider. */
  level: string;
  /** The listed model's output maximum: `max_tokens`, which Anthropic's API requires. */
  maxTokens?: number;
  /** The provider's model list, loaded once the credential is known. */
  listing?: readonly ListedModel[];
}

const AI_CONFIG_SECTION = 'dataLineageViz.ai';
const MODELS_SETTING = 'models';

/** Save a tested addition, as `written`, with an id allocated from the latest settings. */
function addModel(entry: ModelEntry, written: object, key: string, secrets: vscode.SecretStorage): Promise<string> {
  return withRawListWrite(AI_CONFIG_SECTION, MODELS_SETTING, async (entries, write) => {
    const id = newEntryId(entry.name, entries);
    const grant = apiKeySecretName({ ...entry, id });
    const previousKey = await secrets.get(grant);
    await secrets.store(grant, key);
    try {
      await write([...entries, { ...written, id }]);
    } catch (error) {
      if (previousKey === undefined) await secrets.delete(grant);
      else await secrets.store(grant, previousKey);
      throw error;
    }
    return id;
  });
}

/** The configured `dataLineageViz.ai.provider` lane. */
export function readAiProviderMode(): AiProviderMode {
  return parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
}

/** A readable entry id from the display name, made unique among the ids already in the list. */
function newEntryId(name: string, taken: readonly unknown[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
  const used = new Set(taken.map(rawId));
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

const required = (what: string) => (value: string): string | undefined => (value.trim() ? undefined : `${what} is required.`);

/** The lane an existing entry belongs to. */
const laneOf = (entry: ModelEntry): Lane => entry.provider ?? 'openai-compatible';

/** Test the endpoint and API key through the chat port, on the entry as it is written. */
function testConnection(entry: ModelEntry, written: object, apiKey: string, logger: Logger): Thenable<string | undefined> {
  return withCancellableProgress(`Testing ${entry.name}…`, async (signal) => {
    try {
      const port = await createConfiguredModelPort(
        {
          provider: 'api-key', environment: 'node', models: [written],
          secrets: { get: async (name) => name === apiKeySecretName(entry) ? apiKey : undefined },
          keyedFetch: modelFetch,
        },
        { entryId: entry.id, signal, budget: calibrateTurnBudget(0, readTurnSettings(vscode.workspace.getConfiguration('dataLineageViz'))) },
      );
      signal.throwIfAborted();
      await port.completeText({ messages: [modelUserMessage(TEST_PROMPT)], phase: 'connection-test', signal });
      signal.throwIfAborted();
      return undefined;
    } catch (err) {
      if (signal.aborted) return 'cancelled';
      const failure = toPortError(err, signal, undefined, undefined, apiKey);
      logger.error(`Test AI model connection — ${providerErrorLine(laneOf(entry), failure, undefined, apiKey)}`, undefined);
      return sanitizeProviderError(failure.message, apiKey);
    }
  });
}

/**
 * Lists a named provider's models with the wizard's key. Azure has none, and a failure is shown
 * and the user types the model name instead.
 */
async function loadListing(state: WizardState, logger: Logger): Promise<readonly ListedModel[] | undefined> {
  const { lane } = state;
  const listModels = lane === 'openai-compatible' ? undefined : NAMED_PROVIDERS[lane].listModels;
  if (!listModels) return undefined;
  try {
    const listed = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Loading models…' }, async () => (
      listModels(
        { kind: 'api-key', apiKey: state.key!, fetch: modelFetch }, state.url || undefined, { logger },
      )
    ));
    if (listed) logger.info(`Listed ${lane} models: ${listed.length}`);
    return listed;
  } catch (err) {
    // The listing logged its own failure at error level.
    void vscode.window.showWarningMessage(`The model list could not be loaded (${sanitizeProviderError(errorMessage(err), state.key)}). Type the model name instead.`);
    return undefined;
  }
}

/**
 * Runs the add (or, with `existing`, edit) wizard and saves the result. Add asks the lane first,
 * then the endpoint, key, model, a named provider's thinking level and the display name. A chosen
 * level is written into `requestBody`; Edit shows the one that stands there. Beside it, the wizard
 * fills `max_tokens` only for a model the Anthropic list offers, with the maximum listed there, and
 * never asks for it. The entry is test-connected before it is written, so a wrong URL, key or model
 * name is reported. Every other request parameter is the user's, in the settings JSON.
 *
 * @param existing - Edit keeps the id and fields the wizard does not ask for. A changed base
 *   URL clears the saved key.
 * @returns The saved entry id, or `undefined` when the user cancelled.
 */
async function runModelWizard(secrets: vscode.SecretStorage, logger: Logger, existing?: ModelEntry): Promise<string | undefined> {
  const providerMode = readAiProviderMode();
  if (existing === undefined && providerMode === 'vscode-lm') {
    void vscode.window.showInformationMessage('Model entries are only used when dataLineageViz.ai.provider is set to "api-key". In "vscode-lm" mode VS Code provides the models.');
    return undefined;
  }
  // The level that stands in the entry's JSON; Edit offers it even outside the four.
  const standing = (existing && isNamedEntry(existing) ? levelOf(existing) : undefined) ?? DEFAULT_EFFORT;
  const levels = LEVEL_ITEMS.some((item) => item.level === standing)
    ? LEVEL_ITEMS : [...LEVEL_ITEMS, { level: standing, label: standing }];
  const state: WizardState = existing
    ? { lane: laneOf(existing), url: existing.url ?? '', model: existing.model, name: existing.name, level: standing }
    : { lane: 'openai-compatible', url: '', model: '', name: '', level: standing };
  const adding = existing === undefined;
  const generic = () => state.lane === 'openai-compatible';
  const provider = () => state.lane === 'openai-compatible' ? undefined : NAMED_PROVIDERS[state.lane];

  /** The key prompt: a named lane asks it before the model (the list needs it), generic after. */
  const keyStep = (applies: () => boolean): WizardStep => ({
    applies: () => adding && applies(),
    run: async (step, totalSteps) => {
      const answer = await askInput({
        step, totalSteps, canGoBack: true, password: true,
        prompt: 'API key — stored in the VS Code secret store',
        validate: required('An API key'),
      });
      if (typeof answer === 'string') {
        if (answer.trim() !== state.key) state.listing = undefined;
        state.key = answer.trim();
      }
      return outcome(answer);
    },
  });

  // Asked first: the lane decides which of the steps below apply.
  if (adding) {
    const picked = await askPick({ canGoBack: false, placeholder: 'Which provider is the model from?', items: [...LANE_ITEMS] });
    if (typeof picked !== 'object') return undefined;
    state.lane = picked.lane;
  }

  const steps: WizardStep[] = [
    {
      applies: () => provider()?.endpoint !== undefined || generic(),
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: step > 1, value: state.url,
          prompt: provider()?.endpoint?.prompt ?? 'Base URL of the OpenAI-compatible API, e.g. https://host/v1/',
          validate: (v) => {
            const fault = v.trim() ? (provider()?.endpoint?.fault ?? baseUrlFault)(v.trim()) : 'is required';
            return fault ? `The ${generic() ? 'base URL' : 'endpoint'} ${fault}.` : undefined;
          },
        });
        if (typeof answer === 'string') state.url = answer.trim();
        return outcome(answer);
      },
    },
    keyStep(() => !generic()),
    {
      applies: () => true,
      run: async (step, totalSteps) => {
        if (adding && !generic() && state.listing === undefined) state.listing = await loadListing(state, logger);
        const listing = adding ? state.listing : undefined;
        const answer = listing && listing.length > 0
          ? await askPick({
            step, totalSteps, canGoBack: true, placeholder: 'Pick the model',
            items: listing.map((listed) => ({ label: listed.name, description: listed.id, listed })),
          })
          : await askInput({
            step, totalSteps, canGoBack: step > 1, value: state.model,
            prompt: provider()?.modelPrompt ?? 'Model name the endpoint expects, e.g. gpt-5',
            validate: required('A model name'),
          });
        if (typeof answer === 'symbol' || answer === undefined) return outcome(answer);
        const listed = typeof answer === 'object' ? answer.listed : undefined;
        state.model = (listed?.id ?? answer as string).trim();
        if (listed) state.name = listed.name;
        state.maxTokens = listed?.maxOutputTokens;
        return 'next';
      },
    },
    {
      applies: () => !generic(),
      run: async (step, totalSteps) => {
        const answer = await askPick({ step, totalSteps, canGoBack: true, placeholder: 'Thinking level', items: [...levels], active: levels.find((item) => item.level === state.level) });
        if (typeof answer === 'object') state.level = answer.level;
        return outcome(answer);
      },
    },
    keyStep(generic),
    {
      applies: () => true,
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: true, prompt: 'Display name', value: state.name || state.model,
          validate: (v) => (v.trim().length > MAX_ENTRY_NAME_LENGTH ? `A display name has at most ${MAX_ENTRY_NAME_LENGTH} characters.` : required('A display name')(v)),
        });
        if (typeof answer === 'string') state.name = answer.trim();
        return outcome(answer);
      },
    },
    {
      applies: () => adding && generic(),
      run: async (step, totalSteps) => {
        const answer = await askPick({ step, totalSteps, canGoBack: true, placeholder: 'Wire format of the endpoint', items: [...API_TYPES], active: API_TYPES.find((item) => item.apiType === state.apiType) });
        if (typeof answer === 'object') state.apiType = answer.apiType;
        return outcome(answer);
      },
    },
  ];

  if (!await runSteps(steps)) return undefined;
  let openSettings = false;
  while (true) {
    const id = existing?.id ?? newEntryId(state.name, []);
    const stored = existing && readRawList(AI_CONFIG_SECTION, MODELS_SETTING)
      .find((item) => rawId(item) === existing.id) as Record<string, unknown> | undefined;
    const written = {
      ...(isRecord(stored?.requestBody) ? stored.requestBody : {}), model: state.model,
      ...(state.maxTokens === undefined ? {} : { max_tokens: state.maxTokens }),
    };
    // An unchanged choice leaves the JSON as the user wrote it.
    const requestBody = state.lane === 'openai-compatible' || state.level === standing
      ? written : withLevel(written, state.lane, state.level);
    const fields = existing
      ? { ...(provider()?.endpoint !== undefined || generic() ? { url: state.url } : {}), requestBody }
      : generic()
        ? { url: state.url, apiType: state.apiType, requestBody }
        : { provider: state.lane, ...(state.url ? { url: state.url } : {}), requestBody };
    const candidate = { ...stored, id, name: state.name, ...fields };
    const { entries: [entry], invalid } = parseModelEntries([candidate]);
    if (!entry) throw new Error(`Invalid AI model: ${invalid.flatMap((item) => item.issues).join('; ')}`);
    const secretName = apiKeySecretName(entry);
    const previousSecretName = existing ? apiKeySecretName(existing) : undefined;
    const endpointChanged = previousSecretName !== undefined && previousSecretName !== secretName;
    const key = state.key ?? (existing && !endpointChanged ? await secrets.get(secretName) : undefined);
    const failure = key === undefined ? undefined : await testConnection(entry, candidate, key, logger);
    if (failure === 'cancelled') return undefined;
    if (failure) {
      const choice = await vscode.window.showErrorMessage(failure, 'Edit', SAVE_AND_OPEN, 'Cancel');
      if (choice === 'Edit') {
        if (!await runSteps(steps)) return undefined;
        continue;
      }
      if (choice !== SAVE_AND_OPEN) return undefined;
      openSettings = true;
    }
    let savedId = id;
    if (existing) {
      await withRawListWrite(AI_CONFIG_SECTION, MODELS_SETTING, async (entries, write) => {
        const at = entries.findIndex((item) => rawId(item) === id);
        if (at < 0) throw new Error('The model was removed during editing.');
        entries[at] = candidate;
        await write(entries);
        if (endpointChanged) await secrets.delete(previousSecretName);
      });
    } else {
      if (state.key === undefined) throw new Error('An API key is required.');
      savedId = await addModel(entry, candidate, state.key, secrets);
    }
    logger.info(`Saved AI model provider=${laneOf(entry)}${failure ? ' (connection test failed)' : ''}`);
    if (openSettings) void vscode.commands.executeCommand(OPEN_SETTINGS_JSON);
    else void offerModelAction(endpointChanged ? savedId : undefined);
    return savedId;
  }
}

/** Offers one next action after saving a model. */
async function offerModelAction(changedEndpointId?: string): Promise<void> {
  const updateKey = 'Update API Key';
  const choice = changedEndpointId
    ? await vscode.window.showInformationMessage('AI model saved with a new endpoint. Set its API key to use it.', updateKey)
    : await vscode.window.showInformationMessage('AI model saved. Its request parameters are in dataLineageViz.ai.models.', OPEN_SETTINGS);
  if (choice === OPEN_SETTINGS) await vscode.commands.executeCommand(OPEN_SETTINGS_JSON);
  if (choice === updateKey && changedEndpointId) await vscode.commands.executeCommand(UPDATE_AI_MODEL_KEY_COMMAND, changedEndpointId);
}

/** The entry an argument names by id, or the picked one. Invalid entries are warned about, not
* offered. */
async function entryFromArg(arg: unknown, placeholder: string, logger: Logger): Promise<ModelEntry | undefined> {
  const { entries, invalid } = parseModelEntries(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get(MODELS_SETTING));
  if (invalid.length > 0) {
    notifyWarning(
      logger,
      'Select AI model',
      `Data Lineage: Not offered, invalid in ai.models: ${invalid.map((entry) => entry.name).join(', ')}.`,
      { issues: invalid.flatMap((entry) => entry.issues) },
    );
  }
  const id = typeof arg === 'string' ? arg : (arg as { id?: unknown } | undefined)?.id;
  if (typeof id === 'string') return entries.find((entry) => entry.id === id);
  if (entries.length === 0) {
    void vscode.window.showInformationMessage(`No AI models are configured. Use "Data Lineage: Add AI Model" first.`);
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    entries.map((entry) => ({ label: entry.name, description: entry.id, detail: entry.model, entry })),
    { placeHolder: placeholder, ignoreFocusOut: true, matchOnDescription: true },
  );
  return picked?.entry;
}

/**
 * Registers the AI model commands. Add and Edit return the saved entry id. Edit, Remove and Update
 * Key take an optional entry id or show a picker. Update Key returns whether the new key was saved.
 */
export function registerAiModelCommands(context: vscode.ExtensionContext, logger: Logger): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(ADD_AI_MODEL_COMMAND, (): Promise<string | undefined> => runModelWizard(context.secrets, logger)),

    vscode.commands.registerCommand(EDIT_AI_MODEL_COMMAND, async (arg?: unknown): Promise<string | undefined> => {
      const existing = await entryFromArg(arg, 'Select a model to edit', logger);
      return existing ? runModelWizard(context.secrets, logger, existing) : undefined;
    }),

    vscode.commands.registerCommand(REMOVE_AI_MODEL_COMMAND, async (arg?: unknown): Promise<void> => {
      const target = await entryFromArg(arg, 'Select a model to remove', logger);
      if (!target) return;
      await withRawListWrite(AI_CONFIG_SECTION, MODELS_SETTING, async (entries, write) => {
        await write(entries.filter((entry) => rawId(entry) !== target.id));
        await context.secrets.delete(apiKeySecretName(target));
      });
      logger.info('Removed AI model');
    }),

    vscode.commands.registerCommand(UPDATE_AI_MODEL_KEY_COMMAND, async (arg?: unknown): Promise<boolean> => {
      const mode = readAiProviderMode();
      if (mode === 'vscode-lm') {
        void vscode.window.showInformationMessage('API keys are only used when dataLineageViz.ai.provider is set to "api-key".');
        return false;
      }
      const target = await entryFromArg(arg, 'Select a model to update its API key', logger);
      if (!target) return false;
      const key = await vscode.window.showInputBox({
        title: `New API key for ${target.name}`,
        prompt: 'Stored in the VS Code secret store, never in settings.',
        password: true,
        ignoreFocusOut: true,
      });
      if (!key?.trim()) return false;
      const grant = apiKeySecretName(target);
      return withRawListWrite(AI_CONFIG_SECTION, MODELS_SETTING, async (raw) => {
        const current = parseModelEntries(raw).entries.find((entry) => entry.id === target.id);
        if (!current || apiKeySecretName(current) !== grant) return false;
        await context.secrets.store(grant, key.trim());
        logger.info('Saved model API key');
        return true;
      });
    }),

    vscode.commands.registerCommand(MANAGE_AI_MODELS_COMMAND, async (): Promise<void> => {
      const mode = readAiProviderMode();
      const commands = [
        ...(mode === 'vscode-lm' ? [] : [{ label: 'Add AI Model', command: ADD_AI_MODEL_COMMAND }]),
        { label: 'Edit AI Model', command: EDIT_AI_MODEL_COMMAND },
        { label: 'Remove AI Model', command: REMOVE_AI_MODEL_COMMAND },
        ...(mode === 'vscode-lm' ? [] : [{ label: 'Update AI Model Key', command: UPDATE_AI_MODEL_KEY_COMMAND }]),
      ];
      const picked = await vscode.window.showQuickPick(
        commands,
        { placeHolder: 'Manage AI models', ignoreFocusOut: true },
      );
      if (picked) await vscode.commands.executeCommand(picked.command);
    }),
  ];
}
