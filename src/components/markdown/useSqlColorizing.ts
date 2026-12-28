import { useEffect, type RefObject } from 'react';
import { useHostDiagnostics } from '../../hooks/useHostDiagnostics';
import { errorMessage } from '../../utils/errorMessage';

/** Lazy-loads the SQL tokenizer for marked blocks when the HTML or `active` changes. Colors come
* from CSS. */
export function useSqlColorizing(ref: RefObject<HTMLElement | null>, html: string, active = true): void {
  const { webLog } = useHostDiagnostics();
  useEffect(() => {
    const root = ref.current;
    if (!active || !root?.querySelector('code[data-lang="sql"]')) return;
    let disposed = false;
    void import('./colorizeSql')
      .then(({ colorizeSqlBlocks }) => (disposed ? undefined : colorizeSqlBlocks(root)))
      .catch((err: unknown) => {
        webLog('AI', 'warn', 'SQL colorizing failed');
        webLog('AI', 'debug', `SQL colorizing error: ${errorMessage(err)}`);
      });
    return () => { disposed = true; };
  }, [ref, html, active, webLog]);
}
