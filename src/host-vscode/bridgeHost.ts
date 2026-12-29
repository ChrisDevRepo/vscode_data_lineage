import * as os from 'os';
import * as vscode from 'vscode';
import { PreviewChannel } from '../bridge/previewChannel';
import { Logger } from '../utils/log';
import { notifyErrorOnce } from './notices';
import { OUTPUT_POINTER } from './outputChannel';
import { postValidated, type BridgeHost, type DropNotice } from '../bridge/host';
import {
  HostToDetailMsgSchema,
  HostToUiMsgSchema,
  type HostToDetailMsg,
  type HostToUiMsg,
} from '../engine/shared/bridgeContract';

/** A panel or a bare view, so both share one send path. */
type WebviewPostTarget = { readonly webview: Pick<vscode.Webview, 'postMessage'> };

/** A dropped frame raises one error toast per session, keyed on the label and message type. */
const dropNotice: DropNotice = (logger, operation, message, key) =>
  notifyErrorOnce(logger, operation, `${message} — ${OUTPUT_POINTER}.`, undefined, undefined, key);

/**
 * Sends a validated message to the main lineage webview.
 *
 * @param notifyDrop - Show the error toast when a malformed frame is dropped (default); pass
 *   `false` when the caller's own notice already reaches the user, leaving only a log line.
 */
export function postToWebview(
  panel: WebviewPostTarget,
  msg: HostToUiMsg,
  logger: Logger,
  notifyDrop = true,
): PromiseLike<boolean> {
  return postValidated((frame) => panel.webview.postMessage(frame), HostToUiMsgSchema, msg, 'postToWebview', logger, notifyDrop ? dropNotice : undefined);
}

/**
 * Reveals the panel and sends one validated preview. A dropped frame is only logged: the AI host's
 * failed-render notice is the user-visible one.
 */
export function toResultPanel(panel: WebviewPostTarget & { reveal(): void }) {
  return new PreviewChannel(
    (message, logger) => postToWebview(panel, message, logger, false),
    () => panel.reveal(),
  );
}

/** Validated send to the **detail-panel** webview; same contract as {@link postToWebview}. */
export function postToDetail(panel: vscode.WebviewPanel, msg: HostToDetailMsg, logger: Logger): PromiseLike<boolean> {
  return postValidated((frame) => panel.webview.postMessage(frame), HostToDetailMsgSchema, msg, 'postToDetail', logger, dropNotice);
}

/**
 * Runs `task` under a progress notification that aborts its signal on cancellation; `report` shows
 * what the task waits for after the title.
 */
export function withCancellableProgress<T>(
  title: string,
  task: (signal: AbortSignal, report: (message: string) => void) => PromiseLike<T>,
): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, (progress, token) => {
    const abort = new AbortController();
    token.onCancellationRequested(() => abort.abort());
    return task(abort.signal, (message) => progress.report({ message }));
  });
}

/** A cancellation token that follows `signal`, so an aborted load closes the prompt it opened. */
export function cancellationToken(signal: AbortSignal | undefined): vscode.CancellationToken | undefined {
  if (!signal) return undefined;
  const source = new vscode.CancellationTokenSource();
  if (signal.aborted) source.cancel();
  else signal.addEventListener('abort', () => source.cancel(), { once: true });
  return source.token;
}

/** The bridge host plus the file access the VS Code adapter itself uses for DACPACs. */
export type VsCodeBridgeHost = BridgeHost & {
  files: {
    showOpenDialog(options: {
      title: string;
      filters: Record<string, string[]>;
    }): PromiseLike<string | undefined>;
    readFile(uri: string): PromiseLike<Uint8Array>;
  };
};

/** Creates a concrete {@link BridgeHost} implementation tied to a specific WebviewPanel. */
export function createBridgeHost(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel): VsCodeBridgeHost {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');
  return {
    postMessage: (msg) => postToWebview(panel, msg, bridgeLogger),
    openExternal: (url) => vscode.env.openExternal(vscode.Uri.parse(url)),
    files: {
      showOpenDialog: async ({ title, filters }) => (await vscode.window.showOpenDialog({ canSelectMany: false, title, filters }))?.[0]?.toString(),
      readFile: (uri) => vscode.workspace.fs.readFile(vscode.Uri.parse(uri)),
    },
    // The bare name is offered in the workspace, else the home folder; the saved file is revealed.
    saveFile: async (defaultName, content) => {
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
      const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder, defaultName) });
      if (!target) return;
      await vscode.workspace.fs.writeFile(target, content);
      void vscode.commands.executeCommand('revealFileInOS', target);
    },
    withProgress: withCancellableProgress,
    getConfiguration: () => vscode.workspace.getConfiguration('dataLineageViz'),
    getGlobalState: () => context.globalState,
  };
}
