import { useCallback, useEffect, useRef, useState } from 'react';
import { ThreadPrimitive, useAui } from '@assistant-ui/react';
import { useChatContext } from './ChatContext';

const suggestionClass = 'aui-thread-followup-suggestion border-foreground/10 hover:bg-foreground/[0.03] hover:border-foreground/25 rounded-md border px-2.5 py-1 text-sm whitespace-nowrap transition-colors ease-in motion-reduce:transition-none';

/** Renders host follow-ups as composer prompts or host actions, with fades at clipped edges. */
export function ChatFollowups() {
  const { state: { followups, turnId }, actions } = useChatContext();
  const aui = useAui();
  const scrollRef = useRef<HTMLDivElement>(null);
  const rtl = useRef(false);
  const [maskImage, setMaskImage] = useState<string>();
  const visible = followups.length > 0 && (!turnId || followups.every(item => item.offerId));

  const updateFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // RTL scrollLeft starts at zero and goes negative, so the magnitude is used.
    const fromStart = Math.abs(el.scrollLeft);
    const fromEnd = el.scrollWidth - el.clientWidth - fromStart;
    const left = rtl.current ? fromEnd : fromStart;
    const right = rtl.current ? fromStart : fromEnd;
    const leftStop = left > 1 ? 'transparent, black 2rem' : 'black';
    const rightStop = right > 1 ? 'black calc(100% - 2rem), transparent' : 'black';
    setMaskImage(`linear-gradient(to right, ${leftStop}, ${rightStop})`);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!visible || !el?.firstElementChild) return;
    rtl.current = getComputedStyle(el).direction === 'rtl';
    updateFades();
    const observer = new ResizeObserver(updateFades);
    observer.observe(el);
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [visible, updateFades]);

  if (!visible) return null;
  return (
    <div
      ref={scrollRef}
      onScroll={updateFades}
      className="aui-thread-followup-suggestions -my-1 w-full [scrollbar-width:none] overflow-x-auto py-1 [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
      style={{ maskImage, WebkitMaskImage: maskImage }}
    >
      <div className="mx-auto flex min-h-8 w-max items-center gap-2 px-0.5">
        {followups.map(({ label, prompt, offerId }) => turnId && offerId ? (
          // A live turn disables the composer but can still accept an opaque host action.
          <button type="button" key={offerId} className={suggestionClass} onClick={() => actions.followup(offerId)}>
            {label}
          </button>
        ) : (
          <ThreadPrimitive.Suggestion
            key={offerId ?? label}
            className={suggestionClass}
            prompt={prompt}
            send
            onClick={offerId ? event => {
              event.preventDefault();
              actions.followup(offerId);
              aui.composer.setText('');
            } : undefined}
          >
            {label}
          </ThreadPrimitive.Suggestion>
        ))}
      </div>
    </div>
  );
}
