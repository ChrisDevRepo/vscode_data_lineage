import * as vscode from 'vscode';
import * as path from 'path';
import { type AiSession } from '../ai/session/session';
import { Logger } from '../utils/log';
import { buildWebviewCsp } from '../utils/cspBuilder';
import { getNonce } from '../utils/getNonce';
import type { ProjectStore } from '../engine/projectStore';
import type { MainPanelToExtensionMsg } from '../engine/shared/bridgeContract';
import type { MessageHandlers } from '../bridge/dispatch';
import type { ChatController } from '../bridge/chatHandlers';
import type { DacpacFile, HandlerPorts, HandlerState } from '../bridge/host';
import { createLoadHandlers } from '../bridge/handlers/load';
import { createProjectHandlers } from '../bridge/handlers/projects';
import { createDetailHandlers } from '../bridge/handlers/detail';
import { createSettingsHandlers, formatDebugDump } from '../bridge/handlers/settings';
import { postToDetail, type VsCodeBridgeHost } from './bridgeHost';
import { vscodeNotifier } from './notices';
import {
  connectDatabase, connectionErrorHooks, createDmvQueryCache, loadDmvQueries,
} from './dbHost';
import { createDbEnv } from './connectionCommands';
import { connectionFailure, isTransientConnectionError, reportConnectionError } from './connectionErrors';

declare const __BUILD_TIMESTAMP__: string;

/**
 * Mutable holder of the session's untitled AI report document; a closed document is never reused.
 */
export interface ReportDocumentRef {
  document?: vscode.TextDocument;
}

/** Message handlers with their cleanup logic. */
export interface MessageHandlerBundle {
  /** Map of message types to their per-variant handler functions. */
  handlers: MessageHandlers<MainPanelToExtensionMsg>;
  /** Releases resources (e.g. database connections) when the panel is disposed. */
  cleanup: () => Promise<void>;
  /** Function to programmatically trigger the demo load when the panel is already active. */
  triggerDemoLoad: () => Promise<void>;
}

/**
 * Opens the AI report in one untitled markdown document and one preview beside the panel.
 *
 * The first call creates the document; later calls replace its text and reuse it while open, so
 * repeated clicks accumulate no documents or previews. The unsaved document stays for the user to
 * keep or save. An open preview follows its document, so the preview command runs only when no
 * report preview is the visible tab of a group; a hidden one is closed first (the command opens a
 * new preview whenever the group beside the active one has none). No HTML sanitizing runs: the
 * content lands in a text document that VS Code's markdown preview renders under its
 * `markdown.preview.security` policy. The preview command belongs to the built-in markdown
 * extension, which a user can disable; its absence is not a failed action, so the fallback shows
 * the document and warns.
 *
 * @param reportDocumentRef - Holder of the document, owned by the caller so one report document
 *   survives the handlers being re-created when the panel is reopened.
 */
function createReportOpener(reportDocumentRef: ReportDocumentRef, bridgeLogger: Logger): (content: string) => Promise<void> {
  let reportWrite: Promise<unknown> = Promise.resolve();
  /**
   * Puts `content` into the report document, one call at a time so a second click meets the
   * document the first created.
   */
  function writeReportDocument(content: string): Promise<vscode.TextDocument> {
    const written = reportWrite.then(() => putReportContent(content));
    reportWrite = written.catch(() => undefined);
    return written;
  }
  /** Replaces the report document's text, creating it when none is open or the edit is refused. */
  async function putReportContent(content: string): Promise<vscode.TextDocument> {
    const open = reportDocumentRef.document;
    if (open && !open.isClosed) {
      if (open.getText() === content) return open;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(open.uri, open.validateRange(new vscode.Range(0, 0, open.lineCount, 0)), content);
      if (await vscode.workspace.applyEdit(edit)) return open;
    }
    const created = await vscode.workspace.openTextDocument({ content, language: 'markdown' });
    reportDocumentRef.document = created;
    return created;
  }
  /**
   * The built-in markdown preview tabs titled for `doc`, across all editor groups.
   *
   * The built-in preview labels a tab `<prefix> <name>` (`Preview <name>`, `[Preview] <name>` when
   * locked, prefix localized), so the document name must be the whole last word. The webview tab
   * has no document URI; a different document whose name has a space before the same `Untitled-N`
   * text is the one case this cannot tell apart.
   */
  function reportPreviewTabs(doc: vscode.TextDocument): vscode.Tab[] {
    const name = path.basename(doc.uri.path);
    return vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.filter((tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('markdown.preview') && tab.label.endsWith(` ${name}`)));
  }
  /**
   * Leaves at most the visible report previews on screen; true when one is the visible tab of an
   * editor group.
   *
   * A hidden preview is closed even when another report preview is visible: the preview command
   * opens a new one whenever the group beside the active one has none, which would leave two. A
   * refused or failed close is logged and the command still runs.
   */
  async function settleReportPreviews(doc: vscode.TextDocument): Promise<boolean> {
    const previews = reportPreviewTabs(doc);
    for (const tab of previews.filter((candidate) => !candidate.isActive)) {
      const closed = await Promise.resolve(vscode.window.tabGroups.close(tab)).catch(() => false);
      if (!closed) {
        bridgeLogger.warn('A hidden report preview tab could not be closed');
        bridgeLogger.debug(`Hidden report preview tab "${tab.label}" could not be closed`);
      }
    }
    return previews.some((tab) => tab.isActive);
  }

  return async (content) => {
    const doc = await writeReportDocument(content);
    if (await settleReportPreviews(doc)) return;
    try {
      await vscode.commands.executeCommand('markdown.showPreviewToSide', doc.uri);
    } catch (err) {
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside });
      bridgeLogger.warn('Markdown preview unavailable — the report opened as a Markdown document');
      bridgeLogger.debug(`Markdown preview unavailable — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/**
 * Creates the IPC bridge between the Extension Host and the Webview: the handlers of every main
 * panel message, built over this host's ports.
 *
 * @param setDetailPanel - Told of the detail panel as it opens and closes, so the main panel's
 *   disposal closes it.
 * @param reportDocumentRef - Holder of the untitled AI report document, owned by the caller so one
 *   report document survives the handlers being re-created when the panel is reopened. Defaults to
 *   a private holder.
 * @returns The per-message-type handler map plus the panel-dispose cleanup.
 */
export function createMessageHandlers(
  host: VsCodeBridgeHost,
  context: vscode.ExtensionContext,
  getSession: () => AiSession,
  outputChannel: vscode.LogOutputChannel,
  loadProjectStore: (context: vscode.ExtensionContext) => ProjectStore,
  saveProjectStore: (context: vscode.ExtensionContext, store: ProjectStore) => Promise<void>,
  migrateFromWorkspaceState: (context: vscode.ExtensionContext) => Promise<void>,
  loadDemoFlag: boolean,
  setDetailPanel: (panel: vscode.WebviewPanel | undefined) => void,
  reportDocumentRef: ReportDocumentRef = {},
  chat?: ChatController,
): MessageHandlerBundle {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');
  const dmvQueries = createDmvQueryCache(() => loadDmvQueries(outputChannel, context.extensionUri));
  const dbEnv = createDbEnv(context.secrets, outputChannel, dmvQueries.get);

  const dacpacFile = (uri: vscode.Uri, readFrom = uri.toString()): DacpacFile => ({ path: uri.fsPath, read: () => host.readFile(readFrom) });

  const state: HandlerState = { current: undefined, cachedDacpac: null, lastConnectionInfo: undefined, detailPanel: undefined, lastDetailNode: null, getSession };
  const ports: HandlerPorts = {
    host,
    channel: outputChannel,
    notifier: vscodeNotifier,
    store: { load: () => loadProjectStore(context), save: (store) => saveProjectStore(context, store) },
    runMemory: context.globalState,
    migrate: () => migrateFromWorkspaceState(context),
    loadDemo: loadDemoFlag,
    chat,
    db: {
      connect: (...args) => connectDatabase(dbEnv, ...args),
      failure: connectionFailure,
      report: (failure, logger, { retry, grant }) => reportConnectionError(
        failure.error,
        failure.target,
        logger,
        { ...connectionErrorHooks(dbEnv, failure.target.connectionId, retry), ...(grant && { grant }) },
      ),
      isTransient: isTransientConnectionError,
      loadQueries: dmvQueries.reload,
    },
    dacpacs: {
      pick: async () => {
        const picked = await host.showOpenDialog({ filters: { 'DACPAC': ['dacpac'] }, title: 'Select a .dacpac file' });
        return picked ? dacpacFile(vscode.Uri.parse(picked), picked) : undefined;
      },
      file: (filePath) => dacpacFile(vscode.Uri.file(filePath)),
      demo: () => dacpacFile(vscode.Uri.joinPath(host.getExtensionUri(), 'assets', 'demo.dacpac')),
      isNotFound: (err) => err instanceof vscode.FileSystemError && err.code === 'FileNotFound',
    },
    openDetail: (title, onMessage, onClosed) => {
      const extensionUri = host.getExtensionUri();
      const panel = vscode.window.createWebviewPanel('dataLineageDetail', title, vscode.ViewColumn.Beside, {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist'), vscode.Uri.joinPath(extensionUri, 'images')],
      });
      panel.webview.html = getDetailWebviewHtml(panel.webview, extensionUri);
      panel.onDidDispose(() => {
        setDetailPanel(undefined);
        onClosed();
      });
      setDetailPanel(panel);
      panel.webview.onDidReceiveMessage(onMessage);
      return {
        setTitle: (text) => { panel.title = text; },
        reveal: () => panel.reveal(vscode.ViewColumn.Beside),
        dispose: () => panel.dispose(),
        post: (msg, logger) => postToDetail(panel, msg, logger),
      };
    },
    openReport: createReportOpener(reportDocumentRef, bridgeLogger),
    revealFile: (uri) => { host.executeCommand('revealFileInOS', vscode.Uri.parse(uri)); },
    openSettings: () => { host.executeCommand('workbench.action.openSettings', 'dataLineageViz'); },
    reload: () => { host.executeCommand('dataLineageViz.open', { replace: true }); },
    setModelLoaded: (loaded) => { void vscode.commands.executeCommand('setContext', 'dataLineageViz.modelLoaded', loaded); },
  };

  const settings = createSettingsHandlers(state, ports);
  const handlers: MessageHandlers<MainPanelToExtensionMsg> = {
    ...createLoadHandlers(state, ports),
    ...createProjectHandlers(state, ports),
    ...createDetailHandlers(state, ports, settings),
    ...settings,
  };

  return {
    handlers,
    cleanup: async () => {
      dmvQueries.dispose();
    },
    triggerDemoLoad: async () => handlers['load-demo']({ type: 'load-demo' }),
  };
}


/** Root HTML for the secondary Detail Webview: container, strict CSP and bootloader fallback. */
function getDetailWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const stylesUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "assets", "index.css"));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "assets", "index.js"));
  const nonce = getNonce();
  const csp = buildWebviewCsp({ nonce, cspSource: webview.cspSource });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <link rel="stylesheet" type="text/css" href="${stylesUri}">
  <title>Detail</title>
</head>
<body class="vscode-body">
  <div id="root">
    <div id="bootloader-fallback" style="display: none; padding: 2rem; color: var(--vscode-errorForeground); font-family: var(--vscode-font-family);">
      <h2>Detail UI Failed to Load</h2>
      <p>The extension's user interface encountered a fatal error during initialization.</p>
      <p>Please open the <b>Developer: Toggle Developer Tools</b> command from the Command Palette to view the exact error.</p>
    </div>
  </div>
  <script nonce="${nonce}">
    window.__DETAIL_MODE__ = true;
    setTimeout(() => {
      const fallback = document.getElementById('bootloader-fallback');
      if (fallback) fallback.style.display = 'block';
    }, 3000);
  </script>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

/**
 * Builds the GUI diagnostic snapshot "Copy Debug Info" puts on the clipboard: the host's version
 * and the extension's settings, around the host-free dump.
 */
export function buildDebugDump(context: vscode.ExtensionContext, getSession: () => AiSession): string {
  const version = (context.extension.packageJSON as { version: string }).version ?? 'unknown';
  const buildStamp = typeof __BUILD_TIMESTAMP__ !== 'undefined' ? __BUILD_TIMESTAMP__ : 'dev';
  return formatDebugDump({
    version,
    buildStamp,
    hostName: 'VS Code',
    hostVersion: vscode.version,
    settings: () => {
      const cfg = vscode.workspace.getConfiguration('dataLineageViz');
      const pkg = context.extension.packageJSON;
      const allSettings: Record<string, any> = {};
      const configSections = pkg.contributes?.configuration || [];
      for (const section of configSections) {
        for (const key of Object.keys(section.properties || {})) {
          const shortKey = key.replace('dataLineageViz.', '');
          if (shortKey === 'ai' || shortKey.startsWith('ai.')) continue;
          allSettings[shortKey] = cfg.get(shortKey);
        }
      }
      return allSettings;
    },
  }, getSession);
}
