/** Compares a shown approval card with the stated one and words the Change that corrects it. */
import type { ApprovalWorkload, StatedCard } from './gatePolicy';

type DepthSide = ApprovalWorkload['depthIntent']['upstream'];

/** The Change that corrects a shown card, and the fields it names. */
export interface CardCorrection {
  readonly fields: readonly string[];
  readonly instruction: string;
}

const SIDES = ['upstream', 'downstream'] as const;
const EXCLUSIONS = { excludeSchemas: 'schemas', excludeTypes: 'object types', excludeNodeIds: 'objects' } as const;

/**
 * A side as the user tells it apart. "None" and "all levels" have no number that could bind, so
 * either spelling of exactness is equal there.
 */
function sideText({ levels, exactness }: DepthSide): string {
  if (levels === 0) return 'none';
  if (levels === 'all') return 'all levels';
  const count = `${levels} level${levels === 1 ? '' : 's'}`;
  return exactness === 'exact' ? `exactly ${count}` : `about ${count}, may grow`;
}

/** The stated sides whose depth `shown` does not meet. */
function wrongSides(stated: StatedCard, shown: ApprovalWorkload) {
  return SIDES.filter((side) => {
    const depth = stated.depthIntent?.[side];
    return depth && sideText(depth) !== sideText(shown.depthIntent[side]);
  });
}

/**
 * One value for every spelling of a field: names compare without brackets and case, lists without
 * order.
 */
function comparable(value: unknown, caseSensitive: boolean | undefined): unknown {
  if (Array.isArray(value)) return value.map((item) => comparable(item, caseSensitive)).sort();
  if (typeof value !== 'string') return value;
  const bare = value.replace(/[[\]]/g, '');
  return caseSensitive ? bare : bare.toLowerCase();
}

/**
 * The fields of `stated` that `shown` does not meet.
 * @internal test seam: a case runner checks stored cards with it.
 */
export function cardDifferences(stated: StatedCard, shown: ApprovalWorkload): string[] {
  const { caseSensitive, afterChange: _later, ...fields } = stated;
  return (Object.keys(fields) as Array<keyof typeof fields>).filter((key) => {
    const value = fields[key];
    if (value === undefined) return false;
    if (key === 'depthIntent') return wrongSides(stated, shown).length > 0;
    return JSON.stringify(comparable(value, caseSensitive)) !== JSON.stringify(comparable(shown[key], caseSensitive));
  });
}

/**
 * The Change for a shown card that differs from the stated one, in a user's words and naming only
 * what is wrong; `null` for a right card.
 */
export function cardCorrection(stated: StatedCard, shown: ApprovalWorkload): CardCorrection | null {
  const fields = cardDifferences(stated, shown);
  if (!fields.length) return null;
  const wrong = (...keys: string[]) => keys.some((key) => fields.includes(key));
  const columns = stated.targetColumns ?? [];
  const depth = stated.depthIntent ?? {};
  const sides = wrong('depthIntent') ? wrongSides(stated, shown) : wrong('direction') ? SIDES.filter((side) => depth[side]) : [];
  const text = [
    ...(wrong('origin') ? [`Start at ${stated.origin}.`] : []),
    ...(!wrong('analysisMode', 'targetColumns') ? []
      : stated.analysisMode === 'bb' ? ['Trace whole objects instead of columns, with no target columns.']
        : [columns.length ? `Trace the column${columns.length > 1 ? 's' : ''} ${columns.join(', ')}.` : 'Trace the columns I asked for instead of whole objects.']),
    ...sides.map((side) => `Depth ${side}: ${sideText(depth[side]!)}.`),
    ...(Object.keys(EXCLUSIONS) as Array<keyof typeof EXCLUSIONS>).filter((key) => wrong(key))
      .map((key) => (stated[key]?.length ? `Exclude only these ${EXCLUSIONS[key]}: ${stated[key].join(', ')}.` : `Exclude no ${EXCLUSIONS[key]}.`)),
    'Keep the rest of the card as it is.',
  ];
  return { fields, instruction: text.join(' ') };
}

/**
 * The card a turn is expected to show: the one stated for it. On a turn that states none, a card
 * that takes a declared answer is the nearest earlier stated one, a card without an answer is none.
 * After `changes` declared Changes of the turn, and on a later turn, it is the card stated for it.
 */
export function statedCard(cards: readonly (StatedCard | null)[], turn: number, answered: boolean, changes = 0): StatedCard | null {
  const own = cards[turn], card = own ?? (answered ? cards.slice(0, turn).filter((earlier) => earlier !== null).at(-1) : null) ?? null;
  return card?.afterChange?.slice(0, own ? changes : undefined).at(-1) ?? card;
}
