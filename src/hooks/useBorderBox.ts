import { useCallback, useRef } from 'react';
import { panelBorderBox } from '../utils/panelBorderBox';

/**
 * Ref that reports the element's border box on every change. An element in a hidden page measures
 * 0 and is not reported.
 */
export function useBorderBox(onSize: (size: { width: number; height: number }) => void) {
  const latest = useRef(onSize);
  latest.current = onSize;
  return useCallback((element: HTMLElement | null) => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const size = panelBorderBox(entry);
      if (size.width > 0 && size.height > 0) latest.current(size);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
}
