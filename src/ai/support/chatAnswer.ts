/**
 * Outcome of handing a preview to the result panel: `delivered` (the webview rendered it; the user
 * sees the graph and description), `no_panel` (no panel open; the preview was not shown),
 * `post_failed` (the panel did not confirm a complete render).
 */
export type PreviewDelivery = 'delivered' | 'no_panel' | 'post_failed';

/**
 * Chat-channel answer from a presented result's parts and the preview's delivery outcome. A
 * `delivered` preview is on screen, so chat carries the summary only. Otherwise the chat has no
 * "Show in Graph" button, so it carries the summary and the unaltered description (or summary,
 * intro and closing without one). Blank parts are skipped. A leading thematic break on `closing`
 * is dropped, since nothing precedes it in chat.
 *
 * @returns The chat answer body, or null when no part carries text.
 */
export function buildChatAnswer(parts: {
  readonly summary?: string | null;
  readonly intro?: string | null;
  readonly closing?: string | null;
  readonly description?: string | null;
}, delivery: PreviewDelivery): string | null {
  const text = (part?: string | null): string => (part ?? '').trim();
  const summary = text(parts.summary);
  if (delivery === 'delivered' && summary) return summary;
  const description = text(parts.description);
  if (delivery !== 'delivered' && description) return [summary, description].filter(Boolean).join('\n\n');
  const closing = (parts.closing ?? '').replace(/^\s*-{3,}\s*(?:\r?\n|$)/, '');
  const body = [summary, text(parts.intro), text(closing)].filter(part => part.length > 0);
  return body.length > 0 ? body.join('\n\n') : null;
}
