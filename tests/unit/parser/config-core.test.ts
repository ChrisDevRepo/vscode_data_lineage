/**
 * Unit tests for src/configCore.ts — pure YAML config parsing for extension startup.
 *
 * Covers:
 *   parseAiOutputTemplatesYaml — real assets/aiOutputTemplates.yaml parses; every
 *     REQUIRED_AI_TEMPLATE_KEYS entry present with a non-empty instruction; schemaVersion
 *     readable; negative cases (scalar-under-key rejected, bare schemaVersion accepted)
 *   custom parse rules — mistakes and rules of the former format give one warning; debug lines
 *   clampDeclaredNumericSetting — numeric settings are held to their package.json min/max
 */

import { readFileSync } from 'fs';
import { describe, it, expect, vi } from 'vitest';
import { rootPath, linksOfBody } from '../helpers/testUtils';
import {
  clampDeclaredNumericSetting,
  readDeclaredNumericSetting,
  parseAiOutputTemplatesYaml,
  REQUIRED_AI_TEMPLATE_KEYS,
} from '../../../src/configCore';
import { createConfigLoader } from '../../../src/configLoader';
import { AI_TEMPLATE_SCHEMA_VERSION } from '../../../src/ai/session/types';
import { Logger } from '../../../src/utils/log';

describe('custom YAML loading', () => {
  it('uses the configured DMV queries even when the host cannot save the resolved path', async () => {
    const file = (tag: string) => ({
      path: tag,
      read: async () => `version: 1\nqueries: [{name: schema-preview, phase: 1, sql: "SELECT '${tag}' AS schema_name FROM sys.schemas"}]`,
    });
    const loader = createConfigLoader({
      bundled: () => file('bundled'),
      custom: () => ({
        name: 'custom', path: './custom', file: file('custom'),
        remember: async () => { throw new Error('Settings file is read-only'); },
      }),
    });
    expect(await loader.loadDmvQueries()).toEqual([
      { name: 'schema-preview', phase: 1, sql: "SELECT 'custom' AS schema_name FROM sys.schemas" },
    ]);
  });
});

describe('custom parse rules warnings', () => {
  const text = readFileSync(rootPath('assets/defaultParseRules.yaml'), 'utf-8');
  const own = { name: 'own_rule', objects: ['dbo\\.p'], source: 'READ_LATEST (\\S+)' };
  async function load(rules: readonly unknown[], key = 'rules') {
    const warnings: string[] = [], log = vi.fn(), debug = vi.fn();
    const file = (content: string, path = 'rules.yaml') => ({ path, read: async () => content });
    const path = '/private/payroll-rules.yaml';
    const custom = () => ({ name: 'payroll-rules.yaml', path, file: file(JSON.stringify({ [key]: rules }), path) });
    const loaded = await createConfigLoader({ bundled: () => file(text), custom },
      Logger.create({ debug, info: log, warn: log, error: log }, 'Config'),
      { warning: message => { warnings.push(message); }, error: log, info: log }).loadParseRules();
    expect(`${warnings}${log.mock.calls}${debug.mock.calls}`).not.toContain('READ_LATEST');
    return { warnings, rules: loaded!.rules, info: log.mock.calls.flat(), debug: debug.mock.calls.flat() };
  }
  const warningsFor = async (rules: readonly unknown[]) => (await load(rules)).warnings;

  it.each([
    ['Unterminated group', { source: 'READ_LATEST (' }], ['"flags"', { flags: 'gq' }],
    ['"category"', { category: 'sink' }], ['"priority"', { priority: 1 }], ['"enable"', { enable: false }],
    ["'source' or 'target' is missing", { source: undefined }], ['objects', { objects: undefined }],
    ['objects', { objects: [] }], ['name', { name: '' }], ['replace', { replace: 'yes' }],
    ['verify', { verify: 0 }], ['target', { target: '' }],
    ['Invalid escape', { source: 'READ_LATEST\\-\\p{L}' }], ['Invalid property name', { objects: ['dbo\\.\\p{Nope}'] }],
  ])('gives one warning with rule and reason: %s', async (reason, mistake) => {
    const warnings = await warningsFor([{ ...own, ...mistake }]);
    expect(warnings).toEqual([expect.stringContaining('name' in mistake ? 'rule 1' : 'own_rule')]);
    expect(warnings[0]).toContain(reason);
  });

  it('keeps the other rules beside a faulty one', async () => {
    const { rules, warnings } = await load([{ ...own, name: 'broken', source: '(' }, 'no object', own]);
    expect(rules.map(rule => rule.name)).toEqual(['own_rule']);
    expect(warnings).toEqual([expect.stringMatching(/broken: .*rule 2: /)]);
  });

  it('shows the fields of a rule when it leaves out a rule of an old file', async () => {
    const former = ['clean_sql', 'extract_cetas', 'extract_ctas']
      .map(name => ({ name, priority: 1, category: 'source', flags: 'gi', pattern: 'READ_LATEST (\\w+)' }));
    const warnings = await warningsFor(former);
    expect(warnings).toEqual([expect.stringMatching(/clean_sql: .*extract_cetas: .*extract_ctas: /)]);
    expect(warnings[0]).toContain('name, objects, source or target, replace and verify (docs/PARSE_RULES.md)');
  });

  it('warns about a file without a list of rules', async () => {
    const { warnings } = await load([own], 'rule');
    expect(warnings).toEqual([expect.stringContaining('Custom parse rules invalid')]);
    // the shipped file holds no rule, so none stands in
    expect(warnings[0]).not.toContain('built-in');
  });

  it('logs the number of rules and per rule its switches and object entries', async () => {
    const { info, debug } = await load([own, { ...own, name: 'other', replace: true, verify: false, objects: ['a', 'b'] }]);
    expect(info).toContain('[Config] Applied parse rules: 2 loaded from custom, 0 left out');
    expect(info.join(' ')).not.toContain('payroll-rules.yaml');
    expect(debug.join(' ')).toContain('/private/payroll-rules.yaml');
    expect(debug).toEqual(expect.arrayContaining([
      expect.stringContaining('Parse rule own_rule: replace false, verify true, 1 objects entries'),
      expect.stringContaining('Parse rule other: replace true, verify false, 2 objects entries'),
    ]));
  });

  const rule = (category: string, pattern: string, extra = {}) =>
    ({ name: 'own_rule', priority: 60, category, flags: 'gi', pattern, ...extra });
  const narrowed = { ...rule('source', 'NEVER (\\w+)'), name: 'extract_sources_ansi' };
  const strip = { ...rule('preprocessing', 'FROM', { replacement: '' }), name: 'own_strip' };
  it.each([
    ['a switched-off built-in rule', [{ ...narrowed, enabled: false }], ['extract_sources_ansi']],
    ['a narrowed built-in rule', [narrowed], ['extract_sources_ansi']],
    ['an own preprocessing rule', [strip], ['own_strip']],
    ['both', [narrowed, strip], ['extract_sources_ansi', 'own_strip']],
  ])('ignores %s with one notice that names it', async (_case, mine, named) => {
    const { warnings, rules } = await load(mine);
    expect(linksOfBody(rules, 'SELECT * FROM dbo.S2')).toEqual(['s2>p']);
    expect(warnings).toHaveLength(1);
    for (const name of named) expect(warnings[0]).toContain(name);
  });
});

describe('parseAiOutputTemplatesYaml (assets/aiOutputTemplates.yaml)', () => {
  const text = readFileSync(rootPath('assets/aiOutputTemplates.yaml'), 'utf-8');

  it('declares the schemaVersion the loader enforces', () => {
    expect(parseAiOutputTemplatesYaml(text).schemaVersion).toBe(AI_TEMPLATE_SCHEMA_VERSION);
  });

  it('carries every required key with a non-empty string instruction', () => {
    const parsed = parseAiOutputTemplatesYaml(text) as Record<string, unknown>;
    for (const key of REQUIRED_AI_TEMPLATE_KEYS) {
      const entry = parsed[key] as { instruction?: string } | undefined;
      expect(entry, `required key '${key}' present`).toBeTruthy();
      expect(typeof entry?.instruction, `required key '${key}' has a string instruction`).toBe('string');
      expect((entry?.instruction ?? '').trim().length, `required key '${key}' instruction non-empty`).toBeGreaterThan(0);
    }
  });


});

describe('AiOutputTemplatesConfigSchema negative/positive cases', () => {
  it('parses a scalar value under a template key to undefined, so the resolver skips that key alone', () => {
    const parsed = parseAiOutputTemplatesYaml('schemaVersion: 1\nsummary: "just a string"\n');
    expect(Object.hasOwn(parsed, 'summary')).toBe(true);
    expect(parsed.summary).toBeUndefined();
  });

  it.each<[string, string, number]>([
    ['accepts a bare top-level schemaVersion scalar and round-trips it', 'schemaVersion: 2\n', 2],
    ['coerces a string schemaVersion "1" to numeric 1', 'schemaVersion: "1"\n', 1],
  ])('%s', (_name, yamlText, version) => {
    let parsed: ReturnType<typeof parseAiOutputTemplatesYaml> | undefined;
    expect(() => { parsed = parseAiOutputTemplatesYaml(yamlText); }).not.toThrow();
    expect(parsed?.schemaVersion).toBe(version);
  });
});

describe('overlay example in docs/AI_PROMPTS.md', () => {
  it('parses as an overlay and carries a string instruction under each key it sets', () => {
    const doc = readFileSync(rootPath('docs/AI_PROMPTS.md'), 'utf-8');
    const example = /Guidance for a junior DBA[\s\S]*?```yaml\n([\s\S]*?)```/.exec(doc)?.[1];
    expect(example, 'the junior-DBA overlay example is present').toBeDefined();

    const parsed = parseAiOutputTemplatesYaml(example!) as Record<string, { instruction?: unknown }>;
    expect(parsed.schemaVersion, 'the example keeps the scaffolded schemaVersion').toBe(AI_TEMPLATE_SCHEMA_VERSION);
    const keys = Object.keys(parsed).filter((key) => key !== 'schemaVersion');

    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(REQUIRED_AI_TEMPLATE_KEYS as string[], `'${key}' is a template key`).toContain(key);
      expect(typeof parsed[key].instruction, `'${key}' sets instruction, the only field the loader reads`).toBe('string');
    }
  });
});

describe('clampDeclaredNumericSetting', () => {
  it('holds a value outside the declared bounds at the maximum or minimum', () => {
    expect(clampDeclaredNumericSetting('maxNodes', 11000)).toBe(5000);
    expect(clampDeclaredNumericSetting('renderLimit', 10000)).toBe(1500);
    expect(clampDeclaredNumericSetting('overview.threshold', 10000)).toBe(1000);
    expect(clampDeclaredNumericSetting('maxNodes', 1)).toBe(10);
    expect(clampDeclaredNumericSetting('trace.defaultUpstreamLevels', -5)).toBe(0);
  });

  it('rounds a fractional value of an integer setting', () => {
    expect(clampDeclaredNumericSetting('tableStatistics.sampleSize', 1000.5)).toBe(1001);
    expect(clampDeclaredNumericSetting('trace.defaultUpstreamLevels', 2.4)).toBe(2);
  });

  it('reads through readDeclaredNumericSetting with the manifest default for an unset or non-numeric value', () => {
    const cfg = (value: unknown) => ({ get: <T,>() => value as T | undefined });
    expect(readDeclaredNumericSetting(cfg(undefined), 'renderLimit')).toBe(750);
    expect(readDeclaredNumericSetting(cfg('1000'), 'renderLimit')).toBe(750);
    expect(readDeclaredNumericSetting(cfg(99999), 'renderLimit')).toBe(1500);
  });

  it('passes an in-range value, an unset value and an undeclared key through unchanged', () => {
    expect(clampDeclaredNumericSetting('renderLimit', 750)).toBe(750);
    expect(clampDeclaredNumericSetting('renderLimit', undefined)).toBeUndefined();
    expect(clampDeclaredNumericSetting('notDeclared', 123456)).toBe(123456);
  });
});
