import { z } from 'zod';
import type { Logger, LogChannel } from '../utils/log';
import type { SettingReader } from '../configCore';
import type { KeyValueStore, Notifier } from '../ports';
import type { AiSession } from '../ai/session/session';
import type { DmvQuery } from '../engine/connectionManager';
import type { CompiledParseRules } from '../engine/sqlBodyParser';
import type { ConnectionErrorTarget, DbSession } from '../engine/db/dbSession';
import type { extractSchemaPreview } from '../engine/dacpacExtractor';
import type { LineageNode } from '../engine/types';
import type { ProjectStore } from '../engine/projectStore';
import {
  BRIDGE_PROTOCOL_VERSION,
  type HostToDetailMsg,
  type HostToUiMsg,
  type StoredConnectionInfo,
} from '../engine/shared/bridgeContract';
import type { ChatController } from './chatHandlers';

/**
 * Host API the webview bridge depends on, kept free of VS Code types so the bridge runs in plain
 * Node. A request that needs an optional capability the host lacks is refused (see {@link
 * requireCapability}).
 */
export interface BridgeHost {
  /** Sends a type-safe message from the extension host to the webview. */
  postMessage(msg: HostToUiMsg): PromiseLike<boolean>;
  /** Retrieves the extension's workspace configuration. */
  getConfiguration(): SettingReader;
  /** Accesses the extension's global persistent state storage. */
  getGlobalState(): KeyValueStore;
  /** Opens a URL in the user's default external browser. */
  openExternal?(url: string): PromiseLike<boolean>;
  /** Runs `task` under a cancellable progress notification; the signal aborts on user cancel. */
  withProgress?(title: string, task: (signal: AbortSignal) => PromiseLike<void>): PromiseLike<void>;
  /** Saves exports to user-selected files by URI string. */
  files?: {
    /** Asks where to save a file; resolves the chosen URI string, or `undefined` when cancelled. */
    showSaveDialog(options: { defaultPath: string }): PromiseLike<string | undefined>;
    /** Writes data to the file at a URI string. */
    writeFile(uri: string, content: Uint8Array): PromiseLike<void>;
  };
}

/**
 * Returns a capability the host supplies, or throws so the request is refused.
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

/**
 * Raises the toast for a dropped frame, once per session and key. `message` has no final period,
 * so the host can append where to look.
 */
export type DropNotice = (logger: Logger, operation: string, message: string, key: string) => void;

/**
 * The host→webview send primitive; raw `panel.webview.postMessage` bypasses the contract.
 * A malformed frame is dropped (returns `false`) and logged; `onDrop` adds a notice. A caller that
 * already reports its `false` passes no `onDrop`, so one cause raises one notice.
 *
 * Stamps {@link BRIDGE_PROTOCOL_VERSION} on the parsed payload, because Zod strips unknown keys.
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
    // The reason goes in the operation: the error line carries no message, and the toast points
    // here.
    const issues = parsed.error.issues.map(({ path, code }) => `${path.join('.') || '(root)'}:${code}`);
    const operation = `${label}(${type}) — dropped, failed validation issues=${issues.join(', ')}`;
    if (!onDrop) {
      logger.error(operation, undefined);
      return Promise.resolve(false);
    }
    const message = `Data Lineage dropped an internal "${type}" message that failed validation — the view may be incomplete`;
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
 * Logs a rejected webview frame as one error line with issue paths and codes only. The sender's
 * `type` is unvalidated, so it goes to debug.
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
  post(msg: HostToDetailMsg, logger: Logger): PromiseLike<boolean>;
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

/**
 * Returns the host-neutral base name of `raw`, splitting on `/` and `\`, trimming trailing
 * separators, and optionally removing a case-insensitive `suffix`. Returns `''` for empty,
 * `.` or `..` names so callers choose their own fallback.
 */
export function safeBaseName(raw: string, suffix?: string): string {
  const trimmed = raw.replace(/[\\/]+$/u, '');
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  let base = at >= 0 ? trimmed.slice(at + 1) : trimmed;
  if (suffix && base.toLowerCase().endsWith(suffix.toLowerCase())) {
    base = base.slice(0, -suffix.length);
  }
  return base === '.' || base === '..' ? '' : base;
}

const storeTails = new WeakMap<HandlerPorts['store'], Promise<unknown>>();

/**
 * Runs a read-modify-write on `store` after earlier mutations on the same store settle, so
 * concurrent writes cannot overwrite each other. A failed mutation rejects only its own caller.
 */
export function mutateStore<T>(
  store: HandlerPorts['store'],
  change: (current: ProjectStore) => { next: ProjectStore; result: T },
): Promise<T> {
  const run = async () => {
    const { next, result } = change(store.load());
    await store.save(next);
    return result;
  };
  const result = (storeTails.get(store) ?? Promise.resolve()).then(run, run);
  storeTails.set(store, result.catch(() => undefined));
  return result;
}

/** The state one panel's handlers share; the composition root creates it with the handlers. */
export interface HandlerState {
  /** The one load the webview still waits for; starting another cancels it. */
  current: { id?: string; cancel(): void } | undefined;
  cachedDacpac: Awaited<ReturnType<typeof extractSchemaPreview>> | null;
  /** Source selected by the database schema preview. */
  previewConnectionInfo?: StoredConnectionInfo;
  detailPanel: DetailPanel | undefined;
  /** The node the detail panel shows, or `null`. */
  lastDetailNode: LineageNode | null;
  /** The latest find query pushed to the detail panel, if any. */
  lastDetailFindQuery?: string;
  readonly getSession: () => AiSession;
}

/**
 * What the handlers need from their host. The first five members are core; each other group is
 * optional, and the handlers of an omitted group refuse.
 */
export interface HandlerPorts {
  readonly host: BridgeHost;
  readonly channel: LogChannel;
  /** Shows toasts; absent: a notice is only logged. */
  readonly notifier?: Notifier;
  readonly store: { load(): ProjectStore; save(store: ProjectStore): Promise<void> };
  /** Whether the panel opens on the demo model. */
  readonly loadDemo: boolean;
  /** Aborts outstanding loads and reconnect retries when the host closes the bridge. */
  readonly lifetime?: AbortSignal;
  /** Runs on every `ready`: moves a legacy project store into place. Hosts without one return at
  * once. */
  readonly migrate?: () => Promise<void>;
  readonly chat?: ChatController;
  /**
   * Where user-visible error text sends the reader for details, e.g. `see the log for details`;
   * follows a dash. Absent: the text names no place.
   */
  readonly diagnosticsPointer?: string;
  /** The host's name for a setting key in text that points the user to it; absent: the bare key. */
  readonly settingName?: (key: string) => string;
  /** The compiled parse rules in use; read per load, so a rules reload applies to the next load. */
  readonly parseRules?: () => CompiledParseRules;
  /** Live database access. */
  readonly db?: {
    connect(info?: StoredConnectionInfo, signal?: AbortSignal, onConnecting?: (label: string) => void): Promise<DbSession | undefined>;
    /** The failure behind `err`, or `undefined` when `err` is not a connection failure. */
    failure(err: unknown, session?: DbSession): ConnectionFailure | undefined;
    /** Reports the failure to the user; returns the inline text and whether one automatic retry can
    * succeed. */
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
  readonly report?: {
    /** Opens the AI report outside the lineage panel. */
    open(markdown: string): Promise<void>;
  };
  /** Reveals a file after a successful export. */
  readonly revealFile?: (uri: string) => void;
  /** Controls of the panel itself. */
  readonly panel?: {
    openSettings?(): void;
    /** Reloads the panel. */
    reload?(): void;
    /** Whether `reload` is possible at this moment (absent: always); the error toast promises a
    * reload only then. */
    canReload?(): boolean;
    /** Tells the host whether a model is loaded. */
    setModelLoaded?(loaded: boolean): void;
  };
}

/**
 * The part of {@link HandlerPorts} one handler factory reads, so a host supplies only that.
 *
 * @typeParam K - The ports it uses besides `host`.
 * @typeParam H - The {@link BridgeHost} members it calls.
 */
export type PortsFor<K extends Exclude<keyof HandlerPorts, 'host'>, H extends keyof BridgeHost> =
  Pick<HandlerPorts, K> & { readonly host: Pick<BridgeHost, H> };
