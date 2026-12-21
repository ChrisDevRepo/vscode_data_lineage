/**
 * Detects provider tool-call notation inside one tool call's text fields. The text is checked,
 * never split or rewritten. A closing tag counts only where an argument or call ends, so the same
 * tag inside quoted XML is ordinary text.
 */
import { REJECTION_CODES } from './rejectionCodes';
import type { TextFault } from './toolErrorEnvelope';

/** One provider's notation: match pattern, attached-argument pattern and cited markers. */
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

/** Rejection content for a tool call whose argument names or text values carry notation. */
export interface ToolCallNotationFault {
  /** Dotted paths of the argument names or values that carry notation, in input order. */
  readonly issuePaths: readonly string[];
  /** One fault per path; its row states the rule broken and the repair. */
  readonly faults: readonly TextFault<typeof REJECTION_CODES.toolCallNotation>[];
}

function notationIn(text: string): Notation | undefined {
  return NOTATIONS.find(notation => notation.pattern.test(text));
}

/** Fault for one argument name (`inKey`) or text value; an attached argument takes `attached`. */
function notationFault(path: readonly PropertyKey[], text: string, notation: Notation, inKey: boolean): TextFault<typeof REJECTION_CODES.toolCallNotation> {
  const attached = inKey || text.slice(0, notation.pattern.exec(text)!.index).trim() === '' ? undefined : notation.attached.exec(text)?.[1];
  return {
    code: REJECTION_CODES.toolCallNotation,
    variant: inKey ? 'key' : attached ? 'attached' : 'value',
    path,
    facts: { markers: notation.markers },
    typed: false,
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
 * Checks every argument name and text value (after the JSON-text decode) for tool-call notation.
 * Returns the rejection content naming each offending path, or `null`.
 */
export function toolCallNotationFault(input: unknown): ToolCallNotationFault | null {
  const found: TextFault<typeof REJECTION_CODES.toolCallNotation>[] = [];
  collect(input, [], found);
  if (found.length === 0) return null;
  return { issuePaths: found.map(fault => (fault.path ?? []).join('.')), faults: found };
}
