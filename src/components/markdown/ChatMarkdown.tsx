import 'katex/dist/katex.min.css';
import { useMemo, useRef } from 'react';
import { renderAiMarkdown } from './renderAiMarkdown';
import { useHost } from '../../contexts/HostContext';
import { useMarkdownLinks } from './useMarkdownLinks';
import { useSqlColorizing } from './useSqlColorizing';

/** Host markdown rendered with `renderAiMarkdown`, Monaco SQL colors and shared link handling. */
export function ChatMarkdown({ text }: { text: string }) {
  const openExternal = !!useHost().actions?.openExternal;
  const html = useMemo(() => renderAiMarkdown(text, { sectionIds: false, openExternal }), [text, openExternal]);
  const mdRef = useRef<HTMLDivElement | null>(null);
  useSqlColorizing(mdRef, html);
  const links = useMarkdownLinks();

  return (
    <div
      ref={mdRef}
      className="ln-ai-description-md ln-ai-description-font-0"
      onClick={links.onClick}
      onAuxClick={links.onAuxClick}
      onKeyDown={links.onKeyDown}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
