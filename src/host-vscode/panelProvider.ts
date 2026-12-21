import * as vscode from 'vscode';
import { type AiSession } from '../ai/session/session';
import { Logger } from '../utils/log';
import { OUTPUT_POINTER } from './outputChannel';
import { notifyErrorOnce } from './notices';
import { webviewHtml } from './webviewHtml';
import { createBridgeHost, postToWebview, toResultPanel } from './bridgeHost';
import { createMessageHandlers, type ReportDocumentRef } from './handlers';
import { createReloadGuard } from './reloadGuard';
import { dispatch, routeUiMessage } from '../bridge/dispatch';
import type { ChatController } from '../bridge/chatHandlers';
import type { HandlerPorts } from '../bridge/host';
import {
  UiToHostMsgSchema,
} from '../engine/shared/bridgeContract';

let activePreview: ReturnType<typeof toResultPanel> | undefined;
let activePanel: vscode.WebviewPanel | undefined;
let replacingPanel: vscode.WebviewPanel | undefined;
let activeTriggerDemo: (() => Promise<void>) | undefined;
/**
 * Outlives every panel: handlers are re-created per panel, the AI report document is one per
 * session.
 */
const reportDocumentRef: ReportDocumentRef = {};
/** Outlives every panel: a reload replaces the panel that requested it. */
const reloadGuard = createReloadGuard();

/** The active lineage webview panel, or `undefined` when none is open. */
export function getActivePanel() { return activePanel; }

/** Captured at turn start so a panel replacement cannot redirect a pending preview. */
export function getActivePreview() { return activePreview; }

/**
 * Creates the primary lineage webview, or reveals the existing one. Initializes the IPC bridge,
 * injects HTML and scripts, and cleans panel-scoped state on disposal.
 *
 * @param loadDemo - Start the "AdventureWorks Demo" load on initialization.
 * @param replace - Close the active panel and open a new one (the webview reload); without it,
 *   a panel with a loaded graph is revealed and asked to go back.
 */
export function openPanel(
  context: vscode.ExtensionContext,
  title: string,
  getSession: () => AiSession,
  outputChannel: vscode.LogOutputChannel,
  persistence: Pick<HandlerPorts, 'store' | 'migrate' | 'parseRules'>,
  loadDemo = false,
  replace = false,
  chat?: ChatController,
) {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');

  if (activePanel) {
    if (replace) {
      const existing = activePanel;
      bridgeLogger.info('Reload requested — replacing the existing panel.');
      replacingPanel = existing;
      const disposed = new Promise<void>((resolve) => existing.onDidDispose(() => resolve()));
      existing.dispose();
      void disposed.then(() => openPanel(context, title, getSession, outputChannel, persistence, false, false, chat));
      return;
    }
    if (!loadDemo && getSession().graph) {
      bridgeLogger.info('Open Wizard invoked with a panel open — asking the view to go back.');
      activePanel.reveal();
      void postToWebview(activePanel, { type: 'request-back' }, bridgeLogger);
      return;
    }
    bridgeLogger.info('Revealing existing panel');
    activePanel.reveal();
    if (loadDemo && activeTriggerDemo) {
      bridgeLogger.info('Open Demo invoked on existing panel — loading demo data.');
      activeTriggerDemo().catch(err => bridgeLogger.error(`Failed to trigger demo on active panel`, err));
    } else if (loadDemo) {
      bridgeLogger.warn('Open Demo invoked on existing panel, but no trigger function was available.');
    }
    return;
  }

  bridgeLogger.info(`Creating new panel: "${title}"`);
  const panel = vscode.window.createWebviewPanel(
    'dataLineageViz', title, vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist'), vscode.Uri.joinPath(context.extensionUri, 'images')],
    }
  );

  activePanel = panel;
  const preview = toResultPanel(panel);
  activePreview = preview;
  panel.webview.html = getWebviewHtml(panel.webview, context.extensionUri, loadDemo, chat !== undefined);

  const host = createBridgeHost(panel, context, outputChannel);

  /** Disposables scoped to this panel instance, released when the panel closes. */
  const panelDisposables: vscode.Disposable[] = [];

  const chatView = chat?.attachView({ post: (msg) => { void postToWebview(panel, msg, bridgeLogger); } });

  const { handlers, cleanup, triggerDemoLoad } = createMessageHandlers(
    host,
    context,
    getSession,
    outputChannel,
    persistence,
    loadDemo,
    reloadGuard,
    reportDocumentRef,
    chat,
  );

  activeTriggerDemo = triggerDemoLoad;

  panel.onDidDispose(() => {
    bridgeLogger.info('Panel disposed');
    const isReplacing = replacingPanel === panel;
    if (isReplacing) replacingPanel = undefined;
    cleanup().catch(err => bridgeLogger.error('Panel cleanup', err));
    preview.dispose();
    activePreview = undefined;
    chatView?.dispose();
    activePanel = undefined;
    activeTriggerDemo = undefined;
    while (panelDisposables.length > 0) panelDisposables.pop()?.dispose();

    if (isReplacing) return;
    // Disposing the chat view above resets its exploration state; the rest of the session is
    // cleared here.
    const sess = getSession();
    sess.model = null;
    sess.graph = null;
    sess.modelConnectionInfo = undefined;
    sess.columnStore.clear();
    sess.clearDiscoveryTranscript();
    void vscode.commands.executeCommand('setContext', 'dataLineageViz.modelLoaded', false);
  });

  panel.webview.onDidReceiveMessage((rawMsg) => dispatch(
    UiToHostMsgSchema,
    'webview',
    rawMsg,
    bridgeLogger,
    (msg) => routeUiMessage(handlers, preview, msg),
    (err, msg) => notifyErrorOnce(
      bridgeLogger,
      `Handler '${msg.type}' threw unexpectedly`,
      `Data Lineage: The requested action failed — ${OUTPUT_POINTER}.`,
      err,
      { messageType: msg.type },
    ),
  ), undefined, panelDisposables);
}

/**
 * Generates the root HTML for the lineage webview. `aiChat` mirrors `dataLineageViz.ai.enabled` as
 * `window.AI_CHAT_ENABLED`: the webview keeps the chat collapsed and sends nothing when it is
 * false.
 */
function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, loadDemo: boolean, aiChat: boolean): string {
  const logoUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'images', 'logo.png'));
  return webviewHtml(webview, extensionUri, {
    title: 'Data Lineage Viz',
    failTitle: 'UI Failed to Load',
    bodyAttrs: loadDemo ? ' data-auto-visualize="true"' : '',
    globals: `window.LOGO_URI = "${logoUri}";\n    window.AI_CHAT_ENABLED = ${aiChat ? 'true' : 'false'};`,
  });
}
