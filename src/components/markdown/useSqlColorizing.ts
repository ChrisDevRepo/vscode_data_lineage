import { useEffect, type RefObject } from 'react';
import { useWebviewDiagnostics } from '../../hooks/useWebviewDiagnostics';
import { errorMessage } from '../../utils/errorMessage';

/**
 * Colors the SQL blocks `renderAiMarkdown` marked inside `ref`'s element. The Monaco tokenizer the
 * detail view already bundles is loaded only when a block exists; `.mtk*` token classes read
 * `--ln-sql-*` CSS variables directly so theme changes re-theme colored blocks. Colorizing still
 * sets Monaco's global editor theme (`Colorizer.colorizeElement` calls `themeService.setTheme`).
 * Re-runs when `html` changes (a new description, or one more
 * streamed chat delta) or `active` turns on, since a collapsed body is not mounted.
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
