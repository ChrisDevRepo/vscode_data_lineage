/**
 * Shared bounding for provider-controlled identifiers (tool names, call ids, phase labels, field
 * paths) embedded in single-line debug logs and trace attributes. Distinct from the `utils/log.ts`
 * truncation helpers (`trunc`, `LOG_TRUNC_*`), which preview prose and mark the cut with an
 * omission suffix that would embed a space into what must stay one greppable token. This helper
 * sanitizes the character set (so the value cannot break a single-line log format) and hard-bounds
 * the length with a silent cut, matching the call sites it consolidates (the tool-call id and
 * tool-name bounds in `agent/toolAttempt.ts`).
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
 * Bounds a provider-controlled identifier for a single-line log or trace attribute: replaces (or
 * strips) every character outside `[A-Za-z0-9_.:-]`, then hard-slices to `maxLength`.
 *
 * @param value - The raw, possibly hostile identifier.
 * @param options - Replacement, length and empty-result behavior for this call site.
 */
export function safeIdentifier(value: string, options: SafeIdentifierOptions): string {
  return value.replace(DISALLOWED, options.replacement).slice(0, options.maxLength) || options.fallback;
}
