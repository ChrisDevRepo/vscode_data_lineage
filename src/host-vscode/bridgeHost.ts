import * as vscode from 'vscode';
import { Logger } from '../utils/log';
import { notifyErrorOnce } from './notices';
import { postValidated, type BridgeHost, type DropNotice, type WebviewPostTarget } from '../bridge/host';
import {
  ExtensionToDetailMsgSchema,
  ExtensionToWebviewMsgSchema,
  type ExtensionToDetailMsg,
  type ExtensionToWebviewMsg,
} from '../engine/shared/bridgeContract';

/** The bridge host with the VS Code members that only this host's own handlers use. */
export interface VsCodeBridgeHost extends BridgeHost {
  /** Executes a host command with optional arguments. */
  executeCommand(command: string, ...args: any[]): Thenable<any>;
  /** Returns the base URI where the extension is installed. */
  getExtensionUri(): vscode.Uri;
}

/** A dropped frame raises one error toast per session, keyed on the label and message type. */
const dropNotice: DropNotice = (logger, operation, message, key) =>
  notifyErrorOnce(logger, operation, message, undefined, undefined, key);

/**
 * Sends a validated message to the main lineage webview.
 *
 * @param notifyDrop - Show the error toast when a malformed frame is dropped (default); pass
 *   `false` when the caller's own notice already reaches the user, leaving only a log line.
 */
export function postToWebview(
  panel: WebviewPostTarget,
  msg: ExtensionToWebviewMsg,
  logger: Logger,
  notifyDrop = true,
): PromiseLike<boolean> {
  return postValidated(panel, ExtensionToWebviewMsgSchema, msg, 'postToWebview', logger, notifyDrop ? dropNotice : undefined);
}

/**
 * The panel as the AI tools use it: reveal it, and send one validated preview. A dropped frame is
 * only a log line, so the AI host's failed-render notice is the one user-visible notice.
 */
export function toResultPanel(panel: (WebviewPostTarget & { reveal(): void }) | undefined) {
  return panel && {
    reveal: () => panel.reveal(),
    send: (message: ExtensionToWebviewMsg, logger: Logger) => postToWebview(panel, message, logger, false),
  };
}

/** Validated send to the **detail-panel** webview; same contract as {@link postToWebview}. */
export function postToDetail(panel: vscode.WebviewPanel, msg: ExtensionToDetailMsg, logger: Logger): PromiseLike<boolean> {
  return postValidated(panel, ExtensionToDetailMsgSchema, msg, 'postToDetail', logger, dropNotice);
}

/** Creates a concrete {@link BridgeHost} implementation tied to a specific WebviewPanel. */
export function createBridgeHost(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel): VsCodeBridgeHost {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');
  return {
    postMessage: (msg) => postToWebview(panel, msg, bridgeLogger),
    executeCommand: (cmd, ...args) => vscode.commands.executeCommand(cmd, ...args),
    openExternal: (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
    showOpenDialog: async ({ title, filters }) => (await vscode.window.showOpenDialog({ canSelectMany: false, title, filters }))?.[0]?.toString(),
    showSaveDialog: async ({ defaultPath }) => (await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(defaultPath) }))?.toString(),
    readFile: (uri) => vscode.workspace.fs.readFile(vscode.Uri.parse(uri)),
    writeFile: (uri, content) => vscode.workspace.fs.writeFile(vscode.Uri.parse(uri), content),
    withProgress: (title, task) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (_progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      return task(abort.signal);
    }),
    getConfiguration: () => vscode.workspace.getConfiguration('dataLineageViz'),
    getExtensionUri: () => context.extensionUri,
    getGlobalState: () => context.globalState,
  };
}
