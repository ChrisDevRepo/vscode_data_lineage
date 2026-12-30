import * as vscode from 'vscode';
import * as path from 'path';
import { type AiSession } from '../ai/session/session';
import { getActivePanel, getActivePreview } from './panelProvider';
import { postToWebview } from './bridgeHost';
import { Logger } from '../utils/log';
import { notifyError, notifyWarning, notifyInfo } from './notices';
import { searchCatalog } from '../utils/modelSearch';
import { buildExtensionConfig } from '../configCore';
import { loadDacpacModel } from '../bridge/connectors/dacpac';
import type { CompiledParseRules } from '../engine/sqlBodyParser';
import { bindModelToSession } from '../bridge/bindModel';
import type { AiTraceWriter } from '../ai/observability/aiTraceWriter';
import { registerConnectionCommands } from './connectionCommands';
import { loadDmvQueries } from './dbHost';
import { registerAiModelCommands } from './aiModelCommands';
import { errorMessage } from '../utils/errorMessage';
import { vscodeSettingName } from './settingName';
import { OUTPUT_POINTER } from './outputChannel';

const SM_DUMP_SCHEME = 'data-lineage-sm-dump';

/** Registers all user-facing and internal commands; returns their disposables. */
export function registerCommands(
  context: vscode.ExtensionContext,
  getSession: () => AiSession,
  outputChannel: vscode.LogOutputChannel,
  openPanel: (context: vscode.ExtensionContext, title: string, loadDemo?: boolean, replace?: boolean) => void,
  buildDebugDump: (context: vscode.ExtensionContext) => string,
  traceWriter: AiTraceWriter,
  parseRules: () => CompiledParseRules,
): vscode.Disposable[] {
  const configLogger = Logger.create(outputChannel, 'Config');
  const aiLogger = Logger.create(outputChannel, 'AI');
  const smDumps = new Map<string, string>();

  return [
    vscode.workspace.registerTextDocumentContentProvider(SM_DUMP_SCHEME, {
      provideTextDocumentContent: (uri) => smDumps.get(uri.toString()) ?? '',
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === SM_DUMP_SCHEME) smDumps.delete(doc.uri.toString());
    }),
    { dispose: () => smDumps.clear() },
    ...registerConnectionCommands(context, outputChannel, () => loadDmvQueries(outputChannel, context.extensionUri)),
    ...registerAiModelCommands(context, aiLogger),
    vscode.commands.registerCommand('dataLineageViz.open', (arg?: { replace?: boolean }) => openPanel(context, 'Data Lineage Viz', false, arg?.replace === true)),
    vscode.commands.registerCommand('dataLineageViz.openDemo', () => openPanel(context, 'Data Lineage Viz', true)),

    /**
     * Pushes fresh settings to the active panel without reloading data or resetting filters. Does
     * not exit trace, analysis or AI preview modes. The column store is kept: a settings push
     * leaves the session model unchanged.
     */
    vscode.commands.registerCommand('dataLineageViz.refresh', () => {
      const panel = getActivePanel();
      if (!panel) {
        notifyInfo(configLogger, 'Refresh', 'Open a Data Lineage view first.', { command: 'dataLineageViz.refresh' });
        return;
      }
      const config = buildExtensionConfig(vscode.workspace.getConfiguration('dataLineageViz'));
      void postToWebview(panel, { type: 'rebuild-config', config }, configLogger);
      configLogger.debug('dataLineageViz.refresh — pushed rebuild-config');
    }),

    vscode.commands.registerCommand('dataLineageViz.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', 'dataLineageViz')
    ),

    vscode.commands.registerCommand('dataLineageViz.copyDebugInfo', async () => {
      try {
        const dump = buildDebugDump(context);
        await vscode.env.clipboard.writeText(dump);
        configLogger.info('Copy debug info — copied to clipboard');
      } catch (err) {
        notifyError(configLogger, 'Copy debug info', 'Data Lineage: Failed to copy debug info.', err, { command: 'dataLineageViz.copyDebugInfo' });
      }
    }),

    vscode.commands.registerCommand('dataLineageViz.enableAiTraceLogging', async () => {
      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      if (!workspaceFolder || !vscode.workspace.isTrusted) {
        notifyWarning(
          configLogger,
          'Enable AI trace logging',
          workspaceFolder
            ? 'Data Lineage: AI trace logging is disabled in Restricted Mode.'
            : 'Data Lineage: Open a workspace folder before enabling AI trace logging.',
          { command: 'dataLineageViz.enableAiTraceLogging' },
        );
        return undefined;
      }

      const traceRoot = vscode.Uri.joinPath(workspaceFolder.uri, 'tmp').fsPath;
      try {
        const tracePath = await traceWriter.enable(traceRoot, { origin: 'extension-host' });
        configLogger.info('AI trace logging enabled for this session');
        configLogger.debug(`AI trace logging writes to ${tracePath}`);
        vscode.window.setStatusBarMessage(`AI trace logging enabled. Writing to ${tracePath}`, 5000);
        return tracePath;
      } catch (err) {
        notifyError(
          configLogger,
          'Enable AI trace logging',
          'Data Lineage: Failed to enable AI trace logging.',
          err,
          { command: 'dataLineageViz.enableAiTraceLogging', traceRoot },
        );
        return undefined;
      }
    }),

    /**
     * Opens the AI state machine state as JSON in a read-only tab titled
     * `sm-dump-<timestamp>.json`, for debugging AI failures.
     * Returns the state, or `undefined` when there is no state machine or the open failed.
     */
    vscode.commands.registerCommand('dataLineageViz.dumpSmState', async () => {
      const sess = getSession();
      const sm = sess.stateMachine;
      if (!sm) {
        notifyWarning(
          aiLogger,
          'Dump SM state',
          'Data Lineage: No active state machine to dump.',
          { command: 'dataLineageViz.dumpSmState', hasPresentation: sess.presentationArtifact !== null },
        );
        return;
      }
      let key: string | undefined;
      try {
        const state = sm.toJSON();
        const content = JSON.stringify(state, null, 2);
        const base = `sm-dump-${smDumpStamp(new Date())}`;
        let uri = vscode.Uri.from({ scheme: SM_DUMP_SCHEME, path: `${base}.json` });
        for (let suffix = 2; smDumps.has(uri.toString()); suffix++) {
          uri = vscode.Uri.from({ scheme: SM_DUMP_SCHEME, path: `${base}-${suffix}.json` });
        }
        key = uri.toString();
        smDumps.set(key, content);
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: false });
        return state;
      } catch (err) {
        if (key) smDumps.delete(key);
        notifyError(aiLogger, 'Dump SM state', 'Data Lineage: Failed to dump SM state.', err, { command: 'dataLineageViz.dumpSmState' });
      }
    }),

    vscode.commands.registerCommand('dataLineageViz.createParseRules', () =>
      createYamlScaffold(context, configLogger, 'parseRules.yaml', 'defaultParseRules.yaml', 'parseRulesFile')
    ),
    vscode.commands.registerCommand('dataLineageViz.createDmvQueries', () =>
      createYamlScaffold(context, configLogger, 'dmvQueries.yaml', 'dmvQueries.yaml', 'dmvQueriesFile')
    ),
    vscode.commands.registerCommand('dataLineageViz.createAiOutputTemplates', () =>
      createYamlScaffold(context, configLogger, 'aiOutputTemplates.yaml', 'aiOutputTemplates.yaml', 'ai.outputTemplateFile')
    ),

    vscode.commands.registerCommand('dataLineageViz.aiCreateView', async () => {
      const sess = getSession();
      const panel = getActivePreview();
      if (sess.presentationArtifact && panel) {
        const preview = sess.presentationArtifact;
        panel.reveal();
        const rendered = await panel.send({
          type: 'ai-view-preview',
          name: preview.name,
          nodeIds: [...preview.nodeIds],
          aiMetadata: preview.aiMetadata,
        }, aiLogger).catch(() => false);
        if (!rendered) notifyWarning(aiLogger, 'AI create view', 'Could not render the AI preview.', {
          command: 'dataLineageViz.aiCreateView',
        });
        return;
      }
      notifyInfo(aiLogger, 'AI create view', 'No validated AI lineage preview is available for this session.', {
        command: 'dataLineageViz.aiCreateView',
        hasResultGraph: sess.resultGraph !== null,
        hasPresentationArtifact: sess.presentationArtifact !== null,
        hasPanel: panel !== undefined,
      });
    }),

    /** Launches a Quick Pick search interface for all SQL objects in the current model. */
    vscode.commands.registerCommand('dataLineageViz.searchObjects', async () => {
      const sess = getSession();
      if (!sess.model) {
        notifyWarning(configLogger, 'Search objects', 'Open a .dacpac file or connect to a database first.', { command: 'dataLineageViz.searchObjects' });
        return;
      }
      const model = sess.model;
      const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { nodeId: string }>();
      qp.placeholder = 'Search tables, views, procedures, functions…';
      qp.matchOnDescription = true;
      qp.matchOnDetail = false;

      qp.onDidChangeValue(value => {
        if (!value.trim()) { qp.items = []; return; }
        const results = searchCatalog(model.nodes, value, 20);
        qp.items = results.map(n => ({
          label:       n.name,
          description: n.id,
          detail:      n.type,
          nodeId:      n.id,
        }));
      });

      qp.onDidAccept(() => {
        const picked = qp.selectedItems[0];
        if (!picked) return;
        qp.hide();
        const panel = getActivePanel();
        if (!panel) {
          notifyWarning(configLogger, 'Search objects', 'Open the Data Lineage view to focus an object.', { command: 'dataLineageViz.searchObjects' });
          return;
        }
        panel.reveal();
        void postToWebview(panel, { type: 'focus-object', nodeId: picked.nodeId }, configLogger);
      });

      qp.onDidHide(() => qp.dispose());
      qp.show();
    }),

    /**
     * Forces a .dacpac load into the active session through the webview bridge path, so the session
     * matches a wizard load. Renders into an already-open panel only.
     */
    vscode.commands.registerCommand('dataLineageViz.openExternalProject', async (uri: vscode.Uri) => {
      configLogger.debug(`Forcing project load from: ${uri.fsPath}`);
      try {
        const config = buildExtensionConfig(vscode.workspace.getConfiguration('dataLineageViz'));
        const parseLogger = Logger.create(outputChannel, 'Parse');
        const model = await loadDacpacModel(parseRules(), () => vscode.workspace.fs.readFile(uri), {
          externalRefsEnabled: config.externalRefs.enabled,
          maxNodes: config.maxNodes,
          logger: parseLogger,
          report: notifyError.bind(undefined, parseLogger),
          settingName: vscodeSettingName,
        });
        if (!model) return;
        const sess = getSession();
        bindModelToSession(sess, model, { isDb: false, sourceLabel: 'dacpac' }, parseLogger);
        void vscode.commands.executeCommand('setContext', 'dataLineageViz.modelLoaded', true);
        sess.projectName = path.basename(uri.fsPath, '.dacpac');

        const panel = getActivePanel();
        if (panel) {
          void postToWebview(panel, { type: 'model-loaded', model, config, sourceName: sess.projectName, autoVisualize: true }, configLogger);
        }

        configLogger.info(`Model forced: ${model.nodes.length} nodes, ${model.edges.length} edges`);
        configLogger.debug(`Model forced for project: ${sess.projectName}`);
      } catch (err) {
        const msg = errorMessage(err);
        notifyError(configLogger, 'Open external project', `Data Lineage: Failed to read file — ${msg}`, err, {
          command: 'dataLineageViz.openExternalProject',
          path: uri.fsPath,
        });
      }
    }),
  ];
}

/** UTC `YYYY-MM-DDTHH-mm-ss-SSSZ`, matching `fileTraceSink`'s filename stamp. */
function smDumpStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

/** Local `YYYYMMDD-HHmmss`, the stamp of a backup file name. */
function backupStamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Creates a YAML configuration file in the workspace root from a template in the extension assets.
 * An existing file that differs from the template is renamed to `<name>.<YYYYMMDD-HHmmss>.bak`,
 * never overwritten; one equal to the template is only opened. Unsaved edits in an open editor on
 * the old file are saved first, because the editor would otherwise keep them for the old path and
 * a later save would overwrite the new file.
 */
async function createYamlScaffold(
  context: vscode.ExtensionContext, logger: Logger, fileName: string, sourceAsset: string, settingName: string
): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder || !vscode.workspace.isTrusted) {
    const message = folder
      ? 'Creating YAML files is disabled in Restricted Mode.'
      : 'Open a workspace folder first.';
    notifyWarning(logger, 'Create YAML scaffold', message, { fileName, settingName });
    return;
  }

  const targetUri = vscode.Uri.joinPath(folder.uri, fileName);

  let backupName: string | undefined;
  let failure = `Data Lineage: Failed to create ${fileName} — ${OUTPUT_POINTER}.`;
  try {
    const sourceData = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, 'assets', sourceAsset));
    const exists = await vscode.workspace.fs.stat(targetUri).then(() => true, (err: unknown) => {
      if (err instanceof vscode.FileSystemError && err.code === 'FileNotFound') return false;
      throw err;
    });
    if (exists) {
      if (Buffer.from(await vscode.workspace.fs.readFile(targetUri)).equals(sourceData)) {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(targetUri));
        return;
      }
      const dirty = vscode.workspace.textDocuments.find((doc) => doc.isDirty && doc.uri.fsPath === targetUri.fsPath);
      if (dirty && !(await dirty.save())) throw new Error(`Unsaved changes in ${fileName} could not be saved.`);
      backupName = `${fileName}.${backupStamp(new Date())}.bak`;
      await vscode.workspace.fs.rename(targetUri, vscode.Uri.joinPath(folder.uri, backupName), { overwrite: false });
    }

    try {
      await vscode.workspace.fs.writeFile(targetUri, sourceData);
    } catch (err) {
      if (backupName) {
        try {
          // A partial file may sit at the target, so the restore overwrites it.
          await vscode.workspace.fs.rename(vscode.Uri.joinPath(folder.uri, backupName), targetUri, { overwrite: true });
        } catch {
          failure = `Data Lineage: Failed to create ${fileName}, and the previous file could not be put back. It is saved as ${backupName}.`;
        }
      }
      throw err;
    }

    const doc = await vscode.workspace.openTextDocument(targetUri);
    await vscode.window.showTextDocument(doc);
    logger.info('Create YAML scaffold — created');
    logger.debug(`Created ${fileName} in the workspace root; setting dataLineageViz.${settingName}`);
    if (backupName) {
      vscode.window.setStatusBarMessage(`Created ${fileName}. Previous file saved as ${backupName}.`, 5000);
    } else {
      vscode.window.setStatusBarMessage(`Created ${fileName}. Set "dataLineageViz.${settingName}" to "${fileName}" to use it.`, 5000);
    }
  } catch (err) {
    notifyError(logger, 'Create YAML scaffold', failure, err, { fileName, sourceAsset, settingName });
    throw err;
  }
}
