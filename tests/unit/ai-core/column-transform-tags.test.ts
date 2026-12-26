/**
 * The direct and indirect column tags have one owner: `COLUMN_TRANSFORM_DIRECTION` in the code
 * names the tags and the line each draws. The template says what each tag means; its text lists the
 * tags and must stay equal to the code.
 */
import { describe, expect, it } from 'vitest';
import { BUNDLED_OUTPUT_DEFINITIONS } from '../../../src/ai/prompting/outputDefinitions';
import { COLUMN_TRANSFORM_CLASSES, COLUMN_TRANSFORM_DIRECTION } from '../../../src/engine/shared/bridgeContract';

const tagsOf = (direction: 'DIRECT' | 'INDIRECT') => COLUMN_TRANSFORM_CLASSES.filter(tag => COLUMN_TRANSFORM_DIRECTION[tag] === direction);

describe('column transform tags', () => {
  it('names each tag of the code under its role in the built-in text', () => {
    const [direct, indirect] = BUNDLED_OUTPUT_DEFINITIONS.column_transform_classes.split('Indirect ');
    const named = (text: string | undefined) => COLUMN_TRANSFORM_CLASSES.filter(tag => text?.includes(tag));
    expect(named(direct)).toEqual(tagsOf('DIRECT'));
    expect(named(indirect)).toEqual(tagsOf('INDIRECT'));
  });
});
