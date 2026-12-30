import { Fragment, useMemo, useState } from 'react';
import {
  AssistantRuntimeProvider,
  AuiConfig,
  ComposerPrimitive,
  Tools,
  useExternalStoreRuntime,
  type AppendMessage,
  type DirectiveFormatter,
  type ThreadMessageLike,
  type Toolkit,
  type TriggerAdapter,
  type TriggerItem,
} from '@assistant-ui/react';
import { ModelSelector } from './vendor/components/assistant-ui/elements/model-selector.aui';
import { useModelSelectorContext } from './vendor/components/assistant-ui/elements/model-selector';
import { CommandItem } from './vendor/components/ui/command';
import type { ModelOption } from './vendor/components/assistant-ui/utils/model-selection';
import { CHAT_COMMANDS, NO_AVAILABLE_MODELS, NO_MODEL_MESSAGE } from '../../engine/shared/chatContract';
import { ChatContext, useChatContext } from './ChatContext';
import { ChatThread } from './ChatThread';
import { GateCard, GATE_TOOL, type GateArgs } from './GateCard';
import { NoticePart, StatusPart } from './StatusPart';
import { retryOffer, type ChatMessage, type ChatPart, type ChatState } from './chatStore';
import { useChat } from './useChat';
import { Tooltip } from '../ui/Tooltip';

const STATUS_TOOL = 'lineage_status';
const NOTICE_TOOL = 'lineage_notice';

/**
 * Gate card, progress line and notice render as tool-call parts. `human` shows the card outside
 * the tool group; `backend` tools are not executed here, the host owns every turn.
 */
const NO_PARAMETERS = { type: 'object' } as const;
const TOOLKIT: Toolkit = {
  [GATE_TOOL]: { type: 'human', parameters: NO_PARAMETERS, render: ({ args }) => <GateCard args={args as GateArgs} /> },
  [STATUS_TOOL]: { type: 'backend', display: 'standalone', render: ({ args }) => <StatusPart label={String(args.label)} /> },
  [NOTICE_TOOL]: { type: 'backend', display: 'standalone', render: ({ args }) => <NoticePart message={String(args.message)} /> },
};
const AUI_CONFIG = AuiConfig({ tools: Tools({ toolkit: TOOLKIT }) });

/**
 * Maps store parts to the library's content parts. The turn's error is not content.
 * @internal
 */
export function toContent(parts: readonly ChatPart[], turnId: string): Exclude<ThreadMessageLike['content'], string> {
  return parts.flatMap((part, index): Exclude<ThreadMessageLike['content'], string> => {
    switch (part.type) {
      case 'text':
        return [{ type: 'text', text: part.text }];
      case 'status':
        return [{ type: 'tool-call', toolCallId: `${turnId}:status`, toolName: STATUS_TOOL, args: { label: part.label } }];
      case 'gate':
        return [{
          type: 'tool-call',
          toolCallId: part.gateId,
          toolName: GATE_TOOL,
          args: {
            turnId,
            gateId: part.gateId,
            summary: part.summary,
            ...(part.fullPlan ? { fullPlan: part.fullPlan } : {}),
            ...(part.replacesAnalysis ? { replacesAnalysis: true } : {}),
            ...(part.decision ? { decision: part.decision } : {}),
          },
          // A decided gate is a finished call; an open one waits on the user.
          ...(part.decision === undefined ? {} : { result: part.decision }),
        }];
      case 'notice':
        // Parts before a notice never go away, so its index names it for good.
        return [{ type: 'tool-call', toolCallId: `${turnId}:notice:${index}`, toolName: NOTICE_TOOL, args: { message: part.message }, result: true }];
      case 'error':
        return [];
    }
  });
}

/**
 * Maps a store message to the library's message shape; an error part becomes the message's error
 * status, a stopped turn its cancelled status.
 * @internal
 */
export function toThreadMessage(message: ChatMessage): ThreadMessageLike {
  const error = message.parts.filter(part => part.type === 'error').at(-1);
  return {
    id: message.id,
    role: message.role,
    content: toContent(message.parts, message.id),
    ...(error?.type === 'error' ? { status: { type: 'incomplete', reason: 'error', error: error.message } }
      : message.cancelled ? { status: { type: 'incomplete', reason: 'cancelled' } } : {}),
  };
}

function textOf(message: AppendMessage): string {
  return message.content.map(part => (part.type === 'text' ? part.text : '')).join('');
}

/**
 * The host has answered and offers no model, so a send could only fail.
 * @internal
 */
export function modelsMissing(state: ChatState): boolean {
  return state.ready && state.models.length === 0;
}

/** A model command row: it closes the picker and sends the command to the host. */
function ManageRow({ value, command, label }: { value: string; command: string; label: string }) {
  const { actions } = useChatContext();
  const { setOpen } = useModelSelectorContext();
  return <CommandItem value={value} onSelect={() => { setOpen(false); actions.modelCommand(command); }}>{label}</CommandItem>;
}

/** A group with more models than this, such as a provider's whole catalogue, opens folded. */
const FOLD_ABOVE = 20;

/**
 * The model rows of one group; a folded one opens with the model in use. Its toggle row comes
 * first and stays mounted, so the keyboard highlight stays on it, one row above the first model.
 */
function GroupModels({ id, models, selectedId }: { id: string; models: readonly ModelOption[]; selectedId: string }) {
  const [open, setOpen] = useState(false);
  const folds = models.length > FOLD_ABOVE;
  const shown = open || !folds ? models : models.filter(model => model.id === selectedId);
  return (
    <>
      {folds && <CommandItem value={`show-${id}`} onSelect={() => setOpen(!open)}>{open ? 'Show fewer models' : `Show all ${models.length} models`}</CommandItem>}
      {shown.map(model => <ModelSelector.Item key={model.id} model={model} title={model.name} />)}
    </>
  );
}

/**
 * Model picker in the composer's action row. Long names are cut with an ellipsis and keep the full
 * text in the title. With no model configured, shows the notice and the Add model button.
 * @internal
 */
export function ComposerControls() {
  const { state, actions } = useChatContext();
  const groups = useMemo(() => [...state.groups].sort((a, b) => a.order - b.order).map(group => ({
    ...group,
    models: state.models.filter(model => model.group === group.id).map((model): ModelOption => ({ id: model.id, name: model.name })),
  })).filter(group => group.models.length > 0), [state.groups, state.models]);
  const models = useMemo(() => groups.flatMap(group => group.models), [groups]);
  if (modelsMissing(state)) {
    const { live } = state;
    return (
      <div className="flex flex-col items-start gap-1">
        <p className="text-muted-foreground text-xs">{state.readOnlyCatalog ? NO_AVAILABLE_MODELS : live ? live.emptyNotice : NO_MODEL_MESSAGE}</p>
        {!state.readOnlyCatalog && !live && (
          <button type="button" className="ln-btn-ghost rounded-sm px-2 py-1 text-xs" onClick={() => actions.modelCommand('add')}>Add model</button>
        )}
      </div>
    );
  }
  if (models.length === 0) return null;
  if (state.readOnlyCatalog && models.length === 1) {
    return (
      <span className="min-w-0 truncate px-2.5 text-xs font-medium" title={models[0].name}>
        {models[0].name}
      </span>
    );
  }
  return (
    <ModelSelector.Root
      models={models}
      value={state.selectedModelId}
      onValueChange={actions.selectModel}
    >
      <div className="flex min-w-0 flex-wrap items-center">
        <ModelSelector.Trigger variant="ghost" size="sm" className="max-w-full min-w-0" title={models.find(model => model.id === state.selectedModelId)?.name} />
      </div>
      <ModelSelector.Content>
        <ModelSelector.List>
          {groups.map(({ id, heading, manage, models: inGroup }, index) => (
            <Fragment key={id}>
              {index > 0 && <ModelSelector.Separator />}
              <ModelSelector.Group heading={heading} data-group={id}>
                <GroupModels id={id} models={inGroup} selectedId={state.selectedModelId} />
                {!state.readOnlyCatalog && manage && <ManageRow value={`${manage.command}-${id}`} command={manage.command} label={manage.label} />}
              </ModelSelector.Group>
            </Fragment>
          ))}
          {!state.readOnlyCatalog && groups.some(({ manage }) => !manage) && (
            <>
              <ModelSelector.Separator />
              <ManageRow value="manage-models" command="manage" label="Manage models…" />
            </>
          )}
        </ModelSelector.List>
      </ModelSelector.Content>
    </ModelSelector.Root>
  );
}

const COMMAND_ITEMS: readonly TriggerItem[] = CHAT_COMMANDS.map(({ id, description }) => ({ id, type: 'command', label: id, description }));

/** A flat list of the host's commands, narrowed by what follows the slash. */
const COMMAND_ADAPTER: TriggerAdapter = {
  categories: () => [],
  categoryItems: () => [],
  search: query => COMMAND_ITEMS.filter(item => item.id.startsWith(query.toLowerCase())),
};

/**
 * A picked command goes into the composer as the plain text the host parses; Enter then sends it.
 */
const COMMAND_FORMATTER: DirectiveFormatter = {
  serialize: item => `/${item.id}`,
  parse: text => [{ kind: 'text', text }],
};

/** The command list the library opens above the composer when the text starts a `/` word. */
function CommandPopover() {
  return (
    <ComposerPrimitive.TriggerPopover
      char="/"
      adapter={COMMAND_ADAPTER}
      className="bg-popover text-popover-foreground border-foreground/10 absolute bottom-full left-0 z-10 mb-14 w-64 rounded-lg border p-1 shadow-md"
    >
      <ComposerPrimitive.TriggerPopover.Directive formatter={COMMAND_FORMATTER} />
      <ComposerPrimitive.TriggerPopoverItems>
        {items => items.map((item, index) => (
          <ComposerPrimitive.TriggerPopoverItem
            key={item.id}
            item={item}
            index={index}
            className="data-[highlighted]:bg-accent flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-xs"
          >
            <span className="font-mono font-medium">/{item.label}</span>
            <span className="text-muted-foreground truncate">{item.description}</span>
          </ComposerPrimitive.TriggerPopoverItem>
        ))}
      </ComposerPrimitive.TriggerPopoverItems>
    </ComposerPrimitive.TriggerPopover>
  );
}

/** The composer's action-row slot: the model controls and the command popover. */
function ComposerExtra() {
  return (
    <>
      <ComposerControls />
      <CommandPopover />
    </>
  );
}

/**
 * Renders host frames from `useChat` on assistant-ui primitives over an external-store runtime.
 * User actions post back to the host.
 */
export default function ChatPane({ onCollapse }: { onCollapse?: () => void } = {}) {
  const chat = useChat();
  const { state, actions } = chat;
  const isRunning = state.turnId !== undefined;
  const runtime = useExternalStoreRuntime<ChatMessage>({
    messages: state.messages,
    isRunning,
    isDisabled: isRunning || !state.ready || modelsMissing(state),
    convertMessage: toThreadMessage,
    onNew: async (message) => { actions.send(textOf(message)); },
    onCancel: async () => { actions.cancel(); },
    // Try again, offered on the last answer only: the same question as a new turn.
    onReload: async () => {
      const retry = retryOffer(state);
      if (retry) actions.send(retry.text);
    },
  });
  return (
    <ChatContext.Provider value={chat}>
      <AssistantRuntimeProvider runtime={runtime} config={AUI_CONFIG}>
        <div className="flex h-full min-h-0 flex-col">
          <div className="ln-ai-description-header">
            <span className="ln-ai-description-title text-[10px] font-semibold ln-text-muted uppercase tracking-wide">
              Chat
            </span>
            <div className="ln-ai-description-actions">
              <button type="button" className="ln-btn-ghost rounded-sm px-2 py-0.5 text-xs" onClick={actions.newChat}>New chat</button>
              {onCollapse && (
                <Tooltip content="Hide chat">
                  <button
                    type="button"
                    className="ln-ai-description-close"
                    onClick={onCollapse}
                    aria-label="Hide chat"
                  >
                    {'\u25B6'}
                  </button>
                </Tooltip>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <ComposerPrimitive.TriggerPopoverRoot>
              <ChatThread><ComposerExtra /></ChatThread>
            </ComposerPrimitive.TriggerPopoverRoot>
          </div>
          <div className="text-muted-foreground flex items-center justify-between px-3 py-1 text-xs" data-slot="chat-transport-footer">
            <span>{state.ready ? `Mode: ${state.live?.label ?? 'Direct API key'}` : ''}</span>
          </div>
        </div>
      </AssistantRuntimeProvider>
    </ChatContext.Provider>
  );
}
