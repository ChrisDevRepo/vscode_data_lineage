import { type RefObject, createContext, useCallback, useContext, useEffect, useRef } from 'react';
import { DEFAULT_SHORTCUTS, SHORTCUT_KEYS, type AppShortcutId, hasShortcutModifier, isTextEntryTarget, isTextEntryTargetWithContent } from '../ui/keyboardShortcuts';

/** Hosts may restrict graph actions for both shortcut registration and Help. */
export const ShortcutContext = createContext(DEFAULT_SHORTCUTS);

/** Registers a documented shortcut only when supported by this host. */
export function useAppShortcut(
  id: AppShortcutId,
  callback: () => void,
  preventDefault = false,
  options: KeyboardShortcutOptions = {},
): void {
  const supported = useContext(ShortcutContext);
  useKeyboardShortcut(SHORTCUT_KEYS[id], callback, preventDefault, {
    ...options, active: supported.has(id) && options.active !== false,
  });
}

/** Tuning knobs for one {@link useKeyboardShortcut} registration. */
interface KeyboardShortcutOptions {
  /**
   * Higher runs first. When several active, unblocked registrations match a key (Esc closing a
   * picker vs. exiting the mode), only the highest-priority one fires. Default: `0`.
   */
  priority?: number;
  /**
   * Lets the text-entry guard pass when the focused field is empty, so a step-back shortcut can
   * exit a mode once the field has nothing to clear. Default `false`: any text-entry focus blocks.
   */
  allowEmptyTextEntry?: boolean;
  /** Registers the shortcut only while `true`; toggling adds or removes it. Default: `true`. */
  active?: boolean;
}

/** Restricts document shortcuts to events originating in this embedded graph. */
export const ShortcutRoot = createContext<RefObject<HTMLElement | null> | null>(null);

/** Return focus to the owning graph when a transient control containing focus unmounts. */
export function useShortcutFocusReturn() {
  const root = useContext(ShortcutRoot);
  return useCallback((element: HTMLElement | null) => {
    if (!element || !root) return;
    return () => {
      const scope = root.current;
      if (scope?.contains(element) && element.contains(element.ownerDocument.activeElement)) {
        scope.focus({ preventScroll: true });
      }
    };
  }, [root]);
}

interface RegisteredShortcut {
  root: RefObject<HTMLElement | null> | null;
  keys: string[];
  priority: number;
  preventDefault: boolean;
  isBlocked: (target: EventTarget | null) => boolean;
  invoke: () => void;
}

/** Each document arbitrates its own shortcuts, including when a host embeds a graph in a frame. */
const registrations = new WeakMap<Document, Set<RegisteredShortcut>>();

function dispatch(this: Document, e: KeyboardEvent): void {
  if (e.defaultPrevented || hasShortcutModifier(e)) return;
  const entries = registrations.get(this);
  if (!entries) return;
  const key = e.key.toLowerCase();
  const path = e.composedPath();
  let winner: RegisteredShortcut | null = null;
  for (const entry of entries) {
    if (!entry.keys.includes(key)) continue;
    if (entry.root && (!entry.root.current || !path.includes(entry.root.current))) continue;
    if (entry.isBlocked(e.target)) continue;
    if (!winner || entry.priority > winner.priority) winner = entry;
  }
  if (!winner) return;
  if (winner.preventDefault) e.preventDefault();
  winner.invoke();
}

function registerShortcut(doc: Document, entry: RegisteredShortcut): () => void {
  let entries = registrations.get(doc);
  if (!entries) {
    entries = new Set();
    registrations.set(doc, entries);
    doc.addEventListener('keydown', dispatch);
  }
  entries.add(entry);
  return () => {
    if (entries.delete(entry) && entries.size === 0) {
      doc.removeEventListener('keydown', dispatch);
      registrations.delete(doc);
    }
  };
}

/**
 * Registers global keyboard shortcuts in the document.
 *
 * All registrations share one `document` `keydown` listener. Matching is case-insensitive and skips
 * Ctrl/Cmd/Alt chords, so bare letters never collide with Ctrl+C. A match is blocked while a
 * text-entry surface has focus; `allowEmptyTextEntry` blocks only while it holds content. Only the
 * highest-{@link KeyboardShortcutOptions.priority} unblocked match fires.
 *
 * @param key - Key or keys that trigger the callback, compared case-insensitively against
 *   `KeyboardEvent.key`.
 * @param callback - Runs when a matching key is pressed and this registration wins.
 * @param preventDefault - Call `e.preventDefault()` when this registration wins. Defaults to
 *   `false`.
 * @param options - Priority, the text-entry guard relaxation, and whether the registration is
 *   active.
 *
 * @example
 * ```tsx
 * useKeyboardShortcut('Escape', () => setIsOpen(false), true);
 * useKeyboardShortcut('Escape', unpinColumn, false, { priority: 10, active: !!pinnedColumn });
 * ```
 */
export function useKeyboardShortcut(
  key: string | string[],
  callback: () => void,
  preventDefault = false,
  options: KeyboardShortcutOptions = {},
): void {
  const root = useContext(ShortcutRoot);
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  const { priority = 0, allowEmptyTextEntry = false, active = true } = options;
  const keysDep = Array.isArray(key) ? key.join('\0') : key;

  useEffect(() => {
    if (!active) return;
    const keys = (Array.isArray(key) ? key : [key]).map(k => k.toLowerCase());
    const entry: RegisteredShortcut = {
      root,
      keys,
      priority,
      preventDefault,
      isBlocked: (target) => (allowEmptyTextEntry ? isTextEntryTargetWithContent(target) : isTextEntryTarget(target)),
      invoke: () => callbackRef.current(),
    };
    return registerShortcut(root?.current?.ownerDocument ?? document, entry);
  }, [root, keysDep, preventDefault, priority, allowEmptyTextEntry, active]);
}
