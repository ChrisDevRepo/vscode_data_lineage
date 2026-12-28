/**
 * Esc step-back priorities, highest first. Help outranks unpinning a column or closing a local
 * picker, which outrank exiting the mode (the hook's default priority).
 */
export const ESC_PRIORITY = {
  help: 20,
  overlay: 10,
} as const;

/** KeyboardEvent bindings in Help display order. */
export const SHORTCUT_KEYS = {
  quickJump: '/',
  fitView: 'f',
  openHelp: '?',
  toggleSchemaView: 's',
  hideExpandedSchemaClusters: 'h',
  excludeHighlightedNode: 'Delete',
  exitMode: 'Escape',
  aiSectionPrevious: '[',
  aiSectionNext: ']',
} as const;

/** Stable IDs for host-configurable graph and report shortcuts. */
export type AppShortcutId = keyof typeof SHORTCUT_KEYS;

/** Default shortcuts for a host that uses the shared graph bindings. */
export const DEFAULT_SHORTCUTS: ReadonlySet<AppShortcutId> =
  new Set(Object.keys(SHORTCUT_KEYS) as AppShortcutId[]);

/** User-facing descriptions of the bindings. */
export const SHORTCUT_DESCRIPTIONS: Record<AppShortcutId, string> = {
  quickJump: 'Focus Quick Jump',
  fitView: 'Fit the graph to the viewport',
  openHelp: 'Open Help',
  toggleSchemaView: 'Toggle Schema View when the control is available',
  hideExpandedSchemaClusters: 'Show or hide schema clusters in Expanded Schema View',
  excludeHighlightedNode: 'Exclude the selected object in the plain graph',
  exitMode: 'Step back one level in the current graph mode',
  aiSectionPrevious: 'Previous numbered section in the focused AI report pane',
  aiSectionNext: 'Next numbered section in the focused AI report pane',
};

/** Keycap text shared by Help and control hints. */
export function shortcutCaption(id: AppShortcutId): string {
  const key = SHORTCUT_KEYS[id];
  if (key === 'Escape') return 'Esc';
  return key.length === 1 ? key.toUpperCase() : key;
}

/** Shift is not a blocking modifier: bindings such as `?` need it to be typed. */
export function hasShortcutModifier(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

/** A choice input does not capture typing. DOM constructors come from the target's own window. */
function blocksTypingShortcut(target: EventTarget | null, onlyWithContent: boolean): boolean {
  const view = (target as Node | null)?.ownerDocument?.defaultView;
  if (!view || !(target instanceof view.HTMLElement)) return false;
  if (target instanceof view.HTMLInputElement) {
    if (target.type === 'checkbox' || target.type === 'radio') return false;
    return !onlyWithContent || target.value.length > 0;
  }
  if (target instanceof view.HTMLTextAreaElement) return !onlyWithContent || target.value.length > 0;
  return target.isContentEditable && (!onlyWithContent || !!target.textContent);
}

/** Whether a text entry owns bare keys while focused. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  return blocksTypingShortcut(target, false);
}

/** Whether a text entry has content to clear before a step-back shortcut can run. */
export function isTextEntryTargetWithContent(target: EventTarget | null): boolean {
  return blocksTypingShortcut(target, true);
}
