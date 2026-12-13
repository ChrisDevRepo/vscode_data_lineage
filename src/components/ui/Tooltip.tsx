import { memo, useState, isValidElement, cloneElement, type ReactNode, type ReactElement, type Ref } from 'react';
import {
  useFloating,
  useInteractions,
  useHover,
  useFocus,
  useDismiss,
  useMergeRefs,
  offset,
  flip,
  shift,
  autoUpdate,
} from '@floating-ui/react';
import { FloatingPortal } from '@floating-ui/react';

interface TooltipProps {
  content: string | ReactNode;
  children: ReactNode;
  /** Delay before showing tooltip in ms. Default: 600 */
  delay?: number;
  /** Allow multi-line content (pre-wrap). Default: false */
  multiline?: boolean;
  /** Max width in px for multiline tooltips. Default: 320 */
  maxWidth?: number;
  /** Preferred placement. Default: 'bottom' */
  placement?: 'top' | 'bottom' | 'left' | 'right';
  /** Merge ref + props onto the single child element (no wrapper span). Default: false */
  asChild?: boolean;
  /** Extra CSS class on the floating tooltip element (e.g. 'ln-tooltip--wizard'). */
  className?: string;
}

/**
 * Themed tooltip replacing native `title` attributes, using `--ln-*` CSS variables for light, dark
 * and HC themes.
 */
export const Tooltip = memo(function Tooltip({
  content,
  children,
  delay = 600,
  multiline = false,
  maxWidth = 320,
  placement = 'bottom',
  asChild = false,
  className: extraClass,
}: TooltipProps) {
  const [isOpen, setIsOpen] = useState(false);

  const { refs, floatingStyles, context } = useFloating({
    open: isOpen,
    onOpenChange: setIsOpen,
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(6),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
    ],
  });

  const hover = useHover(context, { delay: { open: delay, close: 0 }, move: false });
  const focus = useFocus(context);
  // The focused control's menu or dialog owns Escape even when its tooltip is visible.
  const dismiss = useDismiss(context, { bubbles: { escapeKey: true } });

  const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss]);

  const child = asChild && isValidElement(children)
    ? (children as ReactElement<Record<string, unknown> & { ref?: Ref<Element> }>)
    : null;
  const mergedRef = useMergeRefs([refs.setReference, child?.props.ref]);
  const trigger = child
    ? cloneElement(child, {
      ...getReferenceProps(child.props),
      ref: mergedRef,
    })
    : (
      <span ref={refs.setReference} {...getReferenceProps()} style={{ display: 'inline-flex', alignItems: 'center' }}>
        {children}
      </span>
    );

  return (
    <>
      {trigger}
      <FloatingPortal>
        {isOpen && (
          <div
            ref={refs.setFloating}
            role="tooltip"
            style={{
              ...floatingStyles,
              ...(typeof content !== 'string'
                ? { whiteSpace: 'normal', overflowWrap: 'break-word', maxWidth }
                : multiline
                  ? { whiteSpace: 'pre-wrap', overflowWrap: 'break-word', maxWidth, minWidth: Math.min(200, maxWidth) }
                  : {}),
            }}
            className={`ln-tooltip${extraClass ? ` ${extraClass}` : ''}`}
            {...getFloatingProps()}
          >
            {content}
          </div>
        )}
      </FloatingPortal>
    </>
  );
});
