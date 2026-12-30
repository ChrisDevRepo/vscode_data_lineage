import { runtimeSecurityFromEnvironment } from '../ai/providers/traceSecurity';
import * as vscode from 'vscode';
import { getSession } from '../ai/session/session';
import { registerCommands } from './commands';
import { openPanel, getActivePanel, getActivePreview } from './panelProvider';
import { buildDebugDump } from './handlers';
import { ChatController } from '../bridge/chatHandlers';
import { ADD_AI_MODEL_COMMAND, MANAGE_AI_MODELS_COMMAND, readAiProviderMode } from './aiModelCommands';
import { postToWebview } from './bridgeHost';
import { errorMessage } from '../utils/errorMessage';
import { Logger } from '../utils/log';
import { OUTPUT_CHANNEL_NAME, OUTPUT_POINTER } from './outputChannel';
import { notifyWarning, vscodeNotifier } from './notices';
import { clearOnceToasts } from '../utils/notifications';
import { migrateProjectStore, type ProjectStoreDropReport } from '../engine/projectStore';
import type { CompiledParseRules } from '../engine/sqlBodyParser';
import { buildAiToolRegistry } from '../ai/tools/toolProvider';
import { readStoredRun } from '../ai/session/runStore';
import { LineageRuntime } from '../ai/runtime/lineageRuntime';
import { loadLmCatalog, onLmModelsChanged, type LmModelInfo } from './vscodeLmTransport';
import { MovedDownModels } from './movedDownModels';
import { MANAGE_VSCODE_COMMAND, vscodeLmLane } from './vscodeLmLane';
import { AiTraceWriter } from '../ai/observability/aiTraceWriter';
import { fileTraceSink } from '../ai/observability/fileTraceSink';
import { migrateFromWorkspaceState } from './migration';
import { modelFetch } from './modelFetch';
import { vscodeSettingName } from './settingName';
import { buildExtensionConfig, normalizeSetting, readTurnSettings, settingGroups } from '../configCore';
import { SHARED_SETTING_GROUPS } from '../settingsCatalog';
import { EMPTY_TEMPLATE_SET } from '../ai/prompting/outputTemplates';
import { vscodeConfigLoader } from './configFiles';
import { ModelPickStore } from '../bridge/modelPickStore';
import type { HandlerPorts } from '../bridge/host';

declare const __BUILD_TIMESTAMP__: string;

/** Key of the project store in the extension's global state. */
const PROJECT_STORE_KEY = 'dataLineageViz.projectStore';

/** Global state key for the model selected in chat. */
const LAST_MODEL_KEY = 'dataLineageViz.ai.lastModel';

/**
 * The command each chat model action runs. `workbench.action.chat.manage` opens VS Code's Manage
 * Language Models editor. The controller runs only a command a registered lane declares.
 */
const MODEL_COMMAND_IDS: Readonly<Record<string, string>> = {
  add: ADD_AI_MODEL_COMMAND,
  manage: MANAGE_AI_MODELS_COMMAND,
  [MANAGE_VSCODE_COMMAND]: 'workbench.action.chat.manage',
};

let outputChannel: vscode.LogOutputChannel;
let activeTraceWriter: AiTraceWriter | undefined;

/**
 * Activates extension services in dependency order; returns an API object for testing and
 * integration.
 */
export async function activateRuntime(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  context.subscriptions.push(outputChannel);
  const logger = Logger.create(outputChannel, 'Config');

  const buildStamp = typeof __BUILD_TIMESTAMP__ !== 'undefined' ? __BUILD_TIMESTAMP__ : 'dev';
  logger.info(`Extension activated — built ${buildStamp}`);

  const configFiles = vscodeConfigLoader(context.extensionUri, logger);
  const startedRestricted = vscode.workspace.isTrusted === false;
  let parseRules: CompiledParseRules = [];
  const loadParseRules = async () => {
    const loaded = await configFiles.loadParseRules();
    if (!loaded) return;
    parseRules = loaded.rules;
    getSession().parseRulesLabel = loaded.label;
  };
  await loadParseRules().catch(err => logger.error('load parse rules at activation', err));

  const projectLogger = Logger.create(outputChannel, 'Project');
  let droppedProjectsReported = false;
  const reportDroppedProjects = ({ dropped, droppedViews = 0, issuePaths }: ProjectStoreDropReport): void => {
    if (dropped <= 0 && droppedViews <= 0) return;
    if (droppedProjectsReported) {
      projectLogger.debug(
        `Project store validation — dropped=${dropped} views=${droppedViews} fields=${issuePaths.join(', ') || 'unknown'} (already reported this session)`,
      );
      return;
    }
    droppedProjectsReported = true;
    const skipped = [
      dropped > 0 ? `${dropped} saved ${dropped === 1 ? 'project' : 'projects'}` : '',
      droppedViews > 0 ? `${droppedViews} saved ${droppedViews === 1 ? 'view' : 'views'}` : '',
    ].filter(Boolean).join(' and ');
    notifyWarning(
      projectLogger,
      'Project store validation',
      `Data Lineage: ${skipped} could not be read and ${dropped + droppedViews === 1 ? 'was' : 'were'} skipped — ${OUTPUT_POINTER}.`,
      { droppedProjects: dropped, droppedViews, invalidFields: issuePaths.length > 0 ? issuePaths : 'unknown' },
    );
  };

  const persistence: Pick<HandlerPorts, 'store' | 'migrate' | 'parseRules'> = {
    parseRules: () => parseRules,
    store: {
      load: () => migrateProjectStore(context.globalState.get(PROJECT_STORE_KEY), reportDroppedProjects),
      save: async (store) => { await context.globalState.update(PROJECT_STORE_KEY, store); },
    },
    migrate: async () => {
      if (context.globalState.get(PROJECT_STORE_KEY) !== undefined) return;
      projectLogger.info('No project store found, triggering migration');
      await migrateFromWorkspaceState(context, PROJECT_STORE_KEY, outputChannel, reportDroppedProjects);
    },
  };
  const runStoreLogger = Logger.create(outputChannel, 'AI');
  const traceWriter = new AiTraceWriter(fileTraceSink, (error, firstFailure) => {
    const message = `trace writer failed: ${error instanceof Error ? error.name : 'Error'}`;
    if (firstFailure) runStoreLogger.warn(message);
    else runStoreLogger.debug(message);
  });
  activeTraceWriter = traceWriter;

  const readAiEnabled = () => normalizeSetting(
    'ai.enabled', vscode.workspace.getConfiguration('dataLineageViz').get('ai.enabled'),
  ) === true;
  const aiEnabled = readAiEnabled();

  const aiToolHost = {
    getStoredRun: (bookmarkId: string) => readStoredRun(context.globalState, bookmarkId, runStoreLogger),
    analysisConfig: () => {
      const { analysis, maxNodes } = buildExtensionConfig(vscode.workspace.getConfiguration('dataLineageViz'));
      return { analysis, maxNodes };
    },
  };

  let lineageRuntime: LineageRuntime | undefined;
  let chat: ChatController | undefined;
  let lmCatalog: readonly LmModelInfo[] | undefined;
  let lmLoads = 0;
  const movedDown = new MovedDownModels(context.globalState, runStoreLogger);
  /**
   * Re-reads the live language models, then re-sends the composer state, again when a slow provider
   * answers late. The latest load wins; the catalog in use serves until then.
   */
  const reloadLmCatalog = (): void => {
    if (!chat) return;
    const load = ++lmLoads;
    if (readAiProviderMode() === 'api-key') {
      lmCatalog = undefined;
      chat.refresh();
      return;
    }
    const failed = (error: unknown) => runStoreLogger.error('Load VS Code language models', error);
    const serve = async (catalog: readonly LmModelInfo[]) => {
      if (load !== lmLoads) return;
      lmCatalog = catalog;
      chat?.refresh();
      if (catalog.some(({ vendor }) => vendor === 'copilot') && await movedDown.renew()) reloadLmCatalog();
    };
    loadLmCatalog(runStoreLogger, undefined, movedDown.ids(), (late) => { serve(late).catch(failed); })
      .then(serve)
      .catch(failed);
  };

  try {
    if (aiEnabled) {
      const aiLogger = Logger.create(outputChannel, 'AI');
      const lanes = [vscodeLmLane(() => lmCatalog)];
      lineageRuntime = new LineageRuntime({
        environment: 'node',
        security: runtimeSecurityFromEnvironment(() => process.env),
        getSession,
        createRegistry: (model, signal, turn) => {
          const preview = getActivePreview();
          return buildAiToolRegistry(getSession, outputChannel, () => preview, {
            ...aiToolHost, model, signal, turn, budget: model.budget, authorName: model.identity.name,
          });
        },
        logger: aiLogger,
        traceWriter,
        capturePreviewClear: () => {
          const preview = getActivePreview();
          return preview && (() => preview.clear(aiLogger));
        },
      });
      const controller = new ChatController({
        runtime: lineageRuntime,
        getSession,
        modelSources: () => {
          const cfg = vscode.workspace.getConfiguration('dataLineageViz.ai');
          return {
            provider: readAiProviderMode(),
            environment: 'node' as const,
            models: cfg.get('models'),
            secrets: context.secrets,
            keyedFetch: modelFetch,
            lanes,
          };
        },
        picks: new ModelPickStore(context.globalState, LAST_MODEL_KEY, (error) => aiLogger.error('Chat last model pick', error)),
        turnSettings: () => readTurnSettings(vscode.workspace.getConfiguration('dataLineageViz')),
        settingName: vscodeSettingName,
        runModelCommand: (command) => vscode.commands.executeCommand(MODEL_COMMAND_IDS[command]!),
        logger: aiLogger,
        notifier: vscodeNotifier,
        diagnostics: { location: `Output › ${OUTPUT_CHANNEL_NAME}`, pointer: OUTPUT_POINTER },
        traceWriter,
      });
      chat = controller;
      // Disposal supersedes an open load and, without `chat`, no new one starts.
      const dispose = () => { lmLoads++; chat = undefined; controller.dispose(); };
      context.subscriptions.push({ dispose }, onLmModelsChanged(reloadLmCatalog));
      reloadLmCatalog();
    } else {
      logger.info('AI surface disabled — dataLineageViz.ai.enabled is false; the AI runtime was not loaded.');
    }
  } catch (err) {
    lineageRuntime = undefined;
    const detail = errorMessage(err);
    notifyWarning(
      logger,
      'Initialise AI surface',
      `Data Lineage: the AI assistant could not start (${detail}). `
      + 'Lineage visualisation, parsing and the graph are unaffected.',
      { aiEnabled: String(aiEnabled) },
    );
  }

  context.subscriptions.push(...registerCommands(
    context,
    getSession,
    outputChannel,
    (ctx, title, demo, replace) => {
      return openPanel(
        ctx,
        title,
        getSession,
        outputChannel,
        persistence,
        demo,
        replace,
        chat,
      );
    },
    (ctx) => buildDebugDump(ctx, getSession),
    traceWriter,
    () => parseRules,
  ));

  const loadAiOutputTemplates = async () => {
    getSession().templateSet = await configFiles.loadAiOutputTemplates().catch(err => {
      logger.warn('AI output templates failed to load — using empty defaults');
      logger.debug(`AI output templates failed to load — ${errorMessage(err)}`);
      return EMPTY_TEMPLATE_SET;
    });
  };
  await loadAiOutputTemplates();

  if (startedRestricted) {
    const reloadOnTrust = async () => {
      clearOnceToasts(vscodeNotifier);
      await loadParseRules().catch(err => logger.error('reload parse rules on trust grant', err));
      await loadAiOutputTemplates();
    };
    // Trust may have been granted during the initial file reads.
    if (vscode.workspace.isTrusted) await reloadOnTrust();
    else context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(reloadOnTrust));
  }

  // The shared catalog says how each of its settings applies; the rest are this host's own.
  const shared = settingGroups(
    new Set(SHARED_SETTING_GROUPS.flatMap((group) => group.settings.map(({ key }) => key))),
    { 'externalRefs.enabled': { label: 'External reference detection' } },
  ).flatMap((group) => group.settings);
  const applying = (how: 'reload' | 'refresh') => shared
    .filter((setting) => setting.appliesBy === how)
    .map(({ key, label }) => ({ key: `dataLineageViz.${key}`, label }));
  const RELOAD_KEYS = [
    { key: 'dataLineageViz.parseRulesFile', label: 'Parse rules file' },
    { key: 'dataLineageViz.dmvQueriesFile', label: 'DMV queries file' },
    { key: 'dataLineageViz.excludePatterns', label: 'Exclusion patterns' },
    ...applying('reload'),
  ];
  const DISPLAY_KEYS = applying('refresh').map(({ key }) => key);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('dataLineageViz')) return;
      clearOnceToasts(vscodeNotifier);

      if (e.affectsConfiguration('dataLineageViz.ai.enabled')) {
        const nowEnabled = readAiEnabled();
        const msg = `AI features ${nowEnabled ? 'enabled' : 'disabled'}. Reload the window to apply.`;
        logger.info(`Config changed — dataLineageViz.ai.enabled=${nowEnabled}`);
        logger.debug(`Config changed — notification="${msg}"`);
        // Not awaited: the toast stays pending until the user acts, and other reactions must not
        // wait.
        void vscode.window.showInformationMessage(msg, 'Reload Window').then((pick) => {
          if (pick === 'Reload Window') void vscode.commands.executeCommand('workbench.action.reloadWindow');
        });
      }

      if (e.affectsConfiguration('dataLineageViz.ai.provider')) {
        reloadLmCatalog();
      } else if (e.affectsConfiguration('dataLineageViz.ai.models')) {
        chat?.refresh();
      }

      if (e.affectsConfiguration('dataLineageViz.ai.outputTemplateFile')) await loadAiOutputTemplates();

      if (e.affectsConfiguration('dataLineageViz.parseRulesFile')) {
        await loadParseRules().catch(err => logger.error('reload parse rules on setting change', err));
      }

      for (const { key, label } of RELOAD_KEYS) {
        if (e.affectsConfiguration(key)) {
          const msg = `${label} changed. Reload your data source to apply.`;
          logger.info(`Config changed — ${key}`);
          logger.debug(`Config changed — notification="${msg}"`);
          void vscode.window.showInformationMessage(msg, 'Reload').then((pick) => {
            if (pick !== 'Reload') return;
            const panel = getActivePanel();
            if (panel) {
              panel.reveal();
              void postToWebview(panel, { type: 'reload-source' }, logger);
            } else {
              void vscode.commands.executeCommand('dataLineageViz.open');
            }
          });
          break;
        }
      }

      if (DISPLAY_KEYS.some(k => e.affectsConfiguration(k))) {
        const panel = getActivePanel();
        if (panel) {
          const config = buildExtensionConfig(vscode.workspace.getConfiguration('dataLineageViz'));
          void postToWebview(panel, { type: 'rebuild-config', config }, logger);
          logger.debug('Display settings changed — pushed rebuild-config to panel');
        }
      }
    })
  );

  return {
    getSession,
    getActivePanel,
    lineageRuntime,
  };
}

/**
 * Awaits the AI trace writer's final flush, which a subscription cannot do: VS Code does not await
 * disposal. Other disposables live on `context.subscriptions`; panel resources are released by each
 * panel's own `onDidDispose`.
 */
export async function deactivate(): Promise<void> {
  const traceWriter = activeTraceWriter;
  activeTraceWriter = undefined;
  await traceWriter?.close();
}

export default { activateRuntime, deactivate };
