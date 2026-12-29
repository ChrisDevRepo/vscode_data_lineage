import { LineageRuntime } from '../ai/runtime/lineageRuntime';
import { AiSession } from '../ai/session/session';
import { AI_TEMPLATE_SCHEMA_VERSION } from '../ai/session/types';
import { logSkippedTemplates, resolveAiOutputTemplates } from '../ai/prompting/outputTemplates';
import templateSource from '../../assets/aiOutputTemplates.yaml?raw';
import searchWorkerUrl from '../ai/support/regexSearch.worker.browser?worker&url';
import { buildAiToolRegistry } from '../ai/tools/toolProvider';
import { bindModelToSession, unbindModel } from '../bridge/bindModel';
import { syncGraphState } from '../bridge/syncGraphState';
import { ChatController } from '../bridge/chatHandlers';
import type { TurnSettings } from '../configCore';
import type { DatabaseModel, ExtensionConfig } from '../engine/types';
import type { ChatToHostMsg, HostToChatMsg } from '../engine/shared/chatContract';
import type { ChatInput, HostToUiMsg } from '../engine/shared/bridgeContract';
import type { ChatView, HostFetch, ModelBinding } from '../ports';
import { Logger, type LogChannel } from '../utils/log';

export { ChatInputSchema } from '../engine/shared/bridgeContract';
export type { ChatInput, ChatToHostMsg, HostToChatMsg };
export type { ChatView, HostFetch, ModelBinding };
export type { HostedModelEntry } from '../ai/providers/modelEntries';

type PreviewMessage = Extract<HostToUiMsg, { type: 'ai-view-preview' }>;

/** Authorized model, settings, transport and preview mount belonging to a single host session. */
export interface ChatOptions {
  model: DatabaseModel;
  binding: ModelBinding;
  models(): unknown;
  hostFetch: HostFetch;
  turnSettings(): TurnSettings;
  analysisConfig(): Pick<ExtensionConfig, 'analysis' | 'maxNodes'>;
  output: LogChannel;
  /** Optional YAML overlay in the shared output-template format. */
  templateOverride?: string;
  settingName?(key: string): string;
  preview?(): {
    reveal(): void;
    send(message: PreviewMessage, logger: Logger, signal?: AbortSignal): PromiseLike<boolean>;
    clear(logger: Logger): void;
  } | undefined;
}

export interface ChatHandle {
  attachView(view: ChatView): { dispose(): void };
  /** Forward a validated chat action or workbench state report for this model. */
  receive(message: ChatInput): Promise<void>;
  refresh(): void;
  dispose(): void;
}

/** Start a browser session. Dispose it before replacing its account, source or preview mount. */
export function createChat(options: ChatOptions): ChatHandle {
  const logger = Logger.create(options.output, 'AI');
  const session = new AiSession();
  const bundled = resolveAiOutputTemplates(templateSource).value;
  const templates = options.templateOverride ? resolveAiOutputTemplates(options.templateOverride, bundled) : undefined;
  if (templates) logSkippedTemplates(templates, logger);
  if (templates?.incompatibleVersion !== undefined) {
    logger.warn(`Skipped AI templates: schemaVersion ${templates.incompatibleVersion ?? 'missing'}, expected ${AI_TEMPLATE_SCHEMA_VERSION}`);
  }
  session.templateSet = templates?.value ?? bundled;
  bindModelToSession(session, options.model, options.binding);
  const getSession = () => session;
  const runtime = new LineageRuntime({
    environment: 'browser', getSession, logger,
    createRegistry(model, signal, turn) {
      const preview = options.preview?.();
      return buildAiToolRegistry(getSession, options.output, () => preview, {
        isolatedDdlSearch: new URL(searchWorkerUrl, import.meta.url),
        analysisConfig: options.analysisConfig, model, signal, turn,
        authorName: model.identity.name, budget: model.budget,
      });
    },
    capturePreviewClear() {
      const preview = options.preview?.();
      return preview && (() => preview.clear(logger));
    },
  });
  const controller = new ChatController({
    runtime, getSession, logger,
    modelSources: () => ({ environment: 'browser', models: options.models(), hostFetch: options.hostFetch }),
    turnSettings: options.turnSettings, settingName: options.settingName,
  });
  let view: { dispose(): void } | undefined;
  let closed = false;
  function active() {
    if (closed) throw new Error('Chat session is closed.');
  }
  return {
    attachView(mount) {
      active();
      view = controller.attachView(mount);
      return view;
    },
    receive(message) {
      active();
      if (message.type === 'filter-changed' || message.type === 'render-state') {
        syncGraphState(session, message);
        return Promise.resolve();
      }
      return controller.receive(message);
    },
    refresh() { active(); controller.refresh(); },
    dispose() {
      if (closed) return;
      closed = true;
      view?.dispose();
      controller.dispose();
      unbindModel(session);
    },
  };
}
