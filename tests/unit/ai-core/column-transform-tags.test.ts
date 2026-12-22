/**
 * The direct and indirect column tags have one owner: `COLUMN_TRANSFORM_DIRECTION` in the code
 * names the tags and the line each draws. The template says what each tag means; its text and its
 * comment list the tags and must stay equal to the code.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BUNDLED_OUTPUT_DEFINITIONS } from '../../../src/ai/prompting/outputDefinitions';
import { COLUMN_TRANSFORM_CLASSES, COLUMN_TRANSFORM_DIRECTION } from '../../../src/engine/shared/bridgeContract';
import { rootPath } from '../helpers/testUtils';

const tagsOf = (direction: 'DIRECT' | 'INDIRECT') => COLUMN_TRANSFORM_CLASSES.filter(tag => COLUMN_TRANSFORM_DIRECTION[tag] === direction);

describe('column transform tags', () => {
  it('names each tag of the code under its role in the built-in text', () => {
    const [direct, indirect] = BUNDLED_OUTPUT_DEFINITIONS.column_transform_classes.split('Indirect ');
    const named = (text: string | undefined) => COLUMN_TRANSFORM_CLASSES.filter(tag => text?.includes(tag));
    expect(named(direct)).toEqual(tagsOf('DIRECT'));
    expect(named(indirect)).toEqual(tagsOf('INDIRECT'));
  });

  it('keeps the comment of the template listing the direct and indirect tags equal to the code', () => {
    const yaml = readFileSync(rootPath('assets', 'aiOutputTemplates.yaml'), 'utf8');
    const comment = /^ {2}# Direct tags: (.+?)\. Indirect tags: (.+?)\.[^\n]*\n {2}column_transform_classes:/m.exec(yaml);
    expect(comment, 'the comment above column_transform_classes lists the tags').not.toBeNull();
    expect(comment![1].split(', ')).toEqual(tagsOf('DIRECT'));
    expect(comment![2].split(', ')).toEqual(tagsOf('INDIRECT'));
  });
});
