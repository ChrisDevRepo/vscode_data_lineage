import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { type AiSession } from '../ai/session/session';
import { Logger } from '../utils/log';
import { OUTPUT_POINTER } from './outputChannel';
import type { StoredConnectionInfo, UiToHostMsg } from '../engine/shared/bridgeContract';
import type { MessageHandlers } from '../bridge/dispatch';
import type { ChatController } from '../bridge/chatHandlers';
import type { DacpacFile, HandlerPorts, HandlerState } from '../bridge/host';
import { createLoadHandlers } from '../bridge/handlers/load';
import { createProjectHandlers } from '../bridge/handlers/projects';
import { createDetailHandlers } from '../bridge/handlers/detail';
import { createSettingsHandlers, formatDebugDump } from '../bridge/handlers/settings';
import { postToDetail, type VsCodeBridgeHost } from './bridgeHost';
import { webviewHtml } from './webviewHtml';
import { vscodeNotifier } from './notices';
import {
  connectDatabase, connectionErrorHooks, createDmvQueryCache, loadDmvQueries,
} from './dbHost';
import { errorMessage } from '../utils/errorMessage';
import { isRecord } from '../utils/isRecord';
import { createDbEnv } from './connectionCommands';
import { readBuiltInConnections } from './connectionStore';
import { connectionFailure, reportConnectionError } from './connectionErrors';
import { isTransientConnectionError } from '../engine/db/connectionErrorKind';
import { withReloadGuard, type ReloadGuard } from './reloadGuard';
import { vscodeSettingName } from './settingName';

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
  handlers: MessageHandlers<UiToHostMsg>;
  /** Releases resources (e.g. database connections) when the panel is disposed. */
  cleanup: () => Promise<void>;
  /** Function to programmatically trigger the demo load when the panel is already active. */
  triggerDemoLoad: () => Promise<void>;
}

/**
 * Opens the AI report in one untitled markdown document and one preview beside the panel. The
 * document is reused while open, so repeated clicks add no documents or previews, and an unsaved
 * document is kept for the user. Hidden report previews are closed before the preview command runs,
 * which would otherwise open a second one. No HTML sanitizing runs: VS Code's markdown preview
 * renders the text under its `markdown.preview.security` policy. A disabled built-in markdown
 * extension shows the document with a warning instead.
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
   * The built-in markdown preview tabs titled for `doc`, across all editor groups. The tab label is
   * `<prefix> <name>` with a localized prefix, and the webview tab has no document URI, so the name
   * suffix is the only link. A different document named `x Untitled-N` is the one case this cannot
   * tell apart.
   */
  function reportPreviewTabs(doc: vscode.TextDocument): vscode.Tab[] {
    const name = path.basename(doc.uri.path);
    return vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.filter((tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('markdown.preview') && tab.label.endsWith(` ${name}`)));
  }
  /**
   * Closes hidden report previews; true when one is the visible tab of an editor group. Hidden ones
   * are closed even beside a visible one, since the preview command would otherwise open a second.
   * A failed close is logged and the command still runs.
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
      bridgeLogger.debug(`Markdown preview unavailable — ${errorMessage(err)}`);
    }
  };
}

/**
 * Creates the IPC bridge between the Extension Host and the Webview: the handlers of every main
 * panel message, built over this host's ports.
 *
 * @param persistence - Where the project store lives and how an older one is moved into place.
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
  persistence: Pick<HandlerPorts, 'store' | 'migrate' | 'parseRules'>,
  loadDemoFlag: boolean,
  reloadGuard: ReloadGuard,
  reportDocumentRef: ReportDocumentRef = {},
  chat?: ChatController,
): MessageHandlerBundle {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');
  const lifetime = new AbortController();
  const dmvQueries = createDmvQueryCache(() => loadDmvQueries(outputChannel, context.extensionUri));
  const dbEnv = createDbEnv(context.secrets, outputChannel, dmvQueries.get);

  const dacpacFile = (uri: vscode.Uri, readFrom = uri.toString()): DacpacFile => ({ path: uri.fsPath, read: () => host.files.readFile(readFrom) });

  const state: HandlerState = { current: undefined, cachedDacpac: null, detailPanel: undefined, lastDetailNode: null, getSession };
  const ports: HandlerPorts = {
    host,
    channel: outputChannel,
    notifier: vscodeNotifier,
    ...persistence,
    loadDemo: loadDemoFlag,
    lifetime: lifetime.signal,
    chat,
    diagnosticsPointer: OUTPUT_POINTER,
    settingName: vscodeSettingName,
    db: {
      connect: (...args) => connectDatabase(dbEnv, ...args),
      report: (err, session, logger, { retry, grant, queryOperation }) => {
        const failure = connectionFailure(err, session);
        if (!failure) return undefined;
        // A retry reconnects the connection that failed, so a record stored by the retired mssql
        // extension is not asked to reconnect twice.
        const { connectionId, server, database } = failure.target;
        // A connection saved without a database was asked for one: the retry keeps that answer.
        const savedDatabase = connectionId && readBuiltInConnections().find((c) => c.id === connectionId)?.database;
        const typedDatabase = savedDatabase ? undefined : database;
        const failed: Partial<StoredConnectionInfo> | undefined = connectionId
          ? { provider: 'builtIn', connectionId, server, ...(typedDatabase && { database: typedDatabase }) }
          : undefined;
        const hostRetry = retry && failed
          ? (patch?: Partial<StoredConnectionInfo>) => retry({ ...failed, ...patch })
          : retry;
        return {
          message: reportConnectionError(
            failure.error,
            failure.target,
            logger,
            { ...connectionErrorHooks(outputChannel, failure.target.connectionId, hostRetry), ...(grant && { grant }), queryOperation },
          ).message,
          transient: isTransientConnectionError(failure.error),
        };
      },
      loadQueries: dmvQueries.reload,
    },
    dacpacs: {
      pick: async () => {
        const picked = await host.files.showOpenDialog({ filters: { 'DACPAC': ['dacpac'] }, title: 'Select a .dacpac file' });
        return picked ? dacpacFile(vscode.Uri.parse(picked), picked) : undefined;
      },
      file: (filePath) => dacpacFile(vscode.Uri.file(filePath)),
      demo: () => dacpacFile(vscode.Uri.joinPath(context.extensionUri, 'assets', 'demo.dacpac')),
      isNotFound: (err) => err instanceof vscode.FileSystemError && err.code === 'FileNotFound',
    },
    detail: {
      open: (title, onMessage, onClosed) => {
        const extensionUri = context.extensionUri;
        const panel = vscode.window.createWebviewPanel('dataLineageDetail', title, vscode.ViewColumn.Beside, {
          enableScripts: true,
          localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist'), vscode.Uri.joinPath(extensionUri, 'images')],
        });
        panel.webview.html = getDetailWebviewHtml(panel.webview, extensionUri);
        panel.onDidDispose(onClosed);
        panel.webview.onDidReceiveMessage(onMessage);
        return {
          setTitle: (text) => { panel.title = text; },
          reveal: () => panel.reveal(vscode.ViewColumn.Beside),
          dispose: () => panel.dispose(),
          post: (msg, logger) => postToDetail(panel, msg, logger),
        };
      },
    },
    report: { open: createReportOpener(reportDocumentRef, bridgeLogger) },
    panel: {
      openSettings: () => { vscode.commands.executeCommand('workbench.action.openSettings', 'dataLineageViz'); },
      reload: () => reloadGuard.reload(() => { vscode.commands.executeCommand('dataLineageViz.open', { replace: true }); }),
      canReload: reloadGuard.available,
      setModelLoaded: (loaded) => { void vscode.commands.executeCommand('setContext', 'dataLineageViz.modelLoaded', loaded); },
    },
  };

  const settings = createSettingsHandlers(state, ports);
  const handlers: MessageHandlers<UiToHostMsg> = {
    ...createLoadHandlers(state, ports),
    ...createProjectHandlers(state, ports),
    ...createDetailHandlers(state, ports, settings),
    ...withReloadGuard(settings, reloadGuard),
  };

  return {
    handlers,
    cleanup: async () => {
      lifetime.abort();
      state.cachedDacpac = null;
      try {
        state.detailPanel?.dispose();
      } finally {
        dmvQueries.dispose();
      }
    },
    triggerDemoLoad: async () => handlers['load-demo']({ type: 'load-demo' }),
  };
}


/** Root HTML for the secondary Detail Webview: container, strict CSP and bootloader fallback. */
function getDetailWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  return webviewHtml(webview, extensionUri, {
    title: 'Detail',
    failTitle: 'Detail UI Failed to Load',
    bodyAttrs: '',
    globals: 'window.__DETAIL_MODE__ = true;',
  });
}

/**
 * Builds the GUI diagnostic snapshot "Copy Debug Info" puts on the clipboard: the host's version
 * and the extension's settings, around the host-free dump.
 */
export function buildDebugDump(context: vscode.ExtensionContext, getSession: () => AiSession): string {
  const pkg: unknown = context.extension.packageJSON;
  const version = isRecord(pkg) && typeof pkg.version === 'string' ? pkg.version : 'unknown';
  const buildStamp = typeof __BUILD_TIMESTAMP__ !== 'undefined' ? __BUILD_TIMESTAMP__ : 'dev';
  return formatDebugDump({
    version,
    buildStamp,
    hostName: 'VS Code',
    hostVersion: vscode.version,
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    stateMachineDumpHint: 'use Data Lineage: Dump AI State Machine',
    settings: () => {
      const cfg = vscode.workspace.getConfiguration('dataLineageViz');
      const allSettings: Record<string, unknown> = {};
      const configSections: unknown = isRecord(pkg) && isRecord(pkg.contributes) ? pkg.contributes.configuration : undefined;
      for (const section of Array.isArray(configSections) ? configSections : []) {
        for (const key of isRecord(section) && isRecord(section.properties) ? Object.keys(section.properties) : []) {
          const shortKey = key.replace('dataLineageViz.', '');
          if (
            shortKey === 'ai' || shortKey.startsWith('ai.')
            || shortKey === 'database' || shortKey.startsWith('database.')
          ) continue;
          allSettings[shortKey] = cfg.get(shortKey);
        }
      }
      return allSettings;
    },
  }, getSession);
}
