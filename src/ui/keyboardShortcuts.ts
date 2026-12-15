/**
 * Esc step-back order: one `useKeyboardShortcut` priority per overlay level, highest first. A lower
 * level never fires while a higher one is active and unblocked: Help outranks unpinning a column or
 * closing a local picker, which outrank exiting the mode. The mode-exit registration uses the
 * hook's default priority.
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

/** Shift may be needed to type a binding such as `?`. */
export function hasShortcutModifier(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

/** A checkbox or radio is a choice, not a place the user is typing. */
function isChoiceInput(target: EventTarget): boolean {
  return target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio');
}

/**
 * True for a text-entry surface (`input`, `textarea`, `contenteditable`; not checkbox or radio).
 * The single guard for {@link useKeyboardShortcut} and the app-level handlers so bare-key shortcuts
 * never fire while typing; do not re-check element types inline.
 */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || isChoiceInput(target)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
}

/**
 * True for a text-entry surface that currently holds content. A step-back shortcut (Esc) uses it
 * instead of {@link isTextEntryTarget}: the first press clears the field (its own handler), and
 * only an empty field lets the shortcut step back out of the mode.
 */
export function isTextEntryTargetWithContent(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || isChoiceInput(target)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return target.value.length > 0;
  return target.isContentEditable && (target.textContent?.length ?? 0) > 0;
}
