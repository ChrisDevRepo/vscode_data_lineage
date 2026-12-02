/**
 * Detection of tool-call notation inside one tool call. A model reply can deliver a text argument
 * (or an argument name) with the arguments that follow it still attached in the provider's call
 * notation; the text is checked, never split or rewritten, and the call is rejected at the field
 * carrying the notation. A closing tag counts only where an argument or the call ends there, so the
 * same tag inside quoted XML is ordinary text.
 */
import { REJECTION_CODES } from './rejectionCodes';
import { makeRejection, type TextFault } from './toolErrorEnvelope';

/**
 * One provider's tool-call notation inside a text: the start of a named argument or call, the end of
 * a call, or the end of an argument followed by one of those or by the end of the text; with the
 * argument name it attaches and the markers stated in the rejection.
 */
interface Notation {
  readonly pattern: RegExp;
  readonly attached: RegExp;
  readonly markers: string;
}

const NOTATIONS: readonly Notation[] = [
  {
    pattern: /<parameter\s+name="[A-Za-z_]\w*"\s*>|<invoke\s+name="[^"]*"\s*>|<\/invoke>|<\/parameter>(?=\s*(?:<parameter\s+name="|<\/invoke>|$))/,
    attached: /<parameter\s+name="([A-Za-z_]\w*)"\s*>/,
    markers: '`<parameter name=…>`, `</parameter>`, `<invoke name=…>`, `</invoke>`',
  },
  {
    pattern: /<arg_key>[A-Za-z_]\w*<\/arg_key>|<\/arg_key>(?=\s*<arg_value>)|<\/arg_value>(?=\s*(?:<arg_key>|<\/tool_call>|$))/,
    attached: /<arg_key>([A-Za-z_]\w*)<\/arg_key>/,
    markers: '`<arg_key>`, `</arg_key>`, `<arg_value>`, `</arg_value>`',
  },
];

/**
 * The rejection content for one tool call whose argument names or text values carry tool-call
 * notation.
 */
export interface ToolCallNotationFault {
  /** Dotted paths of the argument names or values that carry notation, in input order. */
  readonly issuePaths: readonly string[];
  /** One line per path stating the rule broken. */
  readonly reason: string;
  /** One repair sentence per path. */
  readonly hint: string;
}

function notationIn(text: string): Notation | undefined {
  return NOTATIONS.find(notation => notation.pattern.test(text));
}

/**
 * The fault of one argument name (`inKey`) or text value that carries notation: a value's repair
 * names the argument attached after its text, if any.
 */
function notationFault(path: readonly PropertyKey[], text: string, notation: Notation, inKey: boolean): TextFault<typeof REJECTION_CODES.toolCallNotation> {
  const attached = inKey || text.slice(0, notation.pattern.exec(text)!.index).trim() === '' ? undefined : notation.attached.exec(text)?.[1];
  return {
    code: REJECTION_CODES.toolCallNotation,
    variant: inKey ? 'key' : attached ? 'attached' : 'value',
    path,
    facts: { markers: notation.markers },
    typed: false,
    ...(attached ? { echo: { attached } } : {}),
  };
}

function collect(value: unknown, path: readonly PropertyKey[], found: TextFault<typeof REJECTION_CODES.toolCallNotation>[]): void {
  if (typeof value === 'string') {
    const notation = notationIn(value);
    if (notation) found.push(notationFault(path, value, notation, false));
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collect(item, [...path, index], found));
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const notation = notationIn(key);
      if (notation) found.push(notationFault([...path, key], key, notation, true));
      else collect(item, [...path, key], found);
    }
  }
}

/**
 * Checks every argument name and text value of one tool call's arguments (as received, after the
 * JSON-text decode) for tool-call notation; returns the rejection content naming each offending path, or `null`.
 */
export function toolCallNotationFault(input: unknown): ToolCallNotationFault | null {
  const found: TextFault<typeof REJECTION_CODES.toolCallNotation>[] = [];
  collect(input, [], found);
  if (found.length === 0) return null;
  const { reason, hint } = makeRejection({ code: REJECTION_CODES.toolCallNotation, faults: found, hintGroup: 'each' });
  return { issuePaths: found.map(fault => (fault.path ?? []).join('.')), reason, hint: hint! };
}
