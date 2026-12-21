import React from 'react';

/**
 * Highlights case-insensitive occurrences of `query` in `text` with a `<mark>` tag, for search
 * results. By default highlights the first match for queries of at least 2 characters; pass
 * `all = true` to highlight every occurrence.
 *
 * @returns A {@link React.ReactNode} with match(es) highlighted, or the original text.
 */
export function highlightText(text: string, query: string | undefined, all = false): React.ReactNode {
  if (!query || (!all && query.length < 2)) return text;
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  if (!all) {
    const idx = lower.indexOf(qLower);
    if (idx === -1) return text;
    return (
      <>
        {text.slice(0, idx)}
        <mark className="ln-mark">
          {text.slice(idx, idx + query.length)}
        </mark>
        {text.slice(idx + query.length)}
      </>
    );
  }
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let idx = lower.indexOf(qLower);
  let key = 0;
  while (idx >= 0) {
    if (idx > lastIdx) parts.push(text.slice(lastIdx, idx));
    parts.push(<mark key={key++} className="ln-mark">{text.slice(idx, idx + query.length)}</mark>);
    lastIdx = idx + query.length;
    idx = lower.indexOf(qLower, lastIdx);
  }
  if (parts.length === 0) return text;
  if (lastIdx < text.length) parts.push(text.slice(lastIdx));
  return parts;
}
