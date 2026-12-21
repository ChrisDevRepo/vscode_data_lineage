/**
 * Termination contract for user-supplied parse-rule regexes.
 *
 * Every consumer of `rule.pattern` scans or rewrites the whole SQL body, so the global flag is a
 * termination condition rather than a style preference: `extractExternalRefs` scans with `exec` and
 * would never advance `lastIndex`, and a preprocessing `replace` would rewrite only the first
 * occurrence. `validateRule` is the single place that can reject the rule before either happens.
 */

import { readFileSync } from 'fs';
import * as yaml from 'js-yaml';
import { describe, it, expect } from 'vitest';
import { compileParseRules, extractExternalRefs, parseSqlBody, type RawParseRulesConfig } from '../../../src/engine/sqlBodyParser';
import { rootPath } from '../helpers/testUtils';

function externalRefRule(flags: string): RawParseRulesConfig {
  return {
    rules: [{
      name: 'scan_openrowset',
      enabled: true,
      priority: 50,
      category: 'external_ref',
      kind: 'openrowset',
      pattern: "\\bOPENROWSET\\s*\\(\\s*BULK\\s+'([^']+)'",
      flags,
      description: 'test rule',
    }],
  };
}

describe('parse rule regex flags', () => {
  it('rejects a rule whose flags omit the global flag', () => {
    const result = compileParseRules(externalRefRule('i'));

    expect(result.loaded).toBe(0);
    expect(result.skipped).toEqual(['scan_openrowset']);
    expect(result.errors[0]).toContain('scan_openrowset');
    expect(result.errors[0]).toContain("must include 'g'");
    expect(result.usedDefaults).toBe(true);
  });

  it('rejects empty flags for the same reason', () => {
    const result = compileParseRules(externalRefRule(''));

    expect(result.loaded).toBe(0);
    expect(result.errors[0]).toContain("must include 'g'");
  });

  it('accepts the same rule once the global flag is present', () => {
    const result = compileParseRules(externalRefRule('gi'));

    expect(result.loaded).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it.each(['g', 'gu', 'gv'])('advances zero-width matches through Unicode SQL under flags=%s', (flags) => {
    const result = compileParseRules({ rules: [{
      name: 'conditional_zero_width', priority: 1, category: 'source',
      pattern: '\\bFROM\\s+(\\w+\\.\\w+)|(?=.)|(?<=X)$', flags,
      description: 'Captures a reference alongside conditional zero-width branches.',
    }] });
    expect(result.loaded).toBe(1);
    expect(parseSqlBody(result.rules, '🚀 SELECT * FROM dbo.Match;X').sources).toEqual(['[dbo].[match]']);
  });

  it('retains the validated global rule when the caller reuses its configuration object', () => {
    const rule = { name: 'snapshot_source', priority: 1, category: 'source', pattern: '\\bFROM\\s+(\\w+\\.\\w+)', flags: 'g', description: 'Source references.' };
    const { rules, loaded } = compileParseRules({ rules: [rule] });
    expect(loaded).toBe(1);
    rule.flags = 'i';
    expect(parseSqlBody(rules, 'SELECT * FROM dbo.First; SELECT * FROM dbo.Last;').sources).toEqual(['[dbo].[first]', '[dbo].[last]']);
  });

  const valid = externalRefRule('gi').rules![0] as unknown as Record<string, unknown>;
  it.each([
    ['not an object', 'x', 'not an object'],
    ['a missing name', { ...valid, name: '' }, "missing 'name'"],
    ['a missing pattern', { ...valid, pattern: '' }, "missing 'pattern'"],
    ['an unknown category', { ...valid, category: 'sink' }, "invalid category 'sink'"],
    ['an external_ref rule without kind', { ...valid, kind: '' }, "require a non-empty 'kind'"],
    ['a missing priority', { ...valid, priority: '50' }, "missing or invalid 'priority'"],
    ['missing flags', { ...valid, flags: undefined }, "missing 'flags'"],
    ['an empty-matching pattern', { ...valid, pattern: 'a*' }, 'matches empty string'],
    ['an uncompilable pattern', { ...valid, pattern: '(' }, 'invalid regex'],
  ])('rejects %s', (_title, rule, error) => {
    const result = compileParseRules({ rules: [rule] } as unknown as RawParseRulesConfig);

    expect(result.loaded).toBe(0);
    expect(result.errors[0]).toContain(error);
  });

  it('falls back to defaults when the rules array is missing', () => {
    const result = compileParseRules({} as RawParseRulesConfig);

    expect(result.errors).toEqual(['YAML missing "rules" array']);
    expect(result.usedDefaults).toBe(true);
  });

  it('leaves every shipped rule loadable', () => {
    const result = loadParseRulesResult();

    expect(result.skipped).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.usedDefaults).toBe(false);
    expect(result.loaded).toBeGreaterThan(0);
  });
});

describe('extractExternalRefs', () => {
  it('terminates and deduplicates over a body with many matches', () => {
    const rules = compileParseRules(externalRefRule('gi')).rules;
    const body = Array.from(
      { length: 5000 },
      (_, i) => `SELECT * FROM OPENROWSET(BULK 'https://acct.blob.core.windows.net/d/f${i}.parquet', FORMAT='PARQUET') AS r${i}`,
    ).join('\n');

    const refs = extractExternalRefs(rules, body);

    expect(refs).toHaveLength(5000);
    expect(refs[0].kind).toBe('openrowset');
    expect(new Set(refs.map(r => r.url)).size).toBe(5000);
  });

  it('reports a repeated reference once', () => {
    const rules = compileParseRules(externalRefRule('gi')).rules;
    const line = "SELECT * FROM OPENROWSET(BULK 'https://acct.blob.core.windows.net/d/same.parquet', FORMAT='PARQUET') AS r";

    const refs = extractExternalRefs(rules, `${line}\n${line}\n${line}`);

    expect(refs).toHaveLength(1);
    expect(refs[0].url).toContain('same.parquet');
  });
});

/** Loads the shipped YAML through the same entry point and returns its diagnostics. */
function loadParseRulesResult() {
  const rulesYaml = readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8');
  return compileParseRules(yaml.load(rulesYaml) as RawParseRulesConfig);
}
