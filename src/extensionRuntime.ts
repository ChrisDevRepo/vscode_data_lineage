import * as vscode from 'vscode';
import * as path from 'path';
import { getSession } from './ai/session/session';
import { registerCommands } from './commands';
import { openPanel, getActivePanel, PROJECT_STORE_KEY, buildDebugDump } from './panelProvider';
import { ChatController } from './bridge/chatHandlers';
import { ADD_AI_MODEL_COMMAND, MANAGE_AI_MODELS_COMMAND } from './host/aiModelCommands';
import { postToWebview } from './bridge/host';
import type { ChatToExtensionMsg } from './engine/shared/chatContract';
import { Logger, OUTPUT_CHANNEL_NAME, OUTPUT_POINTER } from './utils/log';
import { clearOnceToasts, notifyErrorOnce, notifyWarning, notifyWarningOnce } from './utils/notifications';
import { migrateProjectStore, type ProjectStore, type ProjectStoreDropReport } from './engine/projectStore';
import { type AiOutputSections, type AiOutputTemplates, type AiOutputTemplateSet, EMPTY_AI_TEMPLATES, EMPTY_AI_SECTIONS, AI_TEMPLATE_SCHEMA_VERSION } from './ai/session/types';
import { buildAiToolRegistry } from './ai/tools/toolProvider';
import { readStoredRun } from './ai/session/runStore';
import { LineageRuntime } from './ai/runtime/lineageRuntime';
import { parseAiProviderMode } from './ai/providers/modelEntries';
import { findLmModel, loadLmCatalog, onLmModelsChanged, type LmModelInfo } from './ai/providers/vscodeLmTransport';
import { AiTraceWriter } from './ai/observability/aiTraceWriter';
import { migrateFromWorkspaceState } from './utils/migration';
import { loadRules } from './engine/sqlBodyParser';
import { DEFAULT_AI_ENABLED, parseAiOutputTemplatesYaml, parseParseRulesYaml, readAiOutputSections, readDeclaredNumericSetting, REQUIRED_AI_TEMPLATE_KEYS } from './configCore';
import { applyOutputDefinitions, OUTPUT_DEFINITION_KEYS } from './ai/prompting/outputDefinitions';
import { resolveWorkspacePath, persistAbsolutePath } from './utils/paths';
import { ModelPickStore } from './bridge/modelPickStore';
import { buildExtensionConfig } from './bridge/messageHandlers';

declare const __BUILD_TIMESTAMP__: string;

/** globalState key of the model and thinking-level picks the user made in the chat panel. */
const LAST_MODEL_KEY = 'dataLineageViz.ai.lastModel';

/**
 * The command each chat model action runs; `workbench.action.chat.manage` is VS Code's "Manage
 * Language Models" editor.
 */
const MODEL_COMMAND_IDS: Record<Extract<ChatToExtensionMsg, { type: 'chat.modelCommand' }>['command'], string> = {
  add: ADD_AI_MODEL_COMMAND,
  manage: MANAGE_AI_MODELS_COMMAND,
  'manage-vscode': 'workbench.action.chat.manage',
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

  await loadParseRules(outputChannel, context.extensionUri).catch(err => {
    logger.error('load parse rules at activation', err);
  });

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

  const loadStore = (c: vscode.ExtensionContext): ProjectStore =>
    migrateProjectStore(c.globalState.get(PROJECT_STORE_KEY), reportDroppedProjects);
  const saveStore = async (c: vscode.ExtensionContext, s: ProjectStore) => { await c.globalState.update(PROJECT_STORE_KEY, s); };
  const traceWriter = new AiTraceWriter((error, firstFailure) => {
    const message = `[AI] trace writer failed: ${error instanceof Error ? error.name : 'Error'}`;
    if (firstFailure) logger.warn(message);
    else logger.debug(message);
  });
  activeTraceWriter = traceWriter;
  context.subscriptions.push({
    dispose: () => {
      void traceWriter.close();
    },
  });

  const aiEnabled = vscode.workspace
    .getConfiguration('dataLineageViz.ai')
    .get<boolean>('enabled', DEFAULT_AI_ENABLED);

  const runStoreLogger = Logger.create(outputChannel, 'AI');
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
  /** Re-reads the live language models, then re-sends the composer state; the latest load wins. */
  const reloadLmCatalog = (): void => {
    if (!chat) return;
    const load = ++lmLoads;
    const cfg = vscode.workspace.getConfiguration('dataLineageViz.ai');
    const provider = parseAiProviderMode(cfg.get('provider'));
    if (provider === 'api-key') {
      lmCatalog = [];
      chat.refresh();
      return;
    }
    loadLmCatalog(runStoreLogger)
      .then((catalog) => {
        if (load !== lmLoads) return;
        lmCatalog = catalog;
        chat?.refresh();
      })
      .catch((error: unknown) => runStoreLogger.error('Load VS Code language models', error));
  };

  try {
    if (aiEnabled) {
      const aiLogger = Logger.create(outputChannel, 'AI');
      lineageRuntime = new LineageRuntime({
        getSession,
        createRegistry: (model, signal, turn) =>
          buildAiToolRegistry(getSession, outputChannel, getActivePanel, { ...aiToolHost, model, signal, turn, budget: model.budget, authorName: model.identity.name }),
        logger: aiLogger,
        traceWriter,
        clearPreview: () => {
          const panel = getActivePanel();
          if (panel) void postToWebview(panel, { type: 'ai-view-clear' }, aiLogger);
        },
      });
      const controller = new ChatController({
        runtime: lineageRuntime,
        getSession,
        modelSources: () => {
          const cfg = vscode.workspace.getConfiguration('dataLineageViz.ai');
          return {
            provider: parseAiProviderMode(cfg.get('provider')),
            models: cfg.get('models'),
            secrets: context.secrets,
            lmModel: (id) => findLmModel(lmCatalog, id),
          };
        },
        lmCatalog: () => lmCatalog,
        picks: new ModelPickStore(context.globalState, LAST_MODEL_KEY, (error) => aiLogger.error('Chat last model pick', error)),
        turnSettings: () => {
          const cfg = vscode.workspace.getConfiguration('dataLineageViz');
          return {
            discoveryNodeCap: readDeclaredNumericSetting(cfg, 'ai.discoveryNodeCap'),
            discoveryTokenBudget: readDeclaredNumericSetting(cfg, 'ai.discoveryTokenBudget'),
            maxRounds: readDeclaredNumericSetting(cfg, 'ai.maxRounds'),
            maxTraceColumns: readDeclaredNumericSetting(cfg, 'ai.maxTraceColumns'),
          };
        },
        runModelCommand: (command) => vscode.commands.executeCommand(MODEL_COMMAND_IDS[command]),
        logger: aiLogger,
        showErrorMessage: (message) => vscode.window.showErrorMessage(message),
        showWarningMessage: (message) => vscode.window.showWarningMessage(message),
        traceWriter,
      });
      chat = controller;
      context.subscriptions.push({ dispose: () => controller.dispose() }, onLmModelsChanged(reloadLmCatalog));
      reloadLmCatalog();
    } else {
      logger.info('AI surface disabled — dataLineageViz.ai.enabled is false; the AI runtime was not loaded.');
    }
  } catch (err) {
    lineageRuntime = undefined;
    const detail = err instanceof Error ? err.message : String(err);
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
      Logger.create(outputChannel, 'Bridge').debug(`Command executed: openPanel (demo=${demo})`);
      return openPanel(
        ctx,
        title,
        getSession,
        outputChannel,
        loadStore,
        saveStore,
        async (c) => { await migrateFromWorkspaceState(c, PROJECT_STORE_KEY, outputChannel, reportDroppedProjects); },
        demo,
        replace,
        chat,
      );
    },
    (ctx) => buildDebugDump(ctx, getSession),
    traceWriter,
  ));

  const templateSet = await loadAiOutputTemplates(outputChannel, context.extensionUri).catch(err => {
    logger.warn('AI output templates failed to load — using empty defaults');
    logger.debug(`AI output templates failed to load — ${err instanceof Error ? err.message : String(err)}`);
    return { templates: { ...EMPTY_AI_TEMPLATES }, sections: EMPTY_AI_SECTIONS };
  });
  getSession().outputTemplates = templateSet.templates;
  getSession().outputSections = templateSet.sections;

  const configLogger = Logger.create(outputChannel, 'Config');
  const RELOAD_KEYS: Array<{ key: string; label: string }> = [
    { key: 'dataLineageViz.parseRulesFile', label: 'Parse rules file' },
    { key: 'dataLineageViz.dmvQueriesFile', label: 'DMV queries file' },
    { key: 'dataLineageViz.maxNodes', label: 'Max nodes' },
    { key: 'dataLineageViz.excludePatterns', label: 'Exclusion patterns' },
    { key: 'dataLineageViz.externalRefs.enabled', label: 'External reference detection' },
  ];

  const DISPLAY_KEYS = [
    'dataLineageViz.layout.direction',          'dataLineageViz.layout.rankSeparation',
    'dataLineageViz.layout.nodeSeparation',     'dataLineageViz.layout.edgeAnimation',
    'dataLineageViz.layout.highlightAnimation', 'dataLineageViz.layout.minimapEnabled',
    'dataLineageViz.layout.edgeStyle',          'dataLineageViz.renderLimit',
    'dataLineageViz.overview.enabled',
    'dataLineageViz.overview.threshold',        'dataLineageViz.overview.schemaDoubleClickBehavior',
    'dataLineageViz.trace.defaultUpstreamLevels', 'dataLineageViz.trace.defaultDownstreamLevels',
    'dataLineageViz.analysis.hubMinDegree',     'dataLineageViz.analysis.islandMaxSize',
    'dataLineageViz.analysis.longestPathMinNodes',
  ];

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('dataLineageViz')) return;
      configLogger.debug('Settings changed — dataLineageViz.*');
      clearOnceToasts();

      if (e.affectsConfiguration('dataLineageViz.ai.enabled')) {
        const nowEnabled = vscode.workspace
          .getConfiguration('dataLineageViz.ai')
          .get<boolean>('enabled', DEFAULT_AI_ENABLED);
        const msg = `AI features ${nowEnabled ? 'enabled' : 'disabled'}. Reload the window to apply.`;
        configLogger.info(`Config changed — dataLineageViz.ai.enabled=${nowEnabled}; notification="${msg}"`);
        const pick = await vscode.window.showInformationMessage(msg, 'Reload Window');
        if (pick === 'Reload Window') {
          void vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
      }

      if (
        e.affectsConfiguration('dataLineageViz.ai.provider')
        || e.affectsConfiguration('dataLineageViz.ai.models')
      ) {
        chat?.refresh();
        if (e.affectsConfiguration('dataLineageViz.ai.provider')) reloadLmCatalog();
      }

      if (e.affectsConfiguration('dataLineageViz.ai.outputTemplateFile')) {
        const t = await loadAiOutputTemplates(outputChannel, context.extensionUri).catch(err => {
          configLogger.warn('AI output templates failed to load — using empty defaults');
          configLogger.debug(`AI output templates failed to load — ${err instanceof Error ? err.message : String(err)}`);
          return { templates: { ...EMPTY_AI_TEMPLATES }, sections: EMPTY_AI_SECTIONS };
        });
        getSession().outputTemplates = t.templates;
        getSession().outputSections = t.sections;
      }

      if (e.affectsConfiguration('dataLineageViz.parseRulesFile')) {
        await loadParseRules(outputChannel, context.extensionUri).catch(err => {
          configLogger.error('reload parse rules on setting change', err);
        });
      }

      for (const { key, label } of RELOAD_KEYS) {
        if (e.affectsConfiguration(key)) {
          const msg = `${label} changed. Reload your data source to apply.`;
          configLogger.info(`Config changed — notification="${msg}"`);
          const pick = await vscode.window.showInformationMessage(msg, 'Reload');
          if (pick === 'Reload') {
            const panel = getActivePanel();
            if (panel) {
              panel.reveal();
              void postToWebview(panel, { type: 'reload-source' }, configLogger);
            } else {
              void vscode.commands.executeCommand('dataLineageViz.open');
            }
          }
          break;
        }
      }

      if (DISPLAY_KEYS.some(k => e.affectsConfiguration(k))) {
        const panel = getActivePanel();
        if (panel) {
          const config = buildExtensionConfig(vscode.workspace.getConfiguration('dataLineageViz'));
          void postToWebview(panel, { type: 'rebuild-config', config }, configLogger);
          configLogger.debug('Display settings changed — pushed rebuild-config to panel');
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
 * Deactivation needs no cleanup: every disposable from {@link activateRuntime} (output channel,
 * commands, tree provider, config listener) is on
 * `context.subscriptions` and torn down by VS Code. Panel resources such as database connections
 * are released by each panel's own `onDidDispose`.
 */
export async function deactivate(): Promise<void> {
  const traceWriter = activeTraceWriter;
  activeTraceWriter = undefined;
  await traceWriter?.close();
}

export default { activateRuntime, deactivate };

/**
 * Loads AI Output Templates (structural instructions for summaries, section titles and badges) from
 * built-in assets and optional user overrides. Resolves to the validated, merged templates and the
 * section labels the capture recipes declare (a custom file's list replaces the built-in list of
 * the same recipe).
 */
async function loadAiOutputTemplates(
  outputChannel: vscode.LogOutputChannel,
  extensionUri: vscode.Uri,
): Promise<AiOutputTemplateSet> {
  const logger = Logger.create(outputChannel, 'Config');
  const builtIn: AiOutputTemplates = { ...EMPTY_AI_TEMPLATES };
  const builtInKeys: string[] = [];
  let sections: AiOutputSections = EMPTY_AI_SECTIONS;
  const result = (): AiOutputTemplateSet => ({ templates: builtIn, sections });

  const builtInUri = vscode.Uri.joinPath(extensionUri, 'assets', 'aiOutputTemplates.yaml');
  logger.debug(`Reading AI templates built-in: ${builtInUri.fsPath}`);
  try {
    const data = await vscode.workspace.fs.readFile(builtInUri);
    const parsed = parseAiOutputTemplatesYaml(new TextDecoder().decode(data));
    for (const key of REQUIRED_AI_TEMPLATE_KEYS) {
      const entry = parsed?.[key];
      if (entry?.instruction && typeof entry.instruction === 'string') {
        builtIn[key] = entry.instruction.trim();
        builtInKeys.push(key);
      } else {
        logger.debug(`Skipped AI template '${key}': built-in missing or non-string 'instruction' field`);
      }
    }
    sections = readAiOutputSections(parsed).sections;
    for (const key of applyOutputDefinitions(parsed.definitions)) {
      logger.debug(`Skipped AI definition '${key}': built-in key is not one of ${OUTPUT_DEFINITION_KEYS.join(', ')}`);
    }
  } catch (err) {
    notifyErrorOnce(
      logger,
      'Load built-in AI templates',
      'Data Lineage: failed to load built-in AI output templates — AI descriptions may be degraded. Check the Output channel for details.',
      err,
      { path: builtInUri.fsPath },
    );
  }

  const cfg = vscode.workspace.getConfiguration('dataLineageViz.ai');
  const customPath = cfg.get<string>('outputTemplateFile', '');
  if (!customPath) {
    logger.info(`Applied AI templates: ${builtInKeys.length} loaded from built-in, 0 overlaid`);
    return result();
  }

  const resolved = resolveWorkspacePath(customPath);
  if (!resolved) {
    notifyWarningOnce(
      logger,
      'Load custom AI output templates',
      `Data Lineage: Failed to load custom AI output templates from "${customPath}" — using built-in defaults.`,
      { reason: 'cannot resolve path', path: customPath, setting: 'ai.outputTemplateFile', fallback: 'built-in defaults' },
    );
    return result();
  }

  logger.debug(`Reading AI templates custom: ${resolved}`);
  const overlaid: string[] = [];
  try {
    const data = await vscode.workspace.fs.readFile(vscode.Uri.file(resolved));
    const parsed = parseAiOutputTemplatesYaml(new TextDecoder().decode(data));
    const customVersion = parsed.schemaVersion;
    if (customVersion !== AI_TEMPLATE_SCHEMA_VERSION) {
      notifyWarningOnce(
        logger,
        'Load custom AI output templates',
        `Data Lineage: Custom AI output templates declare schemaVersion ${String(customVersion ?? 'missing')} but this ` +
        `release expects ${AI_TEMPLATE_SCHEMA_VERSION} — the template structure changed. Re-scaffold via ` +
        `"Data Lineage: Create AI Output Templates" and re-apply your edits; using built-in defaults until then.`,
        {
          customVersion: customVersion ?? null,
          expectedVersion: AI_TEMPLATE_SCHEMA_VERSION,
          path: resolved,
          setting: 'ai.outputTemplateFile',
          fallback: 'built-in defaults',
        },
      );
      return result();
    }
    if (parsed && typeof parsed === 'object') {
      const required = new Set<string>(REQUIRED_AI_TEMPLATE_KEYS);
      for (const key of Object.keys(parsed)) {
        // Structural metadata, not a template key.
        if (key === 'schemaVersion' || key === 'definitions') continue;
        if (!required.has(key)) {
          logger.warn(`Skipped AI template '${key}': unknown key — must be one of ${REQUIRED_AI_TEMPLATE_KEYS.join(', ')}`);
        }
      }
    }
    for (const key of REQUIRED_AI_TEMPLATE_KEYS) {
      const entry = parsed?.[key];
      if (entry?.instruction && typeof entry.instruction === 'string') {
        builtIn[key] = entry.instruction.trim();
        overlaid.push(key);
      } else if (entry !== undefined) {
        logger.warn(`Skipped AI template '${key}': missing or non-string 'instruction' field in custom YAML`);
      }
    }
    const custom = readAiOutputSections(parsed);
    for (const key of custom.rejected) {
      logger.warn(`Skipped AI template '${key}' sections: must be a non-empty list of section labels — keeping the built-in labels`);
    }
    sections = { ...sections, ...custom.sections };
    for (const key of applyOutputDefinitions(parsed.definitions)) {
      logger.warn(`Skipped AI definition '${key}': unknown key — must be one of ${OUTPUT_DEFINITION_KEYS.join(', ')}`);
    }
    await persistAbsolutePath('ai.outputTemplateFile', customPath, resolved);
    logger.info(`Applied AI templates: ${builtInKeys.length} loaded from built-in, ${overlaid.length} overlaid from custom (${overlaid.join(', ') || 'none'})`);
  } catch (err) {
    notifyWarningOnce(
      logger,
      'Load custom AI output templates',
      `Data Lineage: Failed to load custom AI output templates from "${customPath}" — using built-in defaults.`,
      { reason: err instanceof Error ? err.message : String(err), path: resolved, setting: 'ai.outputTemplateFile', fallback: 'built-in defaults' },
    );
  }

  return result();
}

/**
 * Loads and installs SQL parsing rules for DDL analysis from the built-in `defaultParseRules.yaml`,
 * overridable by a custom file set in settings.
 */
async function loadParseRules(
  outputChannel: vscode.LogOutputChannel,
  extensionUri: vscode.Uri,
): Promise<void> {
  const logger = Logger.create(outputChannel, 'Config');
  let config: ReturnType<typeof parseParseRulesYaml> | null = null;
  let source: 'built-in' | 'custom' = 'built-in';

  const builtInUri = vscode.Uri.joinPath(extensionUri, 'assets', 'defaultParseRules.yaml');
  logger.debug(`Reading parse rules built-in: ${builtInUri.fsPath}`);
  try {
    const data = await vscode.workspace.fs.readFile(builtInUri);
    config = parseParseRulesYaml(new TextDecoder().decode(data));
  } catch (err) {
    notifyErrorOnce(
      logger,
      'Load built-in parse rules',
      'Data Lineage: failed to load built-in parse rules — SQL lineage parsing may be degraded. Check the Output channel for details.',
      err,
      { path: builtInUri.fsPath },
    );
  }

  const builtIn = config ?? undefined;
  const cfg = vscode.workspace.getConfiguration('dataLineageViz');
  const customPath = cfg.get<string>('parseRulesFile', '');
  if (customPath) {
    const resolved = resolveWorkspacePath(customPath);
    if (resolved) {
      logger.debug(`Reading parse rules custom: ${resolved}`);
      try {
        const data = await vscode.workspace.fs.readFile(vscode.Uri.file(resolved));
        const parsed = parseParseRulesYaml(new TextDecoder().decode(data));
        if (parsed?.rules && Array.isArray(parsed.rules)) {
          config = parsed;
          source = 'custom';
          await persistAbsolutePath('parseRulesFile', customPath, resolved);
        } else {
          notifyWarningOnce(
            logger,
            'Load custom parse rules',
            `Custom parse rules invalid at "${resolved}" — using built-in defaults.`,
            { reason: 'missing or invalid rules array', path: resolved, setting: 'parseRulesFile', fallback: 'built-in defaults' },
          );
        }
      } catch (err) {
        notifyWarningOnce(
          logger,
          'Load custom parse rules',
          `Failed to load custom parse rules from "${resolved}" — using built-in defaults. Check Output channel for details.`,
          { reason: err instanceof Error ? err.message : String(err), path: resolved, setting: 'parseRulesFile', fallback: 'built-in defaults' },
        );
      }
    } else {
      logger.debug('Fallback parse rules custom → built-in: reason=cannot resolve path');
      logger.debug(`Fallback parse rules custom → built-in: path "${customPath}"`);
    }
  }

  if (!config) {
    logger.error('parse rule load', { code: 'no-config' });
    return;
  }

  const result = loadRules(config, source === 'custom' ? builtIn : undefined);
  const appliedFrom = result.usedDefaults && source === 'custom' ? 'built-in (fallback)' : source;
  const sess = getSession();
  if (result.usedDefaults) {
    sess.parseRulesLabel = 'built-in rules (fallback)';
  } else {
    sess.parseRulesLabel = source === 'custom' ? `custom (${path.basename(customPath)})` : 'built-in rules';
  }

  for (const err of result.errors) logger.debug(`Skipped parse rule: ${err}`);
  logger.info(`Applied parse rules: ${result.loaded} loaded from ${appliedFrom}, ${result.skipped.length} skipped`);
  if (result.skipped.length > 0 || result.usedDefaults) {
    notifyWarningOnce(
      logger,
      'Apply parse rules',
      result.loaded === 0
        ? 'Data Lineage: Parse rules config invalid — check Output channel.'
        : result.usedDefaults
          ? 'Data Lineage: the custom parse rules file has no valid rule — extraction uses the built-in rules. Check Output channel.'
          : `Data Lineage: ${result.skipped.length} parse rule(s) skipped as invalid — extraction runs with the remaining ${result.loaded}. Check Output channel.`,
      {
        source: appliedFrom,
        reason: result.loaded === 0 || result.usedDefaults ? 'no valid rules in config' : 'invalid rules skipped',
        skipped: result.skipped.length,
        loaded: result.loaded,
      },
    );
  }
}
