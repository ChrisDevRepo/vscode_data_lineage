/**
 * The `Add / Edit / Remove AI Model` and `Update AI Model Key` commands, and the multi-step wizard
 * behind add and edit: the AI counterpart of the Database Connection commands, on the same
 * QuickInput steps ({@link wizardPrompts}). An entry is the `dataLineageViz.ai.models` item the
 * settings schema declares, written to user settings; its key lives in SecretStorage under the
 * entry id and is never in settings, a log line or a message.
 */

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { ModelPortError, modelUserMessage } from '../ai/model/modelPort';
import {
  apiKeySecretName, baseUrlFault, MAX_ENTRY_NAME_LENGTH, parseAiProviderMode, parseModelEntries, parseModelPresets, presetEntry, type ModelPreset, type OpenAiModelEntry,
} from '../ai/providers/modelEntries';
import { createProviderModelPort } from '../ai/providers/openAiTransport';
import { calibrateTurnBudget } from '../ai/support/tokenBudget';
import { sanitizeProviderError } from '../ai/support/text';
import type { Logger } from '../utils/log';
import { notifyWarning } from '../utils/notifications';
import { rawId, readRawList, rewriteRawList } from './rawSettingList';
import { outcome, runSteps, wizardPrompts, type WizardStep } from './wizardSteps';

export const ADD_AI_MODEL_COMMAND = 'dataLineageViz.addAiModel';
export const MANAGE_AI_MODELS_COMMAND = 'dataLineageViz.manageAiModels';
const EDIT_AI_MODEL_COMMAND = 'dataLineageViz.editAiModel';
const REMOVE_AI_MODEL_COMMAND = 'dataLineageViz.removeAiModel';
const UPDATE_AI_MODEL_KEY_COMMAND = 'dataLineageViz.updateAiModelKey';
const EDIT_MODEL_PRESETS_COMMAND = 'dataLineageViz.ai.editModelPresets';

const OPEN_SETTINGS_JSON = 'workbench.action.openSettingsJson';
const OPEN_SETTINGS = 'Open settings.json';
const SAVE_AND_OPEN = 'Save and open settings.json';

const WIZARD_TITLE = 'Add AI Model';
const { askInput } = wizardPrompts(WIZARD_TITLE);

/** What the connection test asks the endpoint; any reply shows URL, key and model are accepted. */
const TEST_PROMPT = 'Reply with the single word OK.';

interface WizardState {
  url: string;
  model: string;
  /** The key to test with and save; an edit never asks for one (see {@link runModelWizard}). */
  key?: string;
  name: string;
}

const AI_CONFIG_SECTION = 'dataLineageViz.ai';
const MODELS_SETTING = 'models';

/** A readable entry id from the display name, made unique among the ids already in the list. */
function newEntryId(name: string, taken: readonly unknown[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
  const used = new Set(taken.map(rawId));
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

const required = (what: string) => (value: string): string | undefined => (value.trim() ? undefined : `${what} is required.`);

/** The shipped presets YAML and the user's copy, which Add AI Model reads instead while it exists. */
interface PresetFiles {
  readonly shipped: string;
  readonly user: string;
}

async function readPresets({ shipped, user }: PresetFiles): Promise<readonly ModelPreset[]> {
  const path = existsSync(user) ? user : shipped;
  return parseModelPresets(await readFile(path, 'utf8'), path);
}

/**
 * Sends one short request through the real model port. Resolves `undefined` when the endpoint
 * answered, `'cancelled'` when the user cancelled the progress notification, else the failure text.
 */
function testConnection(entry: OpenAiModelEntry, apiKey: string, logger: Logger): Thenable<string | undefined> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Testing ${entry.name}…`, cancellable: true }, async (_progress, token) => {
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    try {
      await createProviderModelPort(entry, apiKey, { budget: calibrateTurnBudget(entry.maxInputTokens) }).completeText({ messages: [modelUserMessage(TEST_PROMPT)], phase: 'connection-test', signal: abort.signal });
      return undefined;
    } catch (err) {
      if (abort.signal.aborted) return 'cancelled';
      if (err instanceof ModelPortError) {
        // The user sees this message in the wizard's dialog; the error line keeps it too, redacted.
        logger.error(`Test AI model connection — message="${sanitizeProviderError(err.message)}"`, err);
        return err.code === 'provider_error'
          ? `${err.message} The test sent maxOutputTokens ${entry.maxOutputTokens} for entry "${entry.id}"; lower it in ai.models if the endpoint rejects that cap.`
          : err.message;
      }
      logger.error('Test AI model connection', err);
      return 'The endpoint could not be reached.';
    }
  });
}

/**
 * Runs the add (or, with `existing`, edit) wizard and saves the result. Add asks four steps (base
 * URL, model name, API key, display name), edit three (no key), each with a Back button after the
 * first; the entry is test-connected before it is written, which reports a wrong URL, key or model
 * name. Only Add reads the presets: a new entry gets the fields of the presets that admit its URL
 * and model, visible in the entry; a later preset change alters no saved entry. Nothing probes what
 * a model supports, so the user tunes `apiType`, limits, `requestBody` and the rest in the settings
 * JSON when an endpoint rejects one.
 *
 * @param existing - Entry to edit; its id, every field the wizard does not ask and its saved key
 *   are kept. A changed base URL deletes the saved key, so it never goes to another host; only
 *   Update AI Model Key sets a key for the new URL, and that edit is saved without a connection test.
 * @returns The saved entry id, or `undefined` when the user cancelled.
 */
async function runModelWizard(secrets: vscode.SecretStorage, logger: Logger, files: () => PresetFiles, existing?: OpenAiModelEntry): Promise<string | undefined> {
  const providerMode = parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
  if (existing === undefined && providerMode === 'vscode-lm') {
    void vscode.window.showInformationMessage('Model entries are only used when dataLineageViz.ai.provider is set to "api-key". In "vscode-lm" mode VS Code provides the models.');
    return undefined;
  }
  const presets = existing ? [] : await readPresets(files());
  const savedKey = existing ? await secrets.get(apiKeySecretName(existing.id)) : undefined;
  const state: WizardState = existing
    ? { url: existing.url, model: existing.model, name: existing.name }
    : { url: '', model: '', name: '' };

  const steps: WizardStep[] = [
    {
      applies: () => true,
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: false, value: state.url,
          prompt: 'Base URL of the OpenAI-compatible API, e.g. https://host/v1/',
          validate: (v) => {
            const fault = v.trim() ? baseUrlFault(v.trim()) : 'is required';
            return fault ? `The base URL ${fault}.` : undefined;
          },
        });
        if (typeof answer === 'string') state.url = answer.trim();
        return outcome(answer);
      },
    },
    {
      applies: () => true,
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: true, value: state.model, prompt: 'Model name the endpoint expects, e.g. gpt-5', validate: required('A model name'),
        });
        if (typeof answer === 'string') state.model = answer.trim();
        return outcome(answer);
      },
    },
    {
      applies: () => existing === undefined,
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: true, password: true,
          prompt: 'API key — stored in the VS Code secret store',
          validate: required('An API key'),
        });
        if (typeof answer === 'string') state.key = answer.trim();
        return outcome(answer);
      },
    },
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
  ];

  if (!await runSteps(steps)) return undefined;
  let openSettings = false;
  while (true) {
    const models = readRawList(AI_CONFIG_SECTION, MODELS_SETTING);
    const id = existing?.id ?? newEntryId(state.name, models);
    const stored = models.find((entry) => rawId(entry) === id) as Record<string, unknown> | undefined;
    const added = stored ? {} : presetEntry(presets, state.url, state.model);
    const candidate = { ...stored, id, name: state.name, url: state.url, model: state.model, ...added };
    const { entries: [entry], invalid } = parseModelEntries([candidate]);
    if (!entry) throw new Error(`Invalid AI model: ${invalid.flatMap((item) => item.issues).join('; ')}`);
    // An edit keeps the saved key only for the host it was saved for; the key of another host is never sent.
    const key = existing ? (existing.url === state.url ? savedKey : undefined) : state.key;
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
    await rewriteRawList(AI_CONFIG_SECTION, MODELS_SETTING, (entries) => {
      const at = entries.findIndex((item) => rawId(item) === id);
      if (at >= 0) entries[at] = candidate;
      else entries.push(candidate);
      return entries;
    });
    const keyCleared = existing !== undefined && savedKey !== undefined && key === undefined;
    if (!existing) await secrets.store(apiKeySecretName(id), key!);
    else if (keyCleared) await secrets.delete(apiKeySecretName(id));
    logger.info('Saved AI model');
    logger.debug(`Saved AI model ${id}`);
    if (keyCleared) void vscode.window.showInformationMessage(`AI model saved. Its base URL changed, so the saved key was removed; run "Data Lineage: Update AI Model Key" to set one for ${state.url}.`);
    void (openSettings ? vscode.commands.executeCommand(OPEN_SETTINGS_JSON) : offerSettingsJson());
    return id;
  }
}

/** After a save: the limits and any further setting of the entry are tuned in the settings JSON. */
async function offerSettingsJson(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    'AI model saved. Tune its limits, requestBody and other settings in dataLineageViz.ai.models.', OPEN_SETTINGS,
  );
  if (choice === OPEN_SETTINGS) await vscode.commands.executeCommand(OPEN_SETTINGS_JSON);
}

/** The valid entry an argument names by id, or the picked one; an invalid entry is warned about. */
async function entryFromArg(arg: unknown, placeholder: string, logger: Logger): Promise<OpenAiModelEntry | undefined> {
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

/** Opens the user's presets copy, first copying the shipped presets there when it does not exist. */
async function editPresets({ shipped, user }: PresetFiles): Promise<void> {
  if (!existsSync(user)) await mkdir(dirname(user), { recursive: true }).then(() => copyFile(shipped, user));
  await vscode.window.showTextDocument(vscode.Uri.file(user));
}

/**
 * Registers the six AI model commands. Add and edit run the wizard and return the saved entry id;
 * edit, remove and update-key take an optional entry id and otherwise show a picker. Remove deletes
 * the entry and its key; update-key stores a typed key and returns whether it did. Edit presets
 * opens the user's copy of the presets Add reads. Manage lists the other commands for the chat's
 * "Manage models…" entry.
 */
export function registerAiModelCommands(context: vscode.ExtensionContext, logger: Logger): vscode.Disposable[] {
  const name = 'aiModelPresets.yaml';
  const files = (): PresetFiles => ({ shipped: join(context.extensionPath, 'assets', name), user: join(context.globalStorageUri.fsPath, name) });
  return [
    vscode.commands.registerCommand(ADD_AI_MODEL_COMMAND, (): Promise<string | undefined> => runModelWizard(context.secrets, logger, files)),

    vscode.commands.registerCommand(EDIT_AI_MODEL_COMMAND, async (arg?: unknown): Promise<string | undefined> => {
      const existing = await entryFromArg(arg, 'Select a model to edit', logger);
      return existing ? runModelWizard(context.secrets, logger, files, existing) : undefined;
    }),

    vscode.commands.registerCommand(EDIT_MODEL_PRESETS_COMMAND, (): Promise<void> => editPresets(files())),

    vscode.commands.registerCommand(REMOVE_AI_MODEL_COMMAND, async (arg?: unknown): Promise<void> => {
      const target = await entryFromArg(arg, 'Select a model to remove', logger);
      if (!target) return;
      await rewriteRawList(AI_CONFIG_SECTION, MODELS_SETTING, (entries) => entries.filter((entry) => rawId(entry) !== target.id));
      await context.secrets.delete(apiKeySecretName(target.id));
      logger.info('Removed AI model');
      logger.debug(`Removed AI model ${target.id}`);
    }),

    vscode.commands.registerCommand(UPDATE_AI_MODEL_KEY_COMMAND, async (arg?: unknown): Promise<boolean> => {
      const mode = parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
      if (mode === 'vscode-lm') {
        void vscode.window.showInformationMessage('API keys are only used when dataLineageViz.ai.provider is set to "api-key".');
        return false;
      }
      const target = await entryFromArg(arg, 'Select the model the key belongs to', logger);
      if (!target) return false;
      const key = await vscode.window.showInputBox({
        title: `New API key for ${target.name}`,
        prompt: 'Stored in the VS Code secret store, never in settings.',
        password: true,
        ignoreFocusOut: true,
      });
      if (!key?.trim()) return false;
      await context.secrets.store(apiKeySecretName(target.id), key.trim());
      logger.info('Saved model API key');
      logger.debug(`Saved model API key for entry ${target.id}`);
      return true;
    }),

    vscode.commands.registerCommand(MANAGE_AI_MODELS_COMMAND, async (): Promise<void> => {
      const mode = parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
      const commands = [
        ...(mode === 'vscode-lm' ? [] : [{ label: 'Add AI Model', command: ADD_AI_MODEL_COMMAND }]),
        { label: 'Edit AI Model', command: EDIT_AI_MODEL_COMMAND },
        { label: 'Remove AI Model', command: REMOVE_AI_MODEL_COMMAND },
        ...(mode === 'vscode-lm' ? [] : [
          { label: 'Update AI Model Key', command: UPDATE_AI_MODEL_KEY_COMMAND },
          { label: 'Edit AI Model Presets', command: EDIT_MODEL_PRESETS_COMMAND },
        ]),
      ];
      const picked = await vscode.window.showQuickPick(
        commands,
        { placeHolder: 'Manage AI models', ignoreFocusOut: true },
      );
      if (picked) await vscode.commands.executeCommand(picked.command);
    }),
  ];
}
