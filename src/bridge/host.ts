import * as vscode from 'vscode';
import { z } from 'zod';
import { Logger, type LogCategory } from '../utils/log';
import { notifyErrorOnce } from '../host/notices';
import type { SettingReader } from '../configCore';
import type { KeyValueStore } from '../ports';
import {
  BRIDGE_PROTOCOL_VERSION,
  ExtensionToWebviewMsgSchema,
  type ExtensionToWebviewMsg,
  ExtensionToDetailMsgSchema,
  type ExtensionToDetailMsg,
} from '../engine/shared/bridgeContract';

/**
 * Abstract extension-webview bridge. Decouples bridge logic from the concrete VS Code API so it can
 * be unit tested in pure Node.js.
 */
export interface BridgeHost {
  /** Sends a type-safe message from the extension host to the webview. */
  postMessage(msg: ExtensionToWebviewMsg): Thenable<boolean>;
  /**
   * Records a log entry. {@link Logger} removes credential-shaped text from the line, the error
   * message and the stack at every level. When there is no thrown error, pass a message string, not
   * a synthetic `Error`: its stack names only the logging site.
   */
  log(level: 'info' | 'debug' | 'warn' | 'error', cat: LogCategory, text: string, err?: any): void;
  /** Executes a host command with optional arguments. */
  executeCommand(command: string, ...args: any[]): Thenable<any>;
  /** Opens a URL in the user's default external browser. */
  openExternal(url: string): Thenable<boolean>;
  /** Asks the user for one file; resolves its URI string, or `undefined` when cancelled. */
  showOpenDialog(options: { title: string; filters: Record<string, string[]> }): Thenable<string | undefined>;
  /** Asks where to save a file; resolves the chosen URI string, or `undefined` when cancelled. */
  showSaveDialog(options: { defaultPath: string }): Thenable<string | undefined>;
  /** Reads the contents of the file at a URI string. */
  readFile(uri: string): Thenable<Uint8Array>;
  /** Writes data to the file at a URI string. */
  writeFile(uri: string, content: Uint8Array): Thenable<void>;
  /**
   * Runs `task` under a cancellable progress notification titled `title`; the signal aborts when
   * the user cancels.
   */
  withProgress<R>(title: string, task: (signal: AbortSignal) => Thenable<R>): Thenable<R>;
  /** Retrieves the extension's workspace configuration. */
  getConfiguration(): SettingReader;
  /** Returns the base URI where the extension is installed. */
  getExtensionUri(): vscode.Uri;
  /** Accesses the extension's global persistent state storage. */
  getGlobalState(): KeyValueStore;
}

/** The minimum a send target must expose, so a panel and a bare view share one send path. */
export interface WebviewPostTarget {
  readonly webview: { postMessage(message: unknown): PromiseLike<boolean> };
}

/**
 * The single sanctioned host→webview send primitive. Raw `panel.webview.postMessage` bypasses the
 * contract; go through {@link postToWebview} / {@link postToDetail} (or
 * {@link BridgeHost.postMessage}, which delegates).
 *
 * Validates `msg` against `schema` and **drops** a malformed frame (returns `false`): a send-side
 * bug that leaves the webview waiting for data that never arrives, so the drop is notified as well
 * as logged. A caller that already tells the user about its `false` result passes
 * `notifyDrop = false`, so one cause raises one notice.
 *
 * Also stamps {@link BRIDGE_PROTOCOL_VERSION}, on the *parsed* payload: Zod strips unknown keys, so
 * stamping first would drop it, and adding it to the unions would be schema churn for every
 * handler.
 */
function postValidated<S extends z.ZodTypeAny>(
  target: WebviewPostTarget,
  schema: S,
  msg: z.infer<S>,
  label: string,
  logger: Logger,
  notifyDrop: boolean,
): Thenable<boolean> {
  const parsed = schema.safeParse(msg);
  if (!parsed.success) {
    const type = (msg as { type?: string }).type ?? '?';
    // The reason is part of the operation: an error line carries no message, and the toast sends
    // the reader to this line for the detail.
    const issues = parsed.error.issues.map(({ path, code }) => `${path.join('.') || '(root)'}:${code}`);
    const operation = `${label}(${type}) — dropped, failed validation issues=${issues.join(', ')}`;
    if (!notifyDrop) {
      logger.error(operation, undefined);
      return Promise.resolve(false);
    }
    const message = `Data Lineage dropped an internal "${type}" message that failed validation — the view may be incomplete. See the Data Lineage output channel for detail.`;
    notifyErrorOnce(logger, operation, message, undefined, undefined, `${label}(${type})`);
    return Promise.resolve(false);
  }
  return target.webview.postMessage({
    ...(parsed.data as Record<string, unknown>),
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
  });
}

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
): Thenable<boolean> {
  return postValidated(
    panel,
    ExtensionToWebviewMsgSchema,
    msg,
    'postToWebview',
    logger,
    notifyDrop,
  );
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

/**
 * Validated send to the **detail-panel** webview ({@link ExtensionToDetailMsgSchema}); same
 * contract as {@link postToWebview}.
 */
export function postToDetail(
  panel: vscode.WebviewPanel,
  msg: ExtensionToDetailMsg,
  logger: Logger,
): Thenable<boolean> {
  return postValidated(
    panel,
    ExtensionToDetailMsgSchema,
    msg,
    'postToDetail',
    logger,
    true,
  );
}

/** Creates a concrete {@link BridgeHost} implementation tied to a specific WebviewPanel. */
export function createBridgeHost(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, outputChannel: vscode.LogOutputChannel): BridgeHost {
  const bridgeLogger = Logger.create(outputChannel, 'Bridge');
  return {
    postMessage: (msg) => postToWebview(panel, msg, bridgeLogger),
    log: (level, cat, text, err) => {
      const logger = Logger.create(outputChannel, cat);
      if (level === 'info') logger.info(text);
      else if (level === 'warn') logger.warn(text);
      else if (level === 'error') logger.error(text, err);
      else logger.debug(text);
    },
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

/** Transforms a detailed ZodError into a concise, human-readable summary. */
export function summarizeZodError(err: z.ZodError): string {
  const issues = err.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`);
  return `${issues.length} validation issues: ${issues.join(', ')}`;
}

/**
 * Logs a rejected webview frame as one error line holding issue paths and codes only; the frame's
 * `type` comes from the sender before validation, so it is logged at debug only.
 *
 * @param log - Sink for the two lines.
 * @param surface - Which panel sent the frame.
 */
export function logRejectedFrame(
  log: (level: 'error' | 'debug', text: string) => void,
  surface: 'webview' | 'detail-panel',
  rawMsg: unknown,
  error: z.ZodError,
): void {
  const issues = error.issues.map(({ path, code }) => `${path.join('.') || '(root)'}:${code}`);
  log('error', `Rejected malformed ${surface} message — issues=${issues.join(', ')}`);
  const type = (rawMsg as { type?: unknown } | null | undefined)?.type;
  log('debug', `Rejected ${surface} message type=${typeof type === 'string' ? type : '?'}`);
}
