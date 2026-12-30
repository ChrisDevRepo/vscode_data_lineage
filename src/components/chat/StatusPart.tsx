import { ChatMarkdown } from '../markdown/ChatMarkdown';
import { Spinner } from '../ui/Spinner';

/** The turn's current progress label, with a spinner. */
export function StatusPart({ label }: { label: string }) {
  return (
    <div role="status" className="text-muted-foreground flex items-center gap-2 py-1 text-xs">
      <Spinner className="h-3 w-3" />
      <span>{label}</span>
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
