/** The shipped rule file and the files a body reads, each listed once. */

import { readFileSync } from 'fs';
import * as yaml from 'js-yaml';
import { describe, it, expect } from 'vitest';
import { compileParseRules, type RawParseRulesConfig } from '../../../src/engine/sqlBodyParser';
import { extractExternalRefs } from '../helpers/bodyNames';
import { PARSE_RULES, rootPath } from '../helpers/testUtils';

describe('parse rule file', () => {
  it('ships a rule file that loads and holds no active rule', () => {
    const rulesYaml = readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8');
    const result = compileParseRules(yaml.load(rulesYaml) as RawParseRulesConfig);

    expect(result.errors).toEqual([]);
    expect(result.rules).toEqual([]);
  });
});

describe('extractExternalRefs', () => {
  it('terminates and deduplicates over a body with many matches', () => {
    const body = Array.from(
      { length: 5000 },
      (_, i) => `SELECT * FROM OPENROWSET(BULK 'https://acct.blob.core.windows.net/d/f${i}.parquet', FORMAT='PARQUET') AS r${i}`,
    ).join('\n');

    const refs = extractExternalRefs(PARSE_RULES, body);

    expect(refs).toHaveLength(5000);
    expect(refs[0].kind).toBe('openrowset');
    expect(new Set(refs.map(r => r.url)).size).toBe(5000);
  });

  it('reports a repeated reference once', () => {
    const line = "SELECT * FROM OPENROWSET(BULK 'https://acct.blob.core.windows.net/d/same.parquet', FORMAT='PARQUET') AS r";

    const refs = extractExternalRefs(PARSE_RULES, `${line}\n${line}\n${line}`);

    expect(refs).toHaveLength(1);
    expect(refs[0].url).toContain('same.parquet');
  });
});
