import { useEffect, useState } from 'react';
import { ChatMarkdown } from '../markdown/ChatMarkdown';
import { Spinner } from '../ui/Spinner';
import { useChatContext } from './ChatContext';

/** The turn's current progress label, with a spinner. */
export function StatusPart({ label }: { label: string }) {
  return (
    <div role="status" className="text-muted-foreground flex items-center gap-2 py-1 text-xs">
      <Spinner className="h-3 w-3" />
      <span>{label}</span>
    </div>
  );
}

/** How long one thinking signal is shown when no further one follows. */
const THINKING_SHOWN_MS = 10_000;

/**
 * The working time of the running turn and whether its model is thinking. It has its own line, so
 * it stays while the status line comes and goes.
 */
export function TurnActivity() {
  const { turnId, startedAt, waitingSince, thinkingAt } = useChatContext().state;
  if (turnId === undefined || startedAt === undefined) return null;
  return <TurnClock key={turnId} startedAt={startedAt} waitingSince={waitingSince} thinkingAt={thinkingAt} />;
}

/** The time is in no live region, so a screen reader does not read it out each second. */
function TurnClock({ startedAt, waitingSince, thinkingAt }: { startedAt: number; waitingSince?: number; thinkingAt?: number }) {
  const [, setTicks] = useState(0);
  // Restarted when an approval moves the start, so the seconds keep turning on time.
  useEffect(() => {
    const timer = setInterval(() => setTicks(ticks => ticks + 1), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const now = Date.now();
  const seconds = Math.max(0, Math.floor(((waitingSince ?? now) - startedAt) / 1000));
  const thinking = thinkingAt !== undefined && now - thinkingAt < THINKING_SHOWN_MS;
  return (
    <div data-slot="chat-turn-activity" className="text-muted-foreground flex items-center gap-2 px-2 text-xs">
      <span role="timer" aria-label="Working time" className="tabular-nums">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
      </span>
      <span role="status">{thinking && 'Thinking'}</span>
    </div>
  );
}

/** A failure the turn goes on from, announced in the place where it happened. */
export function NoticePart({ message }: { message: string }) {
  return (
    <div role="alert" className="ln-status-warning my-2 rounded-md p-3 text-sm">
      <ChatMarkdown text={message} />
    </div>
  );
}
