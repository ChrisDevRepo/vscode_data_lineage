/**
 * The `Add / Edit / Remove AI Model` and `Update AI Model Key` commands, and the multi-step wizard
 * behind add and edit: the AI counterpart of the Database Connection commands, on the same
 * QuickInput steps ({@link wizardPrompts}). An entry is the `dataLineageViz.ai.models` item the
 * settings schema declares, written to user settings; its key lives in SecretStorage under the
 * entry id and is never in settings, a log line or a message. Add starts with the lane: a named
 * provider (Azure AI Foundry, OpenAI, Anthropic) or any other OpenAI-compatible endpoint.
 */

import * as vscode from 'vscode';
import { ModelPortError, modelUserMessage } from '../ai/model/modelPort';
import {
  apiKeySecretName, baseUrlFault, isNamedEntry, MAX_ENTRY_NAME_LENGTH, NAMED_PROVIDER_IDS, parseAiProviderMode, parseModelEntries, providerLabel, signInAccountOf,
  type ModelEntry, type NamedModelEntry, type NamedProviderId, type SignInAccount,
} from '../ai/providers/modelEntries';
import { createConfiguredModelPort } from '../ai/providers/modelPortFactory';
import { NAMED_PROVIDERS, type Credential, type ListedModel } from '../ai/providers/namedProviders';
import { calibrateTurnBudget } from '../ai/support/tokenBudget';
import { sanitizeProviderError } from '../ai/support/text';
import { errorMessage } from '../utils/errorMessage';
import type { Logger } from '../utils/log';
import { notifyWarning } from '../utils/notifications';
import { rawId, readRawList, rewriteRawList } from './rawSettingList';
import { modelSignIn, type ModelSignIn } from './modelSignIn';
import { outcome, runSteps, wizardPrompts, type WizardStep } from './wizardSteps';

export const ADD_AI_MODEL_COMMAND = 'dataLineageViz.addAiModel';
export const MANAGE_AI_MODELS_COMMAND = 'dataLineageViz.manageAiModels';
const EDIT_AI_MODEL_COMMAND = 'dataLineageViz.editAiModel';
const REMOVE_AI_MODEL_COMMAND = 'dataLineageViz.removeAiModel';
const UPDATE_AI_MODEL_KEY_COMMAND = 'dataLineageViz.updateAiModelKey';

const OPEN_SETTINGS_JSON = 'workbench.action.openSettingsJson';
const OPEN_SETTINGS = 'Open settings.json';
const SAVE_AND_OPEN = 'Save and open settings.json';

const WIZARD_TITLE = 'Add AI Model';
const { askInput, askPick } = wizardPrompts(WIZARD_TITLE);

/** What the connection test asks the endpoint; any reply shows URL, key and model are accepted. */
const TEST_PROMPT = 'Reply with the single word OK.';

/** The provider a new entry is for; `openai-compatible` is the generic lane. */
type NamedLane = NamedProviderId;
type Lane = NamedLane | 'openai-compatible';

/** What the user signs in with, in the words of the sign-in step. */
const ACCOUNT_NAMES: Readonly<Record<SignInAccount, string>> = { microsoft: 'Microsoft', chatgpt: 'ChatGPT' };

const LANES: readonly (vscode.QuickPickItem & { lane: Lane })[] = [
  ...NAMED_PROVIDER_IDS.map((lane) => {
    const account = signInAccountOf(lane);
    return { lane, label: providerLabel(lane), description: account ? `Sign in with ${ACCOUNT_NAMES[account]} or API key` : 'API key' };
  }),
  { lane: 'openai-compatible', label: 'Other OpenAI-compatible', description: 'Any endpoint you give a base URL, such as a local server' },
];

const API_TYPES: readonly (vscode.QuickPickItem & { apiType: 'chat-completions' | 'responses' })[] = [
  { apiType: 'chat-completions', label: 'Chat Completions' },
  { apiType: 'responses', label: 'Responses' },
];

interface WizardState {
  lane: Lane;
  /** Base URL (generic), resource endpoint (Azure) or optional override; empty when unset. */
  url: string;
  model: string;
  auth: 'api-key' | 'sign-in';
  /** True once the user signed in during this wizard. */
  signedIn: boolean;
  /** The key to test with and save; an edit never asks for one (see {@link runModelWizard}). */
  key?: string;
  name: string;
  apiType?: 'chat-completions' | 'responses';
  maxInputTokens?: number;
  maxOutputTokens?: number;
  efforts?: readonly string[];
  /** True once a named lane's model step ran, so its limits are known or asked. */
  modelChosen?: boolean;
  /** The provider's model list, loaded once the credential is known. */
  listing?: readonly ListedModel[];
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

const positiveInteger = (what: string) => (value: string): string | undefined => (/^[1-9]\d*$/.test(value.trim()) ? undefined : `${what} must be a whole number above zero.`);

/** The lane an existing entry belongs to. */
const laneOf = (entry: ModelEntry): Lane => entry.provider ?? 'openai-compatible';

/**
 * A browser sign-in reports nothing back while the browser shows an error page, so its progress
 * says where to finish and how to stop.
 */
const SIGN_IN_PROGRESS = 'Finish in the browser. If it shows an error, press Cancel and try again.';

/**
 * Runs `task` under a cancellable progress notification, showing `message` under the title;
 * cancelling aborts the task's signal.
 */
function withCancellableProgress<T>(title: string, task: (signal: AbortSignal) => Promise<T>, message?: string): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    progress.report({ message });
    return task(abort.signal);
  });
}

/**
 * Sends one short request through the real model port, built the way a chat turn builds it from the
 * entry list. Resolves `undefined` when the endpoint answered, `'cancelled'` when the user
 * cancelled the progress notification, else the failure text.
 */
function testConnection(entry: ModelEntry, apiKey: string | undefined, signIn: ModelSignIn, logger: Logger): Thenable<string | undefined> {
  return withCancellableProgress(`Testing ${entry.name}…`, async (signal) => {
    try {
      const port = await createConfiguredModelPort(
        { models: [entry], secrets: { get: async () => apiKey }, lmModel: () => undefined, token: (e) => signIn.token(e) },
        { entryId: entry.id, budget: calibrateTurnBudget(entry.maxInputTokens) },
      );
      await port.completeText({ messages: [modelUserMessage(TEST_PROMPT)], phase: 'connection-test', signal });
      return undefined;
    } catch (err) {
      if (signal.aborted) return 'cancelled';
      if (err instanceof ModelPortError) {
        // The user sees this message in the wizard's dialog; the error line keeps it too, redacted.
        logger.error(`Test AI model connection — provider=${laneOf(entry)} step=connection-test message="${sanitizeProviderError(err.message)}"`, err);
        return err.code === 'provider_error' && laneOf(entry) === 'openai-compatible'
          ? `${err.message} The test sent maxOutputTokens ${entry.maxOutputTokens} for entry "${entry.id}"; lower it in ai.models if the endpoint rejects that cap.`
          : err.message;
      }
      logger.error(`Test AI model connection — provider=${laneOf(entry)} step=connection-test`, err);
      return 'The endpoint could not be reached.';
    }
  });
}

/** The limits LangChain's profile knows for a named provider's model; absent when it knows none. */
function profileLimits(lane: NamedLane, model: string, url: string): Pick<ListedModel, 'maxInputTokens' | 'maxOutputTokens'> {
  // The placeholder limits and key only build the chat object whose `profile` is read; nothing
  // is sent.
  const draft: NamedModelEntry = { id: 'profile', name: 'profile', provider: lane, model, ...(url ? { url } : {}), maxInputTokens: 1, maxOutputTokens: 1 };
  const { maxInputTokens, maxOutputTokens } = NAMED_PROVIDERS[lane].create(draft, { kind: 'api-key', apiKey: 'unused' }, undefined).profile;
  return { maxInputTokens, maxOutputTokens };
}

/**
 * Loads the model list of a named provider with the credential the wizard holds. Azure has none
 * (the user types the deployment name). A failure is shown and the user types the model name
 * instead.
 */
async function loadListing(state: WizardState, signIn: ModelSignIn, logger: Logger): Promise<readonly ListedModel[] | undefined> {
  const { lane } = state;
  if (lane === 'openai-compatible') return undefined;
  const account = signInAccountOf(lane);
  const credential: Credential = state.auth === 'sign-in' && account ? { kind: 'token', getToken: () => signIn.accountToken(account) } : { kind: 'api-key', apiKey: state.key! };
  try {
    const listed = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Loading models…' }, async () => (
      NAMED_PROVIDERS[lane].listModels?.(credential, state.url || undefined, { debugLog: (message) => logger.debug(message), errorLog: (message) => logger.error(message, undefined) })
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
 * then what that lane still needs: the endpoint (Azure, Other), the sign-in or key, the model
 * (picked from the provider's list, or typed) and the display name; limits come from the
 * provider's list or LangChain's model profile and are asked only when neither knows them. Edit
 * asks the endpoint and model name again and the display name, each with a Back button after the
 * first; a named entry whose model changed loses its levels and reads its limits again. The entry
 * is test-connected before it is written, which reports a wrong URL, key or model name. Nothing is
 * filled in for the user: `requestBody` and the rest are tuned in the settings JSON.
 *
 * @param existing - Entry to edit; its id, every field the wizard does not ask and its saved key
 *   are kept. A changed base URL deletes the saved key, so it never goes to another host; only
 *   Update AI Model Key sets a key for the new URL, and that edit is saved without a connection
 *   test.
 * @returns The saved entry id, or `undefined` when the user cancelled.
 */
async function runModelWizard(secrets: vscode.SecretStorage, logger: Logger, existing?: ModelEntry): Promise<string | undefined> {
  const providerMode = parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
  if (existing === undefined && providerMode === 'vscode-lm') {
    void vscode.window.showInformationMessage('Model entries are only used when dataLineageViz.ai.provider is set to "api-key". In "vscode-lm" mode VS Code provides the models.');
    return undefined;
  }
  const signIn = modelSignIn(secrets, logger);
  const savedKey = existing && !(isNamedEntry(existing) && existing.auth === 'sign-in') ? await secrets.get(apiKeySecretName(existing.id)) : undefined;
  const state: WizardState = existing
    ? {
      lane: laneOf(existing), url: existing.url ?? '', model: existing.model, name: existing.name, signedIn: false,
      auth: isNamedEntry(existing) && existing.auth === 'sign-in' ? 'sign-in' : 'api-key',
    }
    : { lane: 'openai-compatible', url: '', model: '', name: '', auth: 'api-key', signedIn: false };
  const adding = existing === undefined;
  const generic = () => state.lane === 'openai-compatible';
  /** The account the lane signs in with; `undefined` for a lane that takes a key only. */
  const account = (): SignInAccount | undefined => (generic() ? undefined : signInAccountOf(state.lane as NamedLane));
  /** A named entry's model changed in Edit; a generic entry keeps its stored limits. */
  const modelChanged = () => existing !== undefined && !generic() && state.model !== existing.model;

  /** The key prompt: a named lane asks it before the model (the list needs it), generic after. */
  const keyStep = (applies: () => boolean): WizardStep => ({
    applies: () => adding && state.auth === 'api-key' && applies(),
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

  // The lane stands before the numbered steps, as which steps follow depends on it.
  if (adding) {
    const picked = await askPick({ canGoBack: false, placeholder: 'Which provider is the model from?', items: [...LANES] });
    if (typeof picked !== 'object') return undefined;
    logger.debug(`Add AI Model: lane ${picked.lane}`);
    state.lane = picked.lane;
  }

  const steps: WizardStep[] = [
    {
      applies: () => state.lane === 'azure' || generic(),
      run: async (step, totalSteps) => {
        const answer = await askInput({
          step, totalSteps, canGoBack: step > 1, value: state.url,
          prompt: generic() ? 'Base URL of the OpenAI-compatible API, e.g. https://host/v1/' : 'Endpoint of the Azure resource, e.g. https://<resource>.openai.azure.com',
          validate: (v) => {
            const fault = v.trim() ? baseUrlFault(v.trim()) : 'is required';
            return fault ? `The ${generic() ? 'base URL' : 'endpoint'} ${fault}.` : undefined;
          },
        });
        if (typeof answer === 'string') state.url = answer.trim();
        return outcome(answer);
      },
    },
    {
      applies: () => adding && account() !== undefined,
      run: async (step, totalSteps) => {
        const items = [
          { auth: 'sign-in' as const, label: `Sign in with ${ACCOUNT_NAMES[account()!]}`, description: 'No key to store' },
          { auth: 'api-key' as const, label: 'API key', description: 'Stored in the VS Code secret store' },
        ];
        const answer = await askPick({ step, totalSteps, canGoBack: true, placeholder: 'How do you want to connect?', items, active: items.find((item) => item.auth === state.auth) });
        if (typeof answer === 'object') {
          logger.debug(`Add AI Model: auth ${answer.auth}`);
          if (answer.auth !== state.auth) Object.assign(state, { auth: answer.auth, listing: undefined });
        }
        return outcome(answer);
      },
    },
    keyStep(() => !generic()),
    {
      applies: () => adding && state.auth === 'sign-in' && !state.signedIn,
      run: async () => {
        try {
          const who = await withCancellableProgress(`Signing in with ${ACCOUNT_NAMES[account()!]}…`, (signal) => signIn.signInOrReuse(account()!, signal), SIGN_IN_PROGRESS);
          state.signedIn = true;
          void vscode.window.showInformationMessage(who ? `Signed in as ${who}.` : 'Signed in.');
          return 'next';
        } catch (err) {
          void vscode.window.showErrorMessage(errorMessage(err));
          return 'back';
        }
      },
    },
    {
      applies: () => true,
      run: async (step, totalSteps) => {
        if (adding && !generic() && state.listing === undefined) state.listing = await loadListing(state, signIn, logger);
        logger.debug(`Add AI Model: model step lists ${state.listing?.length ?? 0} models`);
        const listing = adding ? state.listing : undefined;
        const answer = listing && listing.length > 0
          ? await askPick({
            step, totalSteps, canGoBack: true, placeholder: 'Pick the model',
            items: listing.map((listed) => ({ label: listed.name, description: listed.id, listed })),
          })
          : await askInput({
            step, totalSteps, canGoBack: step > 1, value: state.model,
            prompt: state.lane === 'azure' ? 'Name of the model deployment in Azure AI Foundry' : 'Model name the endpoint expects, e.g. gpt-5',
            validate: required('A model name'),
          });
        if (typeof answer === 'symbol' || answer === undefined) return outcome(answer);
        const listed = typeof answer === 'object' ? answer.listed : undefined;
        state.model = (listed?.id ?? answer as string).trim();
        // A new model has other limits and levels than the old one: they are read again, and
        // asked when unknown.
        state.modelChosen = false;
        if (state.lane !== 'openai-compatible' && (adding || modelChanged())) {
          const known = listed?.maxInputTokens !== undefined && listed.maxOutputTokens !== undefined ? listed : { ...listed, ...profileLimits(state.lane, state.model, state.url) };
          logger.debug(`Add AI Model: limits from ${listed?.maxInputTokens !== undefined && listed.maxOutputTokens !== undefined ? 'the listing' : 'the model profile'}; ${known.maxInputTokens === undefined || known.maxOutputTokens === undefined ? 'a limit is still missing and is asked' : 'complete'}`);
          Object.assign(state, { efforts: listed?.efforts, maxInputTokens: listed?.maxInputTokens ?? known.maxInputTokens, maxOutputTokens: listed?.maxOutputTokens ?? known.maxOutputTokens });
          state.modelChosen = true;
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
    ...(['maxInputTokens', 'maxOutputTokens'] as const).map((field): WizardStep => ({
      applies: () => (generic() ? adding : state.modelChosen === true && state[field] === undefined),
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
    const models = readRawList(AI_CONFIG_SECTION, MODELS_SETTING);
    const id = existing?.id ?? newEntryId(state.name, models);
    const stored = models.find((entry) => rawId(entry) === id) as Record<string, unknown> | undefined;
    const fields = existing
      ? {
        model: state.model, ...(state.lane === 'azure' || generic() ? { url: state.url } : {}),
        ...(modelChanged() ? { maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens } : {}),
      }
      : generic()
        ? { url: state.url, model: state.model, apiType: state.apiType, maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens }
        : {
          provider: state.lane, model: state.model, ...(state.url ? { url: state.url } : {}), ...(state.auth === 'sign-in' ? { auth: 'sign-in' } : {}),
          maxInputTokens: state.maxInputTokens, maxOutputTokens: state.maxOutputTokens, ...(state.efforts ? { efforts: state.efforts } : {}),
        };
    // The levels of the old model do not describe the new one.
    const { efforts: _efforts, effort: _effort, ...withoutLevels } = stored ?? {};
    const candidate = { ...(existing && modelChanged() ? withoutLevels : stored), id, name: state.name, ...fields };
    const { entries: [entry], invalid } = parseModelEntries([candidate]);
    if (!entry) throw new Error(`Invalid AI model: ${invalid.flatMap((item) => item.issues).join('; ')}`);
    // An edit keeps the saved key only for the host it was saved for; the key of another host is never sent.
    const key = existing ? ((existing.url ?? '') === state.url ? savedKey : undefined) : state.key;
    const failure = key === undefined && state.auth === 'api-key' ? undefined : await testConnection(entry, key, signIn, logger);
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
    if (!existing && state.auth === 'api-key') await secrets.store(apiKeySecretName(id), key!);
    else if (keyCleared) await secrets.delete(apiKeySecretName(id));
    logger.info(`Saved AI model provider=${laneOf(entry)} auth=${state.auth}${failure ? ' (connection test failed)' : ''}`);
    logger.debug(`Saved AI model ${id} model=${entry.model}`);
    if (keyCleared) void vscode.window.showInformationMessage(`AI model saved. Its base URL changed, so the saved key was removed; run "Data Lineage: Update AI Model Key" to set one for ${state.url}.`);
    void (openSettings ? vscode.commands.executeCommand(OPEN_SETTINGS_JSON) : offerSettingsJson());
    return id;
  }
}

/** After a save: the limits and any further setting of the entry are tuned in the settings JSON. */
async function offerSettingsJson(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    'AI model saved. Tune its limits and other settings in dataLineageViz.ai.models.', OPEN_SETTINGS,
  );
  if (choice === OPEN_SETTINGS) await vscode.commands.executeCommand(OPEN_SETTINGS_JSON);
}

/** The valid entry an argument names by id, or the picked one; an invalid entry is warned about. */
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
 * Registers the five AI model commands. Add and edit run the wizard and return the saved entry id;
 * edit, remove and update-key take an optional entry id and otherwise show a picker. Remove deletes
 * the entry and its key; update-key stores a typed key, or signs in again for an entry that
 * signs in, and returns whether it did. Manage lists the other commands for the chat's "Manage
 * models…" entry.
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
      await rewriteRawList(AI_CONFIG_SECTION, MODELS_SETTING, (entries) => entries.filter((entry) => rawId(entry) !== target.id));
      await context.secrets.delete(apiKeySecretName(target.id));
      logger.info('Removed AI model');
      logger.debug(`Removed AI model ${target.id}`);
      // The ChatGPT sign-in belongs to the install, not to the entry: it ends with its last user.
      const usesChatgpt = (entry: ModelEntry) => isNamedEntry(entry) && entry.auth === 'sign-in' && signInAccountOf(entry.provider) === 'chatgpt';
      if (usesChatgpt(target) && !parseModelEntries(readRawList(AI_CONFIG_SECTION, MODELS_SETTING)).entries.some(usesChatgpt)) {
        await modelSignIn(context.secrets, logger).signOutChatgpt();
      }
    }),

    vscode.commands.registerCommand(UPDATE_AI_MODEL_KEY_COMMAND, async (arg?: unknown): Promise<boolean> => {
      const mode = parseAiProviderMode(vscode.workspace.getConfiguration(AI_CONFIG_SECTION).get('provider'));
      if (mode === 'vscode-lm') {
        void vscode.window.showInformationMessage('API keys are only used when dataLineageViz.ai.provider is set to "api-key".');
        return false;
      }
      const target = await entryFromArg(arg, 'Select the model the key belongs to', logger);
      if (!target) return false;
      const account = isNamedEntry(target) && target.auth === 'sign-in' ? signInAccountOf(target.provider) : undefined;
      if (account) {
        try {
          const who = await withCancellableProgress(`Signing in for ${target.name}…`, (signal) => modelSignIn(context.secrets, logger).signIn(account, signal), SIGN_IN_PROGRESS);
          void vscode.window.showInformationMessage(who ? `Signed in as ${who}.` : 'Signed in.');
          return true;
        } catch (err) {
          void vscode.window.showErrorMessage(errorMessage(err));
          return false;
        }
      }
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
        ...(mode === 'vscode-lm' ? [] : [{ label: 'Update AI Model Key or Sign In', command: UPDATE_AI_MODEL_KEY_COMMAND }]),
      ];
      const picked = await vscode.window.showQuickPick(
        commands,
        { placeHolder: 'Manage AI models', ignoreFocusOut: true },
      );
      if (picked) await vscode.commands.executeCommand(picked.command);
    }),
  ];
}
