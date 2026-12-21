/**
 * AI model commands (Add, Edit, Remove, Update Key, Manage) and the add/edit wizard. An entry is a
 * `dataLineageViz.ai.models` item in user settings; its API key lives in SecretStorage, keyed by
 * entry id, provider and endpoint.
 */

import * as vscode from 'vscode';
import { modelUserMessage } from '../ai/model/modelPort';
import { providerErrorLine, toPortError } from '../ai/model/providerModelPort';
import {
  apiKeySecretName, baseUrlFault, MAX_ENTRY_NAME_LENGTH, NAMED_PROVIDER_IDS, parseModelEntries, providerLabel,
  type ModelEntry, type NamedProviderId,
} from '../ai/providers/modelEntries';
import { createConfiguredModelPort } from '../ai/providers/modelPortFactory';
import { NAMED_PROVIDERS, type ListedModel } from '../ai/providers/namedProviders';
import { readTurnSettings } from '../configCore';
import { calibrateTurnBudget } from '../ai/support/tokenBudget';
import { sanitizeProviderError } from '../ai/support/text';
import { errorMessage } from '../utils/errorMessage';
import type { Logger } from '../utils/log';
import { withCancellableProgress } from './bridgeHost';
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

const MODEL_LIMIT_FIELDS = ['maxInputTokens', 'maxOutputTokens'] as const;

interface WizardState {
  lane: Lane;
  /** Base URL (generic), resource endpoint (Azure) or optional override; empty when unset. */
  url: string;
  model: string;
  key?: string;
  name: string;
  apiType?: 'chat-completions' | 'responses';
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** Limits the selected named model did not supply, including ones the user has entered. */
  limitsToAsk?: ReadonlyArray<(typeof MODEL_LIMIT_FIELDS)[number]>;
  /** The provider's model list, loaded once the credential is known. */
  listing?: readonly ListedModel[];
}

const AI_CONFIG_SECTION = 'dataLineageViz.ai';
const MODELS_SETTING = 'models';

/** Save a tested addition with an id allocated from the latest settings. */
function addModel(entry: ModelEntry, key: string, secrets: vscode.SecretStorage): Promise<string> {
  return withRawListWrite(AI_CONFIG_SECTION, MODELS_SETTING, async (entries, write) => {
    const id = newEntryId(entry.name, entries);
    const saved = { ...entry, id };
    const grant = apiKeySecretName(saved);
    const previousKey = await secrets.get(grant);
    await secrets.store(grant, key);
    try {
      await write([...entries, saved]);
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

const positiveInteger = (what: string) => (value: string): string | undefined => (/^[1-9]\d*$/.test(value.trim()) ? undefined : `${what} must be a whole number above zero.`);

/** The lane an existing entry belongs to. */
const laneOf = (entry: ModelEntry): Lane => entry.provider ?? 'openai-compatible';

/** Test the endpoint and API key through the chat port. */
function testConnection(entry: ModelEntry, apiKey: string, logger: Logger): Thenable<string | undefined> {
  return withCancellableProgress(`Testing ${entry.name}…`, async (signal) => {
    try {
      const port = await createConfiguredModelPort(
        {
          provider: 'api-key', environment: 'node', models: [entry],
          reasoningEffort: vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get<string>('reasoningEffort'),
          secrets: { get: async (name) => name === apiKeySecretName(entry) ? apiKey : undefined },
        },
        { entryId: entry.id, signal, budget: calibrateTurnBudget(entry.maxInputTokens, readTurnSettings(vscode.workspace.getConfiguration('dataLineageViz'))) },
      );
      signal.throwIfAborted();
      await port.completeText({ messages: [modelUserMessage(TEST_PROMPT)], phase: 'connection-test', signal });
      signal.throwIfAborted();
      return undefined;
    } catch (err) {
      if (signal.aborted) return 'cancelled';
      const failure = toPortError(err, signal);
      logger.error(`Test AI model connection — ${providerErrorLine(laneOf(entry), failure)}`, undefined);
      return sanitizeProviderError(failure.message);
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
      listModels({ kind: 'api-key', apiKey: state.key! }, state.url || undefined, { logger })
    ));
    if (listed) logger.info(`Listed ${lane} models: ${listed.length}`);
    return listed;
  } catch (err) {
    // The listing logged its own failure at error level.
    void vscode.window.showWarningMessage(`The model list could not be loaded (${sanitizeProviderError(errorMessage(err))}). Type the model name instead.`);
    return undefined;
  }
}

/**
 * Runs the add (or, with `existing`, edit) wizard and saves the result. Add asks the lane first,
 * then the endpoint, key, model and display name; limits are asked only when the provider list and
 * model profile do not supply them. Edit of a named entry whose model changed drops its effort
 * level and re-reads its limits. The entry is test-connected before it is written, so a wrong URL,
 * key or model name is reported. Nothing is filled in for the user: `requestBody` and the rest are
 * tuned in the settings JSON.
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
  const state: WizardState = existing
    ? { lane: laneOf(existing), url: existing.url ?? '', model: existing.model, name: existing.name }
    : { lane: 'openai-compatible', url: '', model: '', name: '' };
  const adding = existing === undefined;
  const generic = () => state.lane === 'openai-compatible';
  const provider = () => state.lane === 'openai-compatible' ? undefined : NAMED_PROVIDERS[state.lane];
  /** A named entry's model changed in Edit; a generic entry keeps its stored limits. */
  const modelChanged = () => existing !== undefined && !generic() && state.model !== existing.model;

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
        // Limits belong to the model: a changed model reads them again and asks any still unknown.
        state.limitsToAsk = undefined;
        if (state.lane !== 'openai-compatible' && (adding || modelChanged())) {
          const listedLimits = listed?.maxInputTokens !== undefined && listed.maxOutputTokens !== undefined;
          const key = listedLimits ? undefined : state.key ?? (
            existing && state.url === (existing.url ?? '')
              ? await secrets.get(apiKeySecretName(existing)) : undefined
          );
          const profile = key === undefined ? undefined : provider()?.profileLimits(
            state.model, { kind: 'api-key', apiKey: key },
          );
          Object.assign(state, { maxInputTokens: listed?.maxInputTokens ?? profile?.maxInputTokens, maxOutputTokens: listed?.maxOutputTokens ?? profile?.maxOutputTokens });
          state.limitsToAsk = MODEL_LIMIT_FIELDS.filter((field) => state[field] === undefined);
          logger.debug(`Add AI Model: limits from ${listedLimits ? 'the listing' : 'the model profile'}; ${state.limitsToAsk.length ? 'a limit is still missing and is asked' : 'complete'}`);
          if (listed) state.name = listed.name;
        }
        return 'next';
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
    ...MODEL_LIMIT_FIELDS.map((field): WizardStep => ({
      applies: () => (generic() ? adding : state.limitsToAsk?.includes(field) === true),
      run: async (step, totalSteps) => {
        const what = field === 'maxInputTokens' ? 'Input window of the model in tokens' : 'Output limit of the model in tokens';
        const answer = await askInput({ step, totalSteps, canGoBack: true, value: state[field]?.toString(), prompt: what, validate: positiveInteger(what) });
        if (typeof answer === 'string') state[field] = Number(answer.trim());
        return outcome(answer);
      },
    })),
  ];

  if (!await runSteps(steps)) return undefined;
  let openSettings = false;
  while (true) {
    const id = existing?.id ?? newEntryId(state.name, []);
    const stored = existing && readRawList(AI_CONFIG_SECTION, MODELS_SETTING)
      .find((item) => rawId(item) === existing.id) as Record<string, unknown> | undefined;
    const fields = existing
      ? {
        model: state.model, ...(provider()?.endpoint !== undefined || generic() ? { url: state.url } : {}),
        ...(modelChanged() ? { maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens } : {}),
      }
      : generic()
        ? { url: state.url, model: state.model, apiType: state.apiType, maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens }
        : {
          provider: state.lane, model: state.model, ...(state.url ? { url: state.url } : {}),
          maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens,
        };
    // The level of the old model does not describe the new one.
    const { effort: _effort, ...withoutLevel } = stored ?? {};
    const candidate = { ...(existing && modelChanged() ? withoutLevel : stored), id, name: state.name, ...fields };
    const { entries: [entry], invalid } = parseModelEntries([candidate]);
    if (!entry) throw new Error(`Invalid AI model: ${invalid.flatMap((item) => item.issues).join('; ')}`);
    const secretName = apiKeySecretName(entry);
    const previousSecretName = existing ? apiKeySecretName(existing) : undefined;
    const endpointChanged = previousSecretName !== undefined && previousSecretName !== secretName;
    const key = state.key ?? (existing && !endpointChanged ? await secrets.get(secretName) : undefined);
    const failure = key === undefined ? undefined : await testConnection(entry, key, logger);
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
      savedId = await addModel(entry, state.key, secrets);
    }
    logger.info(`Saved AI model provider=${laneOf(entry)}${failure ? ' (connection test failed)' : ''}`);
    if (endpointChanged) void vscode.window.showInformationMessage('AI model saved. Its endpoint changed. Use "Data Lineage: Update AI Model Key" to set its key.');
    void (openSettings ? vscode.commands.executeCommand(OPEN_SETTINGS_JSON) : offerSettingsJson());
    return savedId;
  }
}

/** Offers the settings JSON, where limits and other entry settings are tuned. */
async function offerSettingsJson(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    'AI model saved. Tune its limits and other settings in dataLineageViz.ai.models.', OPEN_SETTINGS,
  );
  if (choice === OPEN_SETTINGS) await vscode.commands.executeCommand(OPEN_SETTINGS_JSON);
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
