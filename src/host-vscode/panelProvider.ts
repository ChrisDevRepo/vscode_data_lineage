import * as vscode from 'vscode';
import { type AiSession } from '../ai/session/session';
import { Logger, OUTPUT_POINTER } from '../utils/log';
import { notifyErrorOnce } from './notices';
import { getUri } from './getUri';
import { webviewHtml } from './webviewHtml';
import { createBridgeHost, postToWebview, toResultPanel } from './bridgeHost';
import { createMessageHandlers, type ReportDocumentRef } from './handlers';
import { createReloadGuard } from './reloadGuard';
import { dispatch } from '../bridge/dispatch';
import type { ChatController } from '../bridge/chatHandlers';
import type { HandlerPorts } from '../bridge/host';
import {
  MainPanelToExtensionMsgSchema,
  type MainPanelToExtensionMsg,
} from '../engine/shared/bridgeContract';

let activePreview: ReturnType<typeof toResultPanel>;
let activePanel: vscode.WebviewPanel | undefined;
let activeTriggerDemo: (() => Promise<void>) | undefined;
/**
 * Outlives every panel: handlers are re-created per panel, the AI report document is one per
 * session.
 */
const reportDocumentRef: ReportDocumentRef = {};
/** Outlives every panel too: a reload replaces the panel that asked for it. */
const reloadGuard = createReloadGuard();

/** Retrieves the currently active lineage webview panel, if one exists. */
export function getActivePanel() { return activePanel; }

/** Capture the channel at turn start so panel replacement cannot redirect a pending preview. */
export function getActivePreview() { return activePreview; }

/**
 * Creates, restores and manages the lifecycle of the primary Data Lineage Webview: reveals the
 * existing panel instead of opening a second, initializes the IPC bridge (BridgeHost), injects
 * HTML, scripts and styles, and cleans panel-scoped state on disposal.
 *
 * @param loadDemo - Start the "AdventureWorks Demo" load on initialization.
 * @param replace - Close a panel with a loaded graph and open a new one (the webview reload);
 *   without it, a loaded panel is revealed and asked to go back.
 */
export function openPanel(
  context: vscode.ExtensionContext,
  title: string,
  getSession: () => AiSession,
  outputChannel: vscode.LogOutputChannel,
  persistence: Pick<HandlerPorts, 'store' | 'migrate'>,
  loadDemo = false,
  replace = false,
  chat?: ChatController,
) {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');

  if (activePanel) {
    if (!loadDemo && getSession().graph) {
      if (replace) {
        const existing = activePanel;
        bridgeLogger.info('Reload requested — replacing the existing panel.');
        const disposed = new Promise<void>((resolve) => existing.onDidDispose(() => resolve()));
        existing.dispose();
        void disposed.then(() => openPanel(context, title, getSession, outputChannel, persistence, false, false, chat));
        return;
      }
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
  const preview = toResultPanel(panel)!;
  activePreview = preview;
  panel.webview.html = getWebviewHtml(panel.webview, context.extensionUri, loadDemo, chat !== undefined);

  const host = createBridgeHost(panel, context, outputChannel);

  /** Disposables scoped to this panel instance, released when the panel closes. */
  const panelDisposables: vscode.Disposable[] = [];

  const chatView = chat?.attachView({ post: (msg) => { void postToWebview(panel, msg, bridgeLogger); } });

  panel.onDidDispose(() => {
    bridgeLogger.info('Panel disposed');
    preview.dispose();
    activePreview = undefined;
    chatView?.dispose();
    activePanel = undefined;
    activeTriggerDemo = undefined;
    while (panelDisposables.length > 0) panelDisposables.pop()?.dispose();

    // The chat controller owns the exploration state (its view dispose above resets the session).
    const sess = getSession();
    sess.model = null;
    sess.graph = null;
    sess.columnStore.clear();
    sess.clearDiscoveryTranscript();
    void vscode.commands.executeCommand('setContext', 'dataLineageViz.modelLoaded', false);
  });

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
    cleanup().catch(err => bridgeLogger.warn(`Cleanup failed — next session may reuse stale state: ${err}`));
  });

  panel.webview.onDidReceiveMessage((rawMsg) => dispatch(
    MainPanelToExtensionMsgSchema,
    'webview',
    rawMsg,
    bridgeLogger,
    (msg) => {
      if (msg.type === 'view-render-result' && msg.previewId && !preview.receive(msg)) return;
      return (handlers[msg.type] as (m: MainPanelToExtensionMsg) => Promise<void> | void)(msg);
    },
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
 * Generates the root HTML for the lineage webview. `aiChat` is whether the host runs the chat
 * (`dataLineageViz.ai.enabled`): the page carries it as `window.AI_CHAT_ENABLED`, so the webview
 * keeps the chat collapsed and sends nothing when it is false, and never has to guess.
 */
function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, loadDemo: boolean, aiChat: boolean): string {
  const logoUri = getUri(webview, extensionUri, ["images", "logo.png"]);
  return webviewHtml(webview, extensionUri, {
    title: 'Data Lineage Viz',
    failTitle: 'UI Failed to Load',
    bodyAttrs: loadDemo ? ' data-auto-visualize="true"' : '',
    globals: `window.LOGO_URI = "${logoUri}";\n    window.AI_CHAT_ENABLED = ${aiChat ? 'true' : 'false'};`,
  });
}
