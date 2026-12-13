import { useEffect, type RefObject } from 'react';

/**
 * Colors the SQL blocks `renderAiMarkdown` marked inside `ref`'s element. The Monaco tokenizer the
 * detail view already bundles is loaded only when a block exists; `.mtk*` token classes read
 * `--ln-sql-*` CSS variables directly so theme changes re-theme colored blocks without mutating
 * Monaco's global editor theme. Re-runs when `html` changes (a new description, or one more
 * streamed chat delta) or `active` turns on, since a collapsed body is not mounted.
 */
export function useSqlColorizing(ref: RefObject<HTMLElement | null>, html: string, active = true): void {
  useEffect(() => {
    const root = ref.current;
    if (!active || !root?.querySelector('code[data-lang="sql"]')) return;
    let disposed = false;
    void import('./colorizeSql').then(({ colorizeSqlBlocks }) => {
      if (disposed) return;
      void colorizeSqlBlocks(root);
    });
    return () => { disposed = true; };
  }, [ref, html, active]);
}
