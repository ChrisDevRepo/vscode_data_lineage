/**
 * Verifies VS Code setting defaults against runtime constants.
 */

import { readFileSync } from 'fs';
import { describe, it, expect } from 'vitest';
import { rootPath } from '../helpers/testUtils';
import { DEFAULT_CONFIG } from '../../../src/engine/types';
import { automaticContinuation, settingGroups, settingsFromValues } from '../../../src/configCore';

type Setting = { default?: unknown; order?: number; markdownDescription?: string };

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

function manifestSettings(): Record<string, Setting> {
  const pkg = JSON.parse(readFileSync(rootPath('package.json'), 'utf-8')) as {
    contributes?: { configuration?: Array<{ properties?: Record<string, Setting> }> };
  };
  return Object.assign({}, ...(pkg.contributes?.configuration ?? []).map((section) => section.properties ?? {})) as Record<string, Setting>;
}

describe('VS Code settings manifest consistency', () => {
  it('package.json defaults match every shared runtime default', () => {
    const settings = manifestSettings();
    for (const [key, expected] of Object.entries(runtimeDefaults)) {
      expect(settings[key]?.default, `${key} default matches runtime`).toEqual(expected);
    }
  });

  it('the AI settings run enabled, provider, then the rest, each saying when it applies', () => {
    const ai = Object.entries(manifestSettings()).filter(([key]) => key.startsWith('dataLineageViz.ai.'));
    const ordered = ai.sort(([, a], [, b]) => (a.order ?? Infinity) - (b.order ?? Infinity)).map(([key]) => key);
    const keys = new Set(ordered.map(key => key.slice('dataLineageViz.'.length)));
    const [group] = settingGroups(keys);
    expect(group.settings.slice(0, 2).map(d => d.key)).toEqual(['ai.enabled', 'ai.provider']);
    expect(settingsFromValues({}, keys).get('ai.enabled')).toBe(true);
    expect(automaticContinuation(settingsFromValues({ 'ai.automaticContinuationInterval': 150 }, keys))).toBeUndefined();
    expect(ordered.slice(0, 2)).toEqual(['dataLineageViz.ai.enabled', 'dataLineageViz.ai.provider']);
    expect(ai.map(([, setting]) => setting.order).sort((a, b) => a! - b!)).toEqual(ai.map((_, index) => index + 1));
    for (const [key, setting] of ai) expect(setting.markdownDescription, `${key} says when it applies`).toMatch(/^Applies /);
  });

  it('keeps no own copy of the VS Code models', () => {
    expect(JSON.stringify(manifestSettings()['dataLineageViz.ai.models']), 'ai.models offers no vscode-lm entry').not.toContain('vscode-lm');
  });

  it('every contributed setting is pinned to a runtime default', () => {
    const unpinned = Object.keys(manifestSettings()).filter((key) => !(key in runtimeDefaults));
    expect(unpinned, 'settings contributed with no pinned runtime default').toEqual([]);
  });
});
