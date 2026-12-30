import { type PropsWithChildren } from 'react';
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  ComposerPrimitive,
  ErrorPrimitive,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
} from '@assistant-ui/react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  MoreHorizontalIcon,
  RotateCwIcon,
  SquareIcon,
} from 'lucide-react';
import { TooltipIconButton } from './vendor/components/assistant-ui/elements/tooltip-icon-button';
import { Button } from './vendor/components/ui/button';
import { cn } from './vendor/lib/utils';
import { ChatMarkdown } from '../markdown/ChatMarkdown';
import { useChatContext } from './ChatContext';
import { ChatFollowups } from './ChatFollowups';
import { TurnActivity } from './StatusPart';
import { awaitingApproval, retryOffer } from './chatStore';

const ungroupedParts = groupPartByType({});

/** Renders the host's text chat, with model and command controls supplied by the pane. */
export function ChatThread({ children }: PropsWithChildren) {
  const isEmpty = useAuiState(s => s.thread.isEmpty);
  return (
    <ThreadPrimitive.Root
      className="aui-root aui-thread-root bg-background @container flex h-full flex-col"
      style={{
        ['--thread-max-width' as string]: '44rem',
        ['--composer-bg' as string]: 'color-mix(in oklab, var(--color-muted) 30%, transparent)',
        ['--composer-radius' as string]: '1rem',
        ['--composer-padding' as string]: '8px',
      }}
    >
      <ThreadPrimitive.Viewport
        turnAnchor="top"
        data-slot="aui_thread-viewport"
        className="relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll scroll-smooth"
      >
        <div className={cn(
          'mx-auto flex w-full max-w-(--thread-max-width) flex-1 flex-col px-4 pt-4',
          isEmpty && 'justify-center',
        )}>
          {isEmpty && (
            <div className="mb-4 flex flex-col gap-1 px-2">
              <p className="text-sm font-semibold">Data Lineage Assistant</p>
              <p className="text-muted-foreground text-xs">Ask about the lineage of the loaded project.</p>
            </div>
          )}
          <div data-slot="aui_message-group" className="mb-14 flex flex-col gap-y-6 empty:hidden">
            <ThreadPrimitive.Messages>
              {({ message }) => message.role === 'user' ? <UserMessage /> : <AssistantMessage />}
            </ThreadPrimitive.Messages>
          </div>
          <ThreadPrimitive.ViewportFooter className={cn(
            'aui-thread-viewport-footer bg-background flex flex-col gap-4 overflow-visible pb-4 md:pb-6',
            !isEmpty && 'sticky bottom-0 mt-auto rounded-t-(--composer-radius)',
          )}>
            <ThreadPrimitive.ScrollToBottom asChild>
              <TooltipIconButton
                tooltip="Scroll to bottom"
                variant="outline"
                className="aui-thread-scroll-to-bottom dark:border-border dark:bg-background dark:hover:bg-accent absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible"
              >
                <ArrowDownIcon />
              </TooltipIconButton>
            </ThreadPrimitive.ScrollToBottom>
            <ChatFollowups />
            <TurnActivity />
            <ChatComposer>{children}</ChatComposer>
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}

function ChatComposer({ children }: PropsWithChildren) {
  const waiting = awaitingApproval(useChatContext().state);
  const canCancel = useAuiState(s => s.composer.canCancel);
  const isSending = useAuiState(s =>
    s.composer.submission !== undefined && !(s.thread.isRunning && s.thread.capabilities.cancel),
  );
  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
      <div
        data-slot="aui_composer-shell"
        className="border-foreground/10 focus-within:border-foreground/25 flex w-full cursor-text flex-col gap-2 rounded-(--composer-radius) border bg-(--composer-bg) p-(--composer-padding) transition-[border-color]"
      >
        <ComposerPrimitive.Input
          placeholder={waiting ? 'Waiting for your approval above' : 'Send a message...'}
          className="aui-composer-input caret-primary max-h-48 min-h-10 w-full resize-none bg-transparent px-2.5 py-1 text-base leading-6 outline-none"
          rows={1}
          autoFocus={false}
          enterKeyHint="send"
          aria-label="Message input"
        />
        <div className="aui-composer-action-wrapper relative flex items-center justify-between">
          <div className="aui-composer-action-start flex min-w-0 items-center gap-1.5">
            {children}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {canCancel ? (
              <ComposerPrimitive.Cancel asChild>
                <Button
                  type="button"
                  variant="default"
                  size="icon"
                  className="aui-composer-cancel size-7 rounded-full"
                  aria-label={waiting ? 'Stop' : isSending ? 'Cancel sending' : 'Stop generating'}
                >
                  <SquareIcon className="aui-composer-cancel-icon size-3.5 fill-current" />
                </Button>
              </ComposerPrimitive.Cancel>
            ) : (
              <ComposerPrimitive.Send asChild>
                <TooltipIconButton
                  tooltip="Send message"
                  side="bottom"
                  type="button"
                  variant="default"
                  size="icon"
                  className="aui-composer-send size-7 rounded-full"
                  aria-label="Send message"
                >
                  <ArrowUpIcon className="aui-composer-send-icon size-4" />
                </TooltipIconButton>
              </ComposerPrimitive.Send>
            )}
          </div>
        </div>
      </div>
    </ComposerPrimitive.Root>
  );
}

function UserMessage() {
  return (
    <MessagePrimitive.Root
      data-slot="aui_user-message-root"
      data-role="user"
      className="fade-in slide-in-from-bottom-1 animate-in grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [contain-intrinsic-size:auto_200px] [content-visibility:auto] [&:where(>*)]:col-start-2"
    >
      <div className="aui-user-message-content-wrapper relative col-start-2 min-w-0">
        <div className="aui-user-message-content peer bg-muted text-foreground rounded-(--composer-radius) px-4 py-2 wrap-break-word empty:hidden">
          <MessagePrimitive.Parts />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function AssistantMessage() {
  return (
    <MessagePrimitive.Root
      data-slot="aui_assistant-message-root"
      data-role="assistant"
      className="fade-in slide-in-from-bottom-1 animate-in relative -mb-7.5 pb-7.5 duration-150 [contain-intrinsic-size:auto_200px] [content-visibility:auto]"
    >
      <div data-slot="aui_assistant-message-content" className="text-foreground px-2 leading-relaxed wrap-break-word">
        <MessagePrimitive.GroupedParts groupBy={ungroupedParts}>
          {({ part }) => {
            if (part.type === 'text') return <ChatMarkdown text={part.text} />;
            if (part.type === 'indicator') return <WorkingIndicator />;
            return null; // Registered tool UIs own the gate card and progress line.
          }}
        </MessagePrimitive.GroupedParts>
        <MessageError />
      </div>
      <div data-slot="aui_assistant-message-footer" className="ms-2 flex min-h-7.5 items-center pt-1.5">
        <AssistantActions />
      </div>
    </MessagePrimitive.Root>
  );
}

function WorkingIndicator() {
  return awaitingApproval(useChatContext().state) ? null : (
    <span data-slot="aui_assistant-message-indicator" className="animate-pulse font-sans" aria-label="Assistant is working">●</span>
  );
}

function MessageError() {
  const text = useAuiState(s => {
    const status = s.message.status;
    return status?.type === 'incomplete' && status.reason === 'error' && typeof status.error === 'string'
      ? status.error
      : undefined;
  });
  if (text === undefined) return null;
  return (
    <ErrorPrimitive.Root className="aui-message-error-root group/error border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border p-3 text-sm dark:text-red-200">
      <div className="aui-message-error-message min-w-0 flex-1 [&_.ln-ai-description-md]:text-inherit!">
        <ChatMarkdown text={text} />
      </div>
    </ErrorPrimitive.Root>
  );
}

function AssistantActions() {
  const { state } = useChatContext();
  const offersRetry = useAuiState(s => s.message.id) === retryOffer(state)?.answerId;
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-assistant-action-bar-root text-muted-foreground animate-in fade-in -ms-1 flex gap-1 duration-200"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="Copy">
          <AuiIf condition={s => s.message.isCopied}>
            <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
          </AuiIf>
          <AuiIf condition={s => !s.message.isCopied}>
            <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      {offersRetry && (
        // Disabled during a turn, while the chat loads and without a model: it could only fail.
        <AuiIf condition={s => !s.thread.isDisabled}>
          <ActionBarPrimitive.Reload asChild>
            <TooltipIconButton tooltip="Try again">
              <RotateCwIcon />
            </TooltipIconButton>
          </ActionBarPrimitive.Reload>
        </AuiIf>
      )}
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton tooltip="More" className="data-[state=open]:bg-accent">
            <MoreHorizontalIcon />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          sideOffset={6}
          className="aui-action-bar-more-content bg-popover text-popover-foreground data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:animate-out data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] overflow-hidden rounded-xl border p-1.5"
        >
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className="aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none">
              <DownloadIcon className="size-4" />
              Export as Markdown
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
    </ActionBarPrimitive.Root>
  );
}
