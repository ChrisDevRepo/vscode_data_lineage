import { type AiSession } from '../../ai/session/session';
import {
  Logger, trunc, sanitizeForLog, safeStringifyForLog, LOG_TRUNC_JSON,
} from '../../utils/log';
import { createNotices, isFirstToast } from '../../utils/notifications';
import { requireCapability, safeBaseName, type HandlerState, type PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import { buildExtensionConfig } from '../../configCore';
import { formatScreenStateSections } from '../debugDumpScreenState';
import { summarizeModelConnectivity, formatModelConnectivity } from '../../engine/schemaAdjacency';
import { formatRenderConnectivity } from '../../engine/renderConnectivity';
import { redactSecrets } from '../../utils/redact';
import {
  stripFocusNodeLinks,
  type UiToHostMsg,
  type RenderStateSnapshot,
  type ScreenStateExtras,
} from '../../engine/shared/bridgeContract';
import type { ChatToHostMsg } from '../../engine/shared/chatContract';

/** Maximum number of recent webview errors retained for diagnostics. */
const MAX_LAST_ERRORS = 10;

interface WebviewErrorEntry {
  timestamp: number;
  source: string;
  message: string;
  stack?: string;
  componentStack?: string;
  context?: unknown;
}

interface UiDiagnosticsState {
  renderState: RenderStateSnapshot | null;
  lastUiSyncAt: number | null;
  lastErrors: WebviewErrorEntry[];
}

const uiDiagnosticsBySession = new WeakMap<AiSession, UiDiagnosticsState>();

function getUiDiagnostics(sess: AiSession): UiDiagnosticsState {
  let state = uiDiagnosticsBySession.get(sess);
  if (!state) {
    state = { renderState: null, lastUiSyncAt: null, lastErrors: [] };
    uiDiagnosticsBySession.set(sess, state);
  }
  return state;
}

function recordWebviewError(sess: AiSession, entry: WebviewErrorEntry): void {
  const state = getUiDiagnostics(sess);
  state.lastErrors.push(entry);
  if (state.lastErrors.length > MAX_LAST_ERRORS) state.lastErrors.shift();
}

/** Host and application metadata for the debug dump. */
export interface DebugDumpEnv {
  readonly version: string;
  readonly buildStamp: string;
  readonly hostName: string;
  readonly hostVersion: string;
  /** The operating system the host runs on, e.g. `Linux 6.1 (x64)`. */
  readonly platform: string;
  /** How to open the full state machine dump, if the host offers one. */
  readonly stateMachineDumpHint?: string;
  /** The settings the host includes; a throw is reported inside the dump. */
  readonly settings: () => Record<string, unknown>;
}

/**
 * Builds a GUI diagnostic snapshot of the user-visible graph, filters, render state and settings.
 */
export function formatDebugDump(env: DebugDumpEnv, getSession: () => AiSession): string {
  const sess = getSession();
  const uiDiagnostics = getUiDiagnostics(sess);
  const lines: string[] = [];
  const add = (s: string) => lines.push(s);
  const block = (v: unknown) => JSON.stringify(v, null, 2).split('\n').map(l => `    ${l}`).join('\n');

  add(`Data Lineage Viz — Debug Info`);
  add(`Generated: ${new Date().toISOString()}`);
  add(`Last UI sync: ${uiDiagnostics.lastUiSyncAt ? new Date(uiDiagnostics.lastUiSyncAt).toISOString() : '(never — webview has not reported state)'}`);
  add(`Webview errors captured: ${uiDiagnostics.lastErrors.length}`);
  add('');

  add('ENVIRONMENT');
  add(`  Version:      ${env.version}`);
  add(`  Build Stamp:  ${env.buildStamp}`);
  add(`  ${`${env.hostName}:`.padEnd(14)}${env.hostVersion}`);
  add(`  OS:           ${env.platform}`);
  add('');

  add('DATA SOURCE');
  add(`  Project:      ${sess.projectName ?? 'N/A'}`);
  add(`  Source:       ${sess.sourceLabel}`);
  add(`  Platform:     ${sess.model?.dbPlatform ?? 'N/A'}`);
  add(`  Parse rules:  ${sess.parseRulesLabel}`);
  add('');

  if (sess.model) {
    add('MODEL');
    add(`  Nodes total:  ${sess.model.nodes.length}`);
    add(`  Edges total:  ${sess.model.edges.length}`);
    add(`  Schemas:      ${sess.model.schemas.length}`);
    add('');
    add('  Schemas:');
    add(block(sess.model.schemas));
    add('');

    add('MODEL CONNECTIVITY (full model, filter-independent)');
    add(formatModelConnectivity(summarizeModelConnectivity(sess.model)));
    add('');
  }

  if (sess.model) {
    const names = sess.model.schemas
      .filter(s => !(s.types['external'] > 0 && s.nodeCount === s.types['external']))
      .map(s => s.name);
    add('SCHEMA LEGEND');
    add(`  ${names.join(', ') || '(none)'}`);
    add('');
  }

  if (sess.parseStats) {
    add('PARSE STATS');
    add(block(sess.parseStats));
    add('');
  }

  if (sess.uiState) {
    add('GUI STATE');
    add(block(sess.uiState));
    add('');
  }

  add('RENDER STATE (current screen)');
  if (uiDiagnostics.renderState) {
    add(block(uiDiagnostics.renderState));
  } else {
    add('    (no render-state reported — graph not rendered, or render-limit mode)');
  }
  add('');

  const renderConnectivity = uiDiagnostics.renderState?.connectivity;
  if (renderConnectivity) {
    add('RENDERED CONNECTIVITY (current screen)');
    add(formatRenderConnectivity(renderConnectivity));
    add('');
  }

  add(formatScreenStateSections(
    uiDiagnostics.renderState,
    (sess.uiState as { screenState?: ScreenStateExtras } | null)?.screenState ?? null,
    sess.model ?? null,
  ));

  add(`LAST ERRORS (${uiDiagnostics.lastErrors.length})`);
  if (uiDiagnostics.lastErrors.length === 0) {
    add('    (none captured this session)');
  } else {
    for (const e of uiDiagnostics.lastErrors) {
      add(`  [${new Date(e.timestamp).toISOString()}] source=${e.source}`);
      add(`    message:   ${e.message}`);
      if (e.componentStack) add(`    component: ${e.componentStack}`);
      if (e.context !== undefined) add(`    context:   ${trunc(redactSecrets(JSON.stringify(e.context)), 800)}`);
      if (e.stack) add(`    stack:     ${e.stack}`);
    }
  }
  add('');

  add('SM SUMMARY');
  add(`  Phase:        ${sess.phase.kind}`);
  add(`  Status:       ${sess.stateMachine?.status ?? 'idle'}`);
  add(`  Hops:         ${sess.hopCount}`);
  add(`  Pending gate: ${sess.phase.kind === 'awaiting_gate' ? sess.phase.gate.gate : 'none'}`);
  add(`  Result nodes: ${sess.resultGraph?.nodeIds.length ?? 0}`);
  if (env.stateMachineDumpHint) add(`  Full SM dump: ${env.stateMachineDumpHint}`);
  add('');

  add('SETTINGS');
  try {
    add(redactSecrets(JSON.stringify(env.settings(), null, 2)));
  } catch (err) {
    add(`  Error reading settings: ${err}`);
  }
  add('');

  return lines.join('\n');
}

type SettingsMessage =
  | 'filter-changed' | 'render-state' | 'rebuild' | 'reload' | 'open-external' | 'open-settings' | 'export-file'
  | 'ai-report' | 'log' | 'error' | 'show-warning' | 'view-render-result'
  | Extract<UiToHostMsg['type'], `chat.${string}`>;

/** The validated `filter-changed` ui-state buffer. */
export type FilterChangedState = Extract<UiToHostMsg, { type: 'filter-changed' }>['uiState'];

/**
 * Copies a `filter-changed` buffer onto the session, with its typed filter, graph mode and
 * render-limit fields.
 *
 * @returns Whether the node count or the render-limit flag differs from the previous buffer.
 */
export function applyFilterChanged(sess: AiSession, uiState: FilterChangedState): boolean {
  const prevCount = (sess.uiState as { filteredCount?: number } | null)?.filteredCount;
  const prevHit = sess.renderLimitHit;
  sess.uiState = uiState;
  sess.filter = uiState.filter;
  sess.graphMode = uiState.graphMode;
  sess.renderLimitHit = uiState.renderLimitHit;
  getUiDiagnostics(sess).lastUiSyncAt = Date.now();
  return prevCount !== uiState.filteredCount || prevHit !== uiState.renderLimitHit;
}

/** The handlers of the webview's own reports and requests: state, logs, errors, files and chat. */
export function createSettingsHandlers(
  state: Pick<HandlerState, 'getSession'>,
  ports: PortsFor<
    'channel' | 'notifier' | 'chat' | 'report' | 'revealFile' | 'panel' | 'diagnosticsPointer',
    'postMessage' | 'getConfiguration' | 'openExternal' | 'files'
  >,
): Pick<MessageHandlers<UiToHostMsg>, SettingsMessage> {
  const { host, channel } = ports;
  const { getSession } = state;
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const filterLogger = Logger.create(channel, 'Filter');
  const notices = createNotices(ports.notifier);

  /** A chat frame reaches the controller; without one (AI disabled) it is logged and dropped. */
  const chatFrame = (msg: ChatToHostMsg): Promise<void> | void => {
    if (ports.chat) return ports.chat.receive(msg);
    bridgeLogger.warn(`Chat frame "${msg.type}" rejected — the AI assistant is not running`);
  };

  return {
    'filter-changed': (msg) => {
      const { uiState } = msg;
      if (applyFilterChanged(getSession(), uiState)) {
        filterLogger.debug(`State sync — ${uiState.filteredCount} nodes, renderLimitHit=${uiState.renderLimitHit}`);
      }
    },
    'render-state': (msg) => {
      const sess = getSession();
      const diagnostics = getUiDiagnostics(sess);
      diagnostics.renderState = msg.renderState;
      sess.renderState = msg.renderState;
      diagnostics.lastUiSyncAt = Date.now();
    },
    'rebuild': async () => {
      const config = buildExtensionConfig(host.getConfiguration());
      host.postMessage({ type: 'rebuild-config', config });
    },
    'reload': () => requireCapability(ports.panel?.reload, 'reloading the panel').call(ports.panel),
    'open-external': async (msg) => {
      bridgeLogger.debug(`Opening external URL: ${msg.url}`);
      await requireCapability(host.openExternal, 'opening a link').call(host, msg.url);
    },
    'open-settings': () => requireCapability(ports.panel?.openSettings, 'opening settings').call(ports.panel),
    /**
     * Saves a webview-composed export through the save dialog. Only the base name of the
     * webview-supplied `defaultName` pre-fills the dialog, so a path cannot seed it; the dialog
     * owns the destination.
     */
    'export-file': async (msg) => {
      const defaultName = safeBaseName(msg.defaultName) || 'export';
      bridgeLogger.debug(`Exporting file: ${defaultName}`);
      const files = requireCapability(host.files, 'saving files');
      const saved = await files.showSaveDialog({ defaultPath: defaultName });
      if (saved) {
        await files.writeFile(saved, new TextEncoder().encode(msg.data));
        ports.revealFile?.(saved);
      }
    },
    'ai-report': async (msg) => requireCapability(ports.report, 'opening a report').open(stripFocusNodeLinks(msg.markdown)),
    'log': (msg) => {
      const level = msg.level ?? 'debug';
      const logger = Logger.create(channel, msg.category);
      if (level === 'error') logger.error(msg.text, undefined);
      else logger[level](msg.text);
    },
    'error': (msg) => {
      const source = msg.source ?? 'unknown';
      const err = new Error(msg.error);
      if (msg.stack) err.stack = msg.stack;
      const componentLine = msg.componentStack
        ? trunc(sanitizeForLog(msg.componentStack), LOG_TRUNC_JSON)
        : '(no React tree)';
      const contextLine = msg.context
        ? safeStringifyForLog(msg.context, 500)
        : '(no context)';

      recordWebviewError(getSession(), {
        timestamp: msg.timestamp ?? Date.now(),
        source,
        message: redactSecrets(msg.error),
        stack: msg.stack ? trunc(redactSecrets(sanitizeForLog(msg.stack)), 600) : undefined,
        componentStack: componentLine,
        context: msg.context,
      });

      const pointer = ports.diagnosticsPointer ? ` — ${ports.diagnosticsPointer}` : '';
      const reloading = source === 'error-boundary' && !!ports.panel?.reload && (ports.panel.canReload?.() ?? true);
      const userMessage = reloading
        ? `Data Lineage hit an error and is reloading the view${pointer}.`
        : `Data Lineage encountered an unexpected error${pointer}.`;

      bridgeLogger.error(`Webview ${sanitizeForLog(source)} — messageType=error; source=${sanitizeForLog(source)}; component=${componentLine}`, err);
      bridgeLogger.debug(`Webview ${sanitizeForLog(source)} error notification="${userMessage}" context=${contextLine}`);
      if (ports.notifier && isFirstToast(ports.notifier, 'Webview error', userMessage)) ports.notifier.error(userMessage);
    },
    'show-warning': (msg) => {
      notices.notifyWarningOnce(
        bridgeLogger,
        'Webview warning notification',
        `Data Lineage: ${msg.text}`,
        { messageType: 'show-warning' },
      );
    },
    'view-render-result': (msg) => {
      if (msg.status === 'refused') {
        bridgeLogger.warn(`AI view refused — ${msg.rendered}/${msg.of} rendered, ${msg.unresolved.length} unresolved`);
        return;
      }
      if (msg.of === 0) return;
      if (msg.rendered === msg.of) {
        bridgeLogger.debug(`AI view rendered — ${msg.rendered}/${msg.of} nodes resolved`);
      } else if (msg.rendered > 0) {
        bridgeLogger.info(`AI view rendered ${msg.rendered}/${msg.of} — ${msg.unresolved.length} scoped id(s) not in the loaded model`);
        bridgeLogger.debug(`AI view unresolved ids: ${trunc(msg.unresolved.join(', '), 200)}`);
      } else {
        bridgeLogger.warn(`AI view rendered 0/${msg.of} — none of the scoped objects are in the loaded render model`);
        bridgeLogger.debug(`AI view unresolved ids: ${trunc(msg.unresolved.join(', '), 200)}`);
      }
    },
    'chat.send': chatFrame,
    'chat.followup': chatFrame,
    'chat.cancel': chatFrame,
    'chat.gate': chatFrame,
    'chat.newChat': chatFrame,
    'chat.modelCommand': chatFrame,
    'chat.selectModel': chatFrame,
    'chat.ready': chatFrame,
  };
}
