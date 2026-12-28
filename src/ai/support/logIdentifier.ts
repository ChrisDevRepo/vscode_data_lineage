/**
 * Bounds provider-controlled identifiers (tool names, call ids, phase labels, field paths) for
 * single-line logs and trace attributes. Unlike the `utils/log.ts` helpers, it adds no omission
 * suffix (a space would break one greppable token) and cuts silently. Matches the bounds in
 * `agent/toolAttempt.ts`.
 */

/** Every character outside the allowed set: letters, digits, `_`, `.`, `:` and `-`. */
const DISALLOWED = /[^A-Za-z0-9_.:-]/g;

/** Behavior for a character outside the allowed set. */
export interface SafeIdentifierOptions {
  /** Substitution text for a disallowed character — pass `''` to strip it instead. */
  readonly replacement: string;
  /** Characters kept from the start of the sanitized value. */
  readonly maxLength: number;
  /** Value returned when sanitizing yields an empty string. */
  readonly fallback: string;
}

/**
 * Replaces or strips every character outside `[A-Za-z0-9_.:-]`, then hard-slices to `maxLength`.
 *
 * @param value - The raw, possibly hostile identifier.
 */
export function safeIdentifier(value: string, options: SafeIdentifierOptions): string {
  return value.replace(DISALLOWED, options.replacement).slice(0, options.maxLength) || options.fallback;
}
