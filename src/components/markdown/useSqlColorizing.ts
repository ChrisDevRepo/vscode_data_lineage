import { useEffect, type RefObject } from 'react';
import { useWebviewDiagnostics } from '../../hooks/useWebviewDiagnostics';
import { errorMessage } from '../../utils/errorMessage';

/**
 * Loads the SQL tokenizer for marked blocks when Markdown changes or its body becomes active.
 * Token spans follow the host's colors through CSS.
 */
export function useSqlColorizing(ref: RefObject<HTMLElement | null>, html: string, active = true): void {
  const { webLog } = useWebviewDiagnostics();
  useEffect(() => {
    const root = ref.current;
    if (!active || !root?.querySelector('code[data-lang="sql"]')) return;
    let disposed = false;
    void import('./colorizeSql')
      .then(({ colorizeSqlBlocks }) => (disposed ? undefined : colorizeSqlBlocks(root)))
      .catch((err: unknown) => webLog('AI', 'warn', `SQL colorizing failed: ${errorMessage(err)}`));
    return () => { disposed = true; };
  }, [ref, html, active, webLog]);
}
