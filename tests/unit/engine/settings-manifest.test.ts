/**
 * Verifies VS Code setting defaults against runtime constants.
 */

import { readFileSync } from 'fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { describe, it, expect } from 'vitest';
import { rootPath } from '../helpers/testUtils';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import {
  automaticContinuation,
  settingGroups,
  settingsFromValues,
  type SettingDeclaration,
  type SettingDependency,
} from '../../../src/configCore';

type ManifestSetting = {
  type?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  enum?: string[];
  order?: number;
  markdownDescription?: string;
};

type ManifestConfigSection = {
  id?: string;
  title: string;
  properties: Record<string, ManifestSetting>;
};

const OMITTED_FROM_CATALOG = new Set([
  'database.connections',
  'ai.provider',
  'ai.models',
  'parseRulesFile',
  'dmvQueriesFile',
  'excludePatterns',
  'ai.outputTemplateFile',
]);

const CONTINUATION_KEY = 'ai.automaticContinuationInterval';

const FORBIDDEN_BUNDLE_STRINGS = [
  'sqllogin',
  'entraid',
  'secretstorage',
  'vscode-lm',
  'copilot',
  'vs code',
  'database.connections',
  'accountid',
  'tenantid',
];

const runtimeDefaults: Record<string, unknown> = {
  'dataLineageViz.excludePatterns': DEFAULT_CONFIG.excludePatterns,
  'dataLineageViz.maxNodes': DEFAULT_CONFIG.maxNodes,
  'dataLineageViz.dmvQueryTimeout': DEFAULT_CONFIG.dmvQueryTimeout,
  'dataLineageViz.layout.direction': DEFAULT_CONFIG.layout.direction,
  'dataLineageViz.layout.rankSeparation': DEFAULT_CONFIG.layout.rankSeparation,
  'dataLineageViz.layout.nodeSeparation': DEFAULT_CONFIG.layout.nodeSeparation,
  'dataLineageViz.layout.edgeAnimation': DEFAULT_CONFIG.layout.edgeAnimation,
  'dataLineageViz.layout.highlightAnimation': DEFAULT_CONFIG.layout.highlightAnimation,
  'dataLineageViz.layout.minimapEnabled': DEFAULT_CONFIG.layout.minimapEnabled,
  'dataLineageViz.layout.edgeStyle': DEFAULT_CONFIG.layout.edgeStyle,
  'dataLineageViz.trace.defaultUpstreamLevels': DEFAULT_CONFIG.trace.defaultUpstreamLevels,
  'dataLineageViz.trace.defaultDownstreamLevels': DEFAULT_CONFIG.trace.defaultDownstreamLevels,
  'dataLineageViz.analysis.hubMinDegree': DEFAULT_CONFIG.analysis.hubMinDegree,
  'dataLineageViz.analysis.islandMaxSize': DEFAULT_CONFIG.analysis.islandMaxSize,
  'dataLineageViz.analysis.longestPathMinNodes': DEFAULT_CONFIG.analysis.longestPathMinNodes,
  'dataLineageViz.tableStatistics.enabled': DEFAULT_CONFIG.tableStatistics.enabled,
  'dataLineageViz.tableStatistics.standardModeEnabled': DEFAULT_CONFIG.tableStatistics.standardModeEnabled,
  'dataLineageViz.tableStatistics.excludeExternalTables': DEFAULT_CONFIG.tableStatistics.excludeExternalTables,
  'dataLineageViz.tableStatistics.queryTimeout': DEFAULT_CONFIG.tableStatistics.queryTimeout,
  'dataLineageViz.tableStatistics.sampleThreshold': DEFAULT_CONFIG.tableStatistics.sampleThreshold,
  'dataLineageViz.tableStatistics.sampleSize': DEFAULT_CONFIG.tableStatistics.sampleSize,
  'dataLineageViz.tableStatistics.useApproxDistinct': DEFAULT_CONFIG.tableStatistics.useApproxDistinct,
  'dataLineageViz.tableStatistics.maxColumns': DEFAULT_CONFIG.tableStatistics.maxColumns,
  'dataLineageViz.externalRefs.enabled': DEFAULT_CONFIG.externalRefs.enabled,
  'dataLineageViz.overview.enabled': DEFAULT_CONFIG.overview.enabled,
  'dataLineageViz.overview.threshold': DEFAULT_CONFIG.overview.threshold,
  'dataLineageViz.overview.schemaDoubleClickBehavior': DEFAULT_CONFIG.overview.schemaDoubleClickBehavior,
  'dataLineageViz.renderLimit': DEFAULT_CONFIG.renderLimit,
  'dataLineageViz.parseRulesFile': '',
  'dataLineageViz.dmvQueriesFile': '',
  'dataLineageViz.database.connections': [],
  'dataLineageViz.ai.enabled': true,
  'dataLineageViz.ai.maxRounds': 50,
  'dataLineageViz.ai.maxTraceColumns': 10,
  'dataLineageViz.ai.discoveryNodeCap': 10,
  'dataLineageViz.ai.discoveryTokenBudget': 10_000,
  'dataLineageViz.ai.outputTemplateFile': '',
  'dataLineageViz.ai.provider': 'vscode-lm',
  'dataLineageViz.ai.models': [],
};

function manifestSections(): ManifestConfigSection[] {
  const pkg = JSON.parse(readFileSync(rootPath('package.json'), 'utf-8')) as {
    contributes?: { configuration?: ManifestConfigSection[] };
  };
  return pkg.contributes?.configuration ?? [];
}

function manifestSettings(): Record<string, ManifestSetting> {
  return Object.assign({}, ...manifestSections().map((section) => section.properties)) as Record<string, ManifestSetting>;
}

function allSharedKeys(): Set<string> {
  const keys = Object.keys(manifestSettings())
    .map((name) => name.slice('dataLineageViz.'.length))
    .filter((key) => !OMITTED_FROM_CATALOG.has(key));
  keys.push(CONTINUATION_KEY);
  return new Set(keys);
}

function findSetting(groups: ReturnType<typeof settingGroups>, key: string): SettingDeclaration | undefined {
  return groups.flatMap((group) => group.settings).find((setting) => setting.key === key);
}

describe('VS Code settings manifest consistency', () => {
  it('explains Restricted Mode and hides commands that write to the workspace', () => {
    const pkg: unknown = JSON.parse(readFileSync(rootPath('package.json'), 'utf-8'));
    expect(pkg).toMatchObject({
      capabilities: {
        untrustedWorkspaces: {
          supported: 'limited',
          description: '%untrustedWorkspaces.description%',
          restrictedConfigurations: [
            'dataLineageViz.parseRulesFile', 'dataLineageViz.dmvQueriesFile',
            'dataLineageViz.excludePatterns', 'dataLineageViz.ai.outputTemplateFile',
          ],
        },
      },
      contributes: {
        menus: {
          commandPalette: [
            'createParseRules', 'createDmvQueries', 'createAiOutputTemplates', 'enableAiTraceLogging',
          ].map(id => ({ command: `dataLineageViz.${id}`, when: 'isWorkspaceTrusted' })),
        },
      },
    });
    const messages: unknown = JSON.parse(readFileSync(rootPath('package.nls.json'), 'utf-8'));
    expect(messages).toMatchObject({ 'untrustedWorkspaces.description': expect.stringMatching(/\S/) });
  });

  it('declares which shared settings need a source reload and which a refresh', () => {
    const shared = settingGroups(allSharedKeys()).flatMap((group) => group.settings);
    const keys = (how: string) => shared.filter((s) => s.appliesBy === how).map((s) => s.key);
    expect(keys('reload')).toEqual(['maxNodes', 'externalRefs.enabled']);
    expect(keys('refresh')).toEqual([
      'renderLimit', 'overview.enabled', 'overview.threshold', 'overview.schemaDoubleClickBehavior',
      'layout.direction', 'layout.edgeStyle', 'layout.edgeAnimation', 'layout.highlightAnimation',
      'layout.minimapEnabled', 'layout.rankSeparation', 'layout.nodeSeparation',
      'trace.defaultUpstreamLevels', 'trace.defaultDownstreamLevels',
      'analysis.hubMinDegree', 'analysis.islandMaxSize', 'analysis.longestPathMinNodes',
    ]);
  });

  it('package.json defaults match every shared runtime default, and no contributed setting is unpinned', () => {
    const settings = manifestSettings();
    for (const [key, expected] of Object.entries(runtimeDefaults)) {
      expect(settings[key]?.default, `${key} default matches runtime`).toEqual(expected);
    }
    const unpinned = Object.keys(settings).filter((key) => !(key in runtimeDefaults));
    expect(unpinned, 'settings contributed with no pinned runtime default').toEqual([]);
  });

  it('the AI settings run enabled, provider, the own-model settings, then the rest, each saying when it applies', () => {
    const ai = Object.entries(manifestSettings()).filter(([key]) => key.startsWith('dataLineageViz.ai.'));
    const ordered = ai.sort(([, a], [, b]) => (a.order ?? Infinity) - (b.order ?? Infinity)).map(([key]) => key);
    const keys = new Set(ordered.map(key => key.slice('dataLineageViz.'.length)));
    const [group] = settingGroups(keys);
    expect(group.settings.map(d => d.key)).toEqual([
      'ai.enabled',
      'ai.maxRounds',
      'ai.maxTraceColumns',
      'ai.discoveryNodeCap',
      'ai.discoveryTokenBudget',
    ]);
    expect(settingsFromValues({}, keys).get('ai.enabled')).toBe(true);
    expect(automaticContinuation(settingsFromValues({ [CONTINUATION_KEY]: 150 }, keys))).toBeUndefined();
    expect(ordered.slice(0, 3)).toEqual(['dataLineageViz.ai.enabled', 'dataLineageViz.ai.provider', 'dataLineageViz.ai.models']);
    expect(ai.map(([, setting]) => setting.order).sort((a, b) => a! - b!)).toEqual(ai.map((_, index) => index + 1));
    for (const [key, setting] of ai) expect(setting.markdownDescription, `${key} says when it applies`).toMatch(/^Applies /);
  });

  it('every category has a unique id, and the groups carry it', () => {
    const sections = manifestSections();
    const ids = sections.map(category => category.id);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    const all = allSharedKeys();
    const groups = settingGroups(all);
    for (const group of groups) {
      const category = sections.find(c => c.id === group.id);
      expect(category?.title, `${group.id} keeps its manifest title`).toBe(group.title);
    }
  });

  it('shared scalar descriptors match package.json metadata and omit VS Code-only entries', () => {
    const sections = manifestSections();
    const shared = allSharedKeys();
    const groups = settingGroups(shared);
    const returnedKeys = new Set(groups.flatMap(g => g.settings.map(s => s.key)));
    expect(returnedKeys).toEqual(shared);
    for (const omitted of OMITTED_FROM_CATALOG) {
      expect(returnedKeys.has(omitted), `${omitted} omitted from shared catalog`).toBe(false);
    }
    for (const group of groups) {
      const section = sections.find(c => c.id === group.id);
      expect(section, `${group.id} exists in package.json`).toBeDefined();
      expect(group.title, `${group.id} title`).toBe(section!.title);
      for (const setting of group.settings) {
        if (setting.key === CONTINUATION_KEY) continue;
        const manifestName = `dataLineageViz.${setting.key}`;
        const raw = section!.properties[manifestName];
        expect(raw, `${manifestName} exists in ${group.id}`).toBeDefined();
        expect(setting.type, `${setting.key} type`).toBe(raw.type);
        expect(setting.default, `${setting.key} default`).toEqual(raw.default);
        expect(setting.minimum, `${setting.key} minimum`).toBe(raw.minimum);
        expect(setting.maximum, `${setting.key} maximum`).toBe(raw.maximum);
        expect(setting.enum, `${setting.key} enum`).toEqual(raw.enum);
        expect(setting.order, `${setting.key} order`).toBe(raw.order);
      }
    }
  });

  it('exposes plain descriptions, enumLabels, and structured dependsOn with zero VS Code wording', () => {
    const groups = settingGroups(allSharedKeys());
    for (const group of groups) {
      for (const setting of group.settings) {
        expect('markdownDescription' in setting, `${setting.key} omits markdownDescription`).toBe(false);
        expect(setting.description.trim().length, `${setting.key} description non-empty`).toBeGreaterThan(0);
        expect(setting.description, `${setting.key} drops Applies prefix`).not.toMatch(/^Applies\b/i);
        const texts = [
          setting.description,
          ...(setting.enumLabels ?? []),
          ...(setting.enumDescriptions ?? []),
        ];
        for (const text of texts) {
          expect(text, `${setting.key} omits VS Code wording`).not.toMatch(/vs\s*code/i);
          expect(text, `${setting.key} omits markdown links`).not.toMatch(/\[[^\]]+\]\([^)]+\)/);
          expect(text, `${setting.key} omits backticks`).not.toContain('`');
        }
        if (setting.enum) {
          expect(setting.enumLabels?.length, `${setting.key} enumLabels match enum`).toBe(setting.enum.length);
          for (const label of setting.enumLabels ?? []) {
            expect(label.trim().length, `${setting.key} enumLabel non-empty`).toBeGreaterThan(0);
          }
          if (setting.enumDescriptions) {
            expect(setting.enumDescriptions.length, `${setting.key} enumDescriptions match enum`).toBe(setting.enum.length);
          }
        } else {
          expect(setting.enumLabels, `${setting.key} non-enum omits enumLabels`).toBeUndefined();
        }
      }
    }
    const overviewDep: SettingDependency[] = [{ key: 'overview.enabled', equals: true }];
    const tableStatsDep: SettingDependency[] = [{ key: 'tableStatistics.enabled', equals: true }];
    const aiDep: SettingDependency[] = [{ key: 'ai.enabled', equals: true }];
    expect(findSetting(groups, 'overview.threshold')?.dependsOn).toEqual(overviewDep);
    expect(findSetting(groups, 'overview.schemaDoubleClickBehavior')?.dependsOn).toEqual(overviewDep);
    expect(findSetting(groups, 'overview.enabled')?.dependsOn).toBeUndefined();
    for (const setting of groups.flatMap(g => g.settings)) {
      if (setting.key.startsWith('tableStatistics.') && setting.key !== 'tableStatistics.enabled') {
        expect(setting.dependsOn, `${setting.key} dependsOn`).toEqual(tableStatsDep);
      }
      if (setting.key.startsWith('ai.') && setting.key !== 'ai.enabled') {
        expect(setting.dependsOn, `${setting.key} dependsOn`).toEqual(aiDep);
      }
    }
    const withoutParents = settingGroups(new Set(['overview.threshold', 'tableStatistics.maxColumns', 'ai.maxRounds', CONTINUATION_KEY]));
    for (const setting of withoutParents.flatMap(g => g.settings)) {
      expect('dependsOn' in setting, `${setting.key} omits dangling dependsOn`).toBe(false);
    }
  });

  it('supports default and lockstep enum overrides and rejects invalid overrides', () => {
    const keys = new Set(['maxNodes', 'layout.edgeStyle', 'ai.enabled', 'overview.schemaDoubleClickBehavior']);
    const overridden = settingGroups(keys, {
      maxNodes: { default: 1500 },
      'ai.enabled': { default: false },
      'layout.edgeStyle': { enumFirst: ['straight', 'step'] },
      'overview.schemaDoubleClickBehavior': { enum: ['expandOnly', 'expand'], default: 'expand' },
    });
    expect(findSetting(overridden, 'maxNodes')?.default).toBe(1500);
    expect(findSetting(overridden, 'ai.enabled')?.default).toBe(false);
    expect(findSetting(overridden, 'layout.edgeStyle')).toMatchObject({
      enum: ['straight', 'step', 'default', 'smoothstep'],
      enumLabels: ['Straight lines', 'Sharp steps', 'Curves', 'Rounded steps'],
      enumDescriptions: ['Straight lines', 'Sharp steps', 'Curves', 'Rounded steps'],
    });
    const [first, second] = findSetting(settingGroups(keys), 'overview.schemaDoubleClickBehavior')!.enumLabels!;
    expect(findSetting(overridden, 'overview.schemaDoubleClickBehavior')).toMatchObject({
      default: 'expand',
      enum: ['expandOnly', 'expand'],
      enumLabels: [second, first],
    });
    const reader = settingsFromValues({ 'overview.schemaDoubleClickBehavior': 'invalid', 'maxNodes': 'bad' }, keys, {
      maxNodes: { default: 1500 },
      'ai.enabled': { default: false },
      'overview.schemaDoubleClickBehavior': { default: 'expand' },
    });
    expect(reader.get('maxNodes')).toBe(1500);
    expect(reader.get('ai.enabled')).toBe(false);
    expect(reader.get('overview.schemaDoubleClickBehavior')).toBe('expand');
    const explicit = settingsFromValues({ maxNodes: 3000, 'ai.enabled': true, 'overview.schemaDoubleClickBehavior': 'expandOnly' }, keys, {
      maxNodes: { default: 1500 },
      'ai.enabled': { default: false },
      'overview.schemaDoubleClickBehavior': { default: 'expand' },
    });
    expect(explicit.get('maxNodes')).toBe(3000);
    expect(explicit.get('ai.enabled')).toBe(true);
    expect(explicit.get('overview.schemaDoubleClickBehavior')).toBe('expandOnly');

    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enum: ['step'], enumFirst: ['step'] } })).toThrow(/both/i);
    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enum: ['default', 'step', 'straight'] } })).toThrow(/missing/i);
    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enum: ['default', 'smoothstep', 'step', 'bogus'] } })).toThrow(/unknown/i);
    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enum: ['default', 'default', 'step', 'straight'] } })).toThrow(/duplicate/i);
    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enumFirst: ['bogus'] } })).toThrow(/unknown/i);
    expect(() => settingGroups(keys, { 'layout.edgeStyle': { enumFirst: ['step', 'step'] } })).toThrow(/duplicate/i);
    expect(() => settingGroups(keys, { maxNodes: { enumFirst: ['x'] } })).toThrow(/enum/i);
    expect(() => settingGroups(keys, { maxNodes: { default: 5 } })).toThrow(/outside/i);
    expect(() => settingGroups(keys, { maxNodes: { default: 99999 } })).toThrow(/outside/i);
    expect(() => settingGroups(keys, { maxNodes: { default: 100.5 } })).toThrow(/integer/i);
    expect(() => settingGroups(keys, { maxNodes: { default: NaN } })).toThrow(/integer/i);
    expect(() => settingGroups(keys, { maxNodes: { default: '100' } })).toThrow(/integer/i);
    expect(() => settingGroups(keys, { 'ai.enabled': { default: 'true' } })).toThrow(/boolean/i);
    expect(() => settingGroups(keys, { 'overview.schemaDoubleClickBehavior': { default: 'extreme' } })).toThrow(/enum/i);
  });

  it('bundles configCore for browsers without package.json or desktop auth declarations', async () => {
    const result = await build({
      stdin: { contents: `export * from './src/configCore';`, resolveDir: resolve(__dirname, '../../..'), loader: 'ts' },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      packages: 'external',
      logLevel: 'silent',
    });
    const code = result.outputFiles[0]!.text.toLowerCase();
    expect(code).toContain('settinggroups');
    for (const forbidden of FORBIDDEN_BUNDLE_STRINGS) {
      expect(code, forbidden).not.toContain(forbidden);
    }
  });

  it('labels are sentence case without the group name, keeping AI, SQL, DMV and DDL upper', () => {
    const all = new Set(Object.keys(manifestSettings()).map(key => key.slice('dataLineageViz.'.length)).concat('ai.automaticContinuationInterval'));
    const groups = settingGroups(all);
    const label = (key: string) => groups.flatMap(g => g.settings).find(s => s.key === key)?.label;
    expect(label('layout.edgeStyle')).toBe('Edge style');
    expect(label('ai.maxRounds')).toBe('Max rounds');
    expect(label('dmvQueryTimeout')).toBe('DMV query timeout');
    expect(label('ai.automaticContinuationInterval')).toBe('Automatic continuation interval');
    for (const group of groups) {
      for (const { key, label: text } of group.settings) {
        expect(text, `${key} label`).toMatch(/^[A-Z0-9]/);
        expect(text.toLowerCase().startsWith(group.title.toLowerCase()), `${key} repeats ${group.title}`).toBe(false);
        const lowered = text.replace(/\b(AI|SQL|DMV|DDL)\b/g, m => m.toLowerCase());
        expect(lowered.slice(1), `${key} sentence case`).toBe(lowered.slice(1).toLowerCase().replace(/› ./g, m => m.toUpperCase()));
      }
    }
  });

  it('a host override moves a key to another group id and replaces its label', () => {
    const keys = new Set(['dmvQueryTimeout', 'maxNodes', 'ai.enabled']);
    const base = settingGroups(keys);
    const target = base.find(g => g.settings.some(s => s.key === 'maxNodes'))!;
    const moved = settingGroups(keys, { dmvQueryTimeout: { group: target.id, label: 'Warehouse metadata query timeout' } });
    const movedTarget = moved.find(g => g.id === target.id)!;
    expect(movedTarget.settings.find(s => s.key === 'dmvQueryTimeout')?.label).toBe('Warehouse metadata query timeout');
    expect(moved.some(g => g.settings.some(s => s.key === 'dmvQueryTimeout') && g.id !== target.id)).toBe(false);
    expect(moved.length).toBe(base.length - 1);
    expect(() => settingGroups(keys, { maxNodes: { group: 'no-such-group' } })).toThrow(/no-such-group/);
  });

  it('keeps no own copy of the VS Code models', () => {
    expect(JSON.stringify(manifestSettings()['dataLineageViz.ai.models']), 'ai.models offers no vscode-lm entry').not.toContain('vscode-lm');
  });
});
