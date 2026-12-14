import { z } from 'zod';
import type { Logger, LogChannel } from '../utils/log';
import type { SettingReader } from '../configCore';
import type { KeyValueStore, Notifier } from '../ports';
import type { AiSession } from '../ai/session/session';
import type { DmvQuery } from '../engine/connectionManager';
import type { ConnectionErrorTarget, DbSession } from '../engine/db/dbSession';
import type { extractSchemaPreview } from '../engine/dacpacExtractor';
import type { LineageNode } from '../engine/types';
import type { ProjectStore } from '../engine/projectStore';
import {
  BRIDGE_PROTOCOL_VERSION,
  type ExtensionToDetailMsg,
  type ExtensionToWebviewMsg,
  type StoredConnectionInfo,
} from '../engine/shared/bridgeContract';
import type { ChatController } from './chatHandlers';

/**
 * Abstract extension-webview bridge. Decouples bridge logic from the host's API so it can be unit
 * tested in pure Node.js. A host supplies the three core members and any of the optional
 * capabilities it has; a request that needs a missing one is refused (see
 * {@link requireCapability}), so a host stubs nothing it lacks.
 */
export interface BridgeHost {
  /** Sends a type-safe message from the extension host to the webview. */
  postMessage(msg: ExtensionToWebviewMsg): PromiseLike<boolean>;
  /** Retrieves the extension's workspace configuration. */
  getConfiguration(): SettingReader;
  /** Accesses the extension's global persistent state storage. */
  getGlobalState(): KeyValueStore;
  /** Opens a URL in the user's default external browser. */
  openExternal?(url: string): PromiseLike<boolean>;
  /**
   * Runs `task` under a cancellable progress notification titled `title`; the signal aborts when
   * the user cancels.
   */
  withProgress?<R>(title: string, task: (signal: AbortSignal) => PromiseLike<R>): PromiseLike<R>;
  /** Dialogs and file access by URI string. */
  files?: {
    /** Asks the user for one file; resolves its URI string, or `undefined` when cancelled. */
    showOpenDialog(options: { title: string; filters: Record<string, string[]> }): PromiseLike<string | undefined>;
    /** Asks where to save a file; resolves the chosen URI string, or `undefined` when cancelled. */
    showSaveDialog(options: { defaultPath: string }): PromiseLike<string | undefined>;
    /** Reads the contents of the file at a URI string. */
    readFile(uri: string): PromiseLike<Uint8Array>;
    /** Writes data to the file at a URI string. */
    writeFile(uri: string, content: Uint8Array): PromiseLike<void>;
  };
}

/**
 * Returns a capability the host supplies, or throws so the handler refuses the request: the
 * receiving host says it cannot do this, instead of a handler calling a stub.
 *
 * @param name - What the request needs, in words for the refusal.
 * @throws When the host omitted the capability.
 */
export function requireCapability<T>(capability: T | undefined, name: string): T {
  if (capability === undefined) throw new Error(`This host does not support ${name}.`);
  return capability;
}

/** The minimum a send target must expose, so a panel and a bare view share one send path. */
export interface WebviewPostTarget {
  readonly webview: { postMessage(message: unknown): PromiseLike<boolean> };
}

/** Raises the toast for a dropped frame, once per session and key. */
export type DropNotice = (logger: Logger, operation: string, message: string, key: string) => void;

/**
 * The single sanctioned host→webview send primitive; a host's `postToWebview` / `postToDetail` pass
 * the schema of their panel. Raw `panel.webview.postMessage` bypasses the contract.
 *
 * Validates `msg` against `schema` and **drops** a malformed frame (returns `false`): a send-side
 * bug that leaves the webview waiting for data that never arrives, so the drop is logged and, with
 * `onDrop`, notified. A caller that already tells the user about its `false` result passes no
 * `onDrop`, so one cause raises one notice.
 *
 * Also stamps {@link BRIDGE_PROTOCOL_VERSION}, on the *parsed* payload: Zod strips unknown keys, so
 * stamping first would drop it, and adding it to the unions would be schema churn for every
 * handler.
 */
export function postValidated<S extends z.ZodTypeAny>(
  target: WebviewPostTarget,
  schema: S,
  msg: z.infer<S>,
  label: string,
  logger: Logger,
  onDrop?: DropNotice,
): PromiseLike<boolean> {
  const parsed = schema.safeParse(msg);
  if (!parsed.success) {
    const type = (msg as { type?: string }).type ?? '?';
    // The reason is part of the operation: an error line carries no message, and the toast sends
    // the reader to this line for the detail.
    const issues = parsed.error.issues.map(({ path, code }) => `${path.join('.') || '(root)'}:${code}`);
    const operation = `${label}(${type}) — dropped, failed validation issues=${issues.join(', ')}`;
    if (!onDrop) {
      logger.error(operation, undefined);
      return Promise.resolve(false);
    }
    const message = `Data Lineage dropped an internal "${type}" message that failed validation — the view may be incomplete. See the Data Lineage output channel for detail.`;
    onDrop(logger, operation, message, `${label}(${type})`);
    return Promise.resolve(false);
  }
  return target.webview.postMessage({
    ...(parsed.data as Record<string, unknown>),
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
  });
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
 * @param logger - Receives the error line and the debug line.
 * @param surface - Which panel sent the frame.
 */
export function logRejectedFrame(
  logger: Logger,
  surface: 'webview' | 'detail-panel',
  rawMsg: unknown,
  error: z.ZodError,
): void {
  const issues = error.issues.map(({ path, code }) => `${path.join('.') || '(root)'}:${code}`);
  logger.error(`Rejected malformed ${surface} message — issues=${issues.join(', ')}`, undefined);
  const type = (rawMsg as { type?: unknown } | null | undefined)?.type;
  logger.debug(`Rejected ${surface} message type=${typeof type === 'string' ? type : '?'}`);
}

/** The detail panel as the handlers use it. */
export interface DetailPanel {
  setTitle(title: string): void;
  reveal(): void;
  dispose(): void;
  /** Validated send; the host logs and notifies a dropped frame. */
  post(msg: ExtensionToDetailMsg, logger: Logger): PromiseLike<boolean>;
}

/** A DACPAC file as the handlers see it: where it is, and its bytes. */
export interface DacpacFile {
  readonly path: string;
  read(): PromiseLike<Uint8Array>;
}

/** A failed connect, or a driver error on an open session, with what the report needs. */
export interface ConnectionFailure {
  readonly error: unknown;
  readonly target: ConnectionErrorTarget;
}

/** The state one panel's handlers share; the composition root creates it with the handlers. */
export interface HandlerState {
  /** The one load the webview still waits for; starting another cancels it. */
  current: { id?: string; cancel(): void } | undefined;
  cachedDacpac: Awaited<ReturnType<typeof extractSchemaPreview>> | null;
  lastConnectionInfo: StoredConnectionInfo | undefined;
  detailPanel: DetailPanel | undefined;
  /** The node the detail panel shows, or `null`. */
  lastDetailNode: LineageNode | null;
  readonly getSession: () => AiSession;
}

/**
 * What the handlers need from their host; one adapter implements it per host. The first five
 * members are core; each other group is optional, and the handlers of an omitted group refuse.
 */
export interface HandlerPorts {
  readonly host: BridgeHost;
  readonly channel: LogChannel;
  readonly notifier: Notifier;
  readonly store: { load(): ProjectStore; save(store: ProjectStore): Promise<void> };
  /** Moves the project store of an older version into place. */
  readonly migrate: () => Promise<void>;
  /** Whether the panel opens on the demo model. */
  readonly loadDemo: boolean;
  readonly chat?: ChatController;
  /**
   * Where user-visible error text sends the reader for details, e.g. `see the log for details`;
   * follows a dash. Absent: the text names no place.
   */
  readonly diagnosticsPointer?: string;
  /** The host's name for a setting key in text that points the user to it; absent: the bare key. */
  readonly settingName?: (key: string) => string;
  /** Live database access. */
  readonly db?: {
    connect(info?: StoredConnectionInfo, signal?: AbortSignal, onConnecting?: (label: string) => void): Promise<DbSession | undefined>;
    /** The failure behind `err`, or `undefined` when `err` is not a connection failure. */
    failure(err: unknown, session?: DbSession): ConnectionFailure | undefined;
    /**
     * Reports the failure to the user; returns the text to show inline and whether one automatic
     * retry can succeed.
     */
    report(
      failure: ConnectionFailure,
      logger: Logger,
      hooks: {
        retry?: (patch?: Partial<StoredConnectionInfo>) => Promise<void> | void;
        grant?: string;
        /** Operation label to show in place of driver text for numbered SQL failures. */
        queryOperation?: string;
      },
    ): { message: string; transient: boolean };
    /** Loads the metadata queries again. */
    loadQueries(): Promise<DmvQuery[]>;
  };
  /** DACPAC files: the open dialog, a project's file and the bundled demo. */
  readonly dacpacs?: {
    pick(): Promise<DacpacFile | undefined>;
    file(path: string): DacpacFile;
    demo(): DacpacFile;
    isNotFound(err: unknown): boolean;
  };
  /** The detail panel. */
  readonly detail?: {
    /** Opens it; `onMessage` gets its raw frames, `onClosed` runs when it closes. */
    open(title: string, onMessage: (raw: unknown) => Promise<void>, onClosed: () => void): DetailPanel;
  };
  /** AI reports and saved files shown outside the panel. */
  readonly report?: {
    /** Shows the AI report markdown in the host's editor and preview. */
    open(markdown: string): Promise<void>;
    reveal(uri: string): void;
  };
  /** Controls of the panel itself. */
  readonly panel?: {
    openSettings(): void;
    /** Reloads the panel. */
    reload(): void;
    /** Whether `reload` acts now (absent: always); the error toast promises a reload only then. */
    canReload?(): boolean;
    /** Tells the host whether a model is loaded. */
    setModelLoaded(loaded: boolean): void;
  };
}
