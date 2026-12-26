import { useState, useRef, useCallback, useEffect } from 'react';
import {
  useFloating,
  useInteractions,
  useListNavigation,
  useDismiss,
  useClick,
  flip,
  shift,
  offset,
  autoUpdate,
  type Placement,
} from '@floating-ui/react';

/** Internal event name for dropdown orchestration. */
const DROPDOWN_OPEN_EVENT = 'ln:dropdown:open';

/**
 * Floating UI dropdown state. Opening one dispatches a window event that closes the others.
 */
export function useDropdown(placement: Placement = 'bottom-start') {
  const [isOpen, setIsOpen] = useState(false);
  const idRef = useRef<symbol>(Symbol());

  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);
  const toggle = useCallback(() => setIsOpen(prev => !prev), []);

  useEffect(() => {
    if (isOpen) {
      window.dispatchEvent(new CustomEvent(DROPDOWN_OPEN_EVENT, { detail: idRef.current }));
    }
  }, [isOpen]);

  useEffect(() => {
    const onOtherOpen = (e: Event) => {
      if ((e as CustomEvent<symbol>).detail !== idRef.current) setIsOpen(false);
    };
    window.addEventListener(DROPDOWN_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(DROPDOWN_OPEN_EVENT, onOtherOpen);
  }, []);

  const { refs, floatingStyles, context } = useFloating({
    open: isOpen,
    onOpenChange: setIsOpen,
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
    ],
  });

  const dismiss = useDismiss(context);
  const click = useClick(context, { toggle: false }); // toggle handled manually

  const { getReferenceProps, getFloatingProps } = useInteractions([dismiss, click]);

  return {
    isOpen,
    open,
    close,
    toggle,
    refs,
    floatingStyles,
    context,
    getReferenceProps,
    getFloatingProps,
  };
}

/** A dropdown whose menu items use roving focus. */
export function useMenuDropdown() {
  const dropdown = useDropdown();
  const items = useRef<Array<HTMLElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const navigation = useListNavigation(dropdown.context, {
    listRef: items, activeIndex, onNavigate: setActiveIndex, loop: true,
  });
  const nav = useInteractions([navigation]);
  return { dropdown, items, activeIndex, nav };
}
