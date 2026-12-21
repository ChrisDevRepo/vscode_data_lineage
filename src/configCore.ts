/**
 * Parses YAML config files and reads `dataLineageViz.*` settings against the shared catalog.
 * The host reads files and handles logging and notifications.
 */
import type { ExtensionConfig } from './engine/types';
import * as yaml from 'js-yaml';
import { z } from 'zod';
import { AI_SECTION_KEY_BY_ANGLE, type AiOutputSections, type AiOutputTemplates, type AiSectionAngle } from './ai/session/types';
import {
  SHARED_SETTING_GROUPS,
  type SettingDeclaration,
  type SettingDependency,
} from './settingsCatalog';

export type { SettingDeclaration, SettingDependency };

/**
 * Shape of `assets/aiOutputTemplates.yaml` and custom overlays: an optional `schemaVersion`, an
 * optional `definitions` map, and one template object per report key. A malformed entry, or a
 * malformed `definitions` block, parses to `undefined` under its key, so `resolveAiOutputTemplates`
 * skips or rejects that key alone.
 *
 * `schemaVersion` is coerced to a number because the gate in `resolveAiOutputTemplates` compares
 * with strict `!==`; a quoted value in a `number | string` union would silently disable the
 * overlay. Capture `sections` are validated per key by {@link readAiOutputSections}.
 */
const OutputDefinitionSchema = z.object({ text: z.string().optional() }).passthrough().optional().catch(undefined);

const AiOutputTemplatesConfigSchema = z.object({
  schemaVersion: z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]).optional(),
  /** Meanings and which details belong. Report instruction keys stay beside this key. */
  definitions: z.record(z.string(), OutputDefinitionSchema).optional().catch(undefined),
}).catchall(z.object({
  instruction: z.string().optional(),
  sections: z.unknown().optional(),
}).passthrough().optional().catch(undefined));

/** Parsed AI-output-templates YAML; the return contract of {@link parseAiOutputTemplatesYaml}. */
export type AiOutputTemplatesConfig = z.infer<typeof AiOutputTemplatesConfigSchema>;

/** Shape of `assets/defaultParseRules.yaml` and any custom overlay file. */
const RawParseRulesYamlSchema = z.object({
  rules: z.array(z.record(z.string(), z.any())).optional(),
}).passthrough();

/**
 * Parsed parse-rules YAML with untyped `rules` entries: `compileParseRules` validates each rule, so
 * this checks only the file structure. The name avoids a clash with the strict `ParseRulesConfig`.
 */
export type RawParseRulesYaml = z.infer<typeof RawParseRulesYamlSchema>;

/** AI output template keys the extension requires of the built-in YAML and any custom overlay. */
export const REQUIRED_AI_TEMPLATE_KEYS: (keyof AiOutputTemplates)[] = [
  'discovery_chat',
  'summary',
  'title',
  'intro',
  'closing',
  'highlights',
  'notes',
  'business_capture',
  'technical_capture',
  'structural_callouts',
  'shared_capture',
  'general',
  'loading_pattern',
  'column_trace_capture',
];

/** A declared section label list: non-empty, every label a non-blank string. */
const SectionLabelsSchema = z.array(z.string().trim().min(1)).min(1);

/**
 * Reads each capture recipe's optional `sections`. A malformed list goes to `rejected` and is
 * skipped, so the built-in list stays in force.
 */
export function readAiOutputSections(parsed: AiOutputTemplatesConfig | undefined): { sections: AiOutputSections; rejected: string[] } {
  const sections: Partial<Record<AiSectionAngle, readonly string[]>> = {};
  const rejected: string[] = [];
  for (const angle of Object.keys(AI_SECTION_KEY_BY_ANGLE) as AiSectionAngle[]) {
    const key = AI_SECTION_KEY_BY_ANGLE[angle];
    const declared = parsed?.[key]?.sections;
    if (declared === undefined) continue;
    const result = SectionLabelsSchema.safeParse(declared);
    if (result.success) sections[angle] = result.data;
    else rejected.push(key);
  }
  return { sections, rejected };
}

/**
 * Parses YAML against {@link AiOutputTemplatesConfigSchema}. Throws on unparsable YAML or a schema
 * mismatch; callers own the fallback and notification.
 */
export function parseAiOutputTemplatesYaml(text: string): AiOutputTemplatesConfig {
  const rawParsed = yaml.load(text);
  return AiOutputTemplatesConfigSchema.parse(rawParsed);
}

/** Parses YAML against the parse-rules schema. Throws on unparsable YAML or a schema mismatch. */
export function parseParseRulesYaml(text: string): RawParseRulesYaml {
  const rawParsed = yaml.load(text);
  return RawParseRulesYamlSchema.parse(rawParsed);
}

const ACRONYMS = new Set(['ai', 'sql', 'dmv', 'ddl']);
const CONTINUATION_INTERVAL = 'ai.automaticContinuationInterval';

/** `layout.edgeStyle` → `Layout › Edge style`: sentence case per segment, acronyms upper. */
function labelFromKey(key: string): string {
  return key.split('.').map(segment => segment.replace(/([a-z])([A-Z])/g, '$1 $2').split(' ')
    .map(word => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase())).join(' '))
    .map(text => text.charAt(0).toUpperCase() + text.slice(1)).join(' › ');
}

const groups = SHARED_SETTING_GROUPS.map(({ id, title, settings }) => ({
  id,
  title,
  settings: settings.map((entry): SettingDeclaration => {
    // Keys already under their group's namespace drop the repeated prefix.
    const own = `dataLineageViz.${entry.key.split('.')[0]}` === id;
    const label = labelFromKey(own ? entry.key.slice(entry.key.indexOf('.') + 1) : entry.key);
    return { ...entry, label };
  }).sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)),
}));
const declarations = new Map(groups.flatMap(group => group.settings.map(d => [d.key, d] as const)));

/** A host's change to one setting: its group id, label, default, or option order. */
export interface SettingOverride {
  /** The `id` of the group the setting moves to. */
  group?: string;
  /** Replaces the derived label. */
  label?: string;
  /** Replaces the default value when valid for the setting's type and range/enum. */
  default?: number | boolean | string;
  /** Lists declared enum values to place first, preserving the rest in declared order. */
  enumFirst?: readonly string[];
  /** Replaces the enum order with an exact permutation of the declared enum values. */
  enum?: readonly string[];
}

function validateDefaultOverride(key: string, declaration: SettingDeclaration, value: number | boolean | string): void {
  if (declaration.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Setting override for ${key} default must be a finite integer.`);
    }
    const { minimum = -Infinity, maximum = Infinity } = declaration;
    if (value < minimum || value > maximum) {
      throw new Error(`Setting override for ${key} default ${value} is outside [${minimum}, ${maximum}].`);
    }
    return;
  }
  if (declaration.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new Error(`Setting override for ${key} default must be a boolean.`);
    }
    return;
  }
  if (typeof value !== 'string' || !declaration.enum?.includes(value)) {
    throw new Error(`Setting override for ${key} default "${String(value)}" is not in the declared enum.`);
  }
}

function validateOverride(key: string, override: SettingOverride): readonly string[] | undefined {
  if (override.group !== undefined && !groups.some(group => group.id === override.group)) {
    throw new Error(`Setting override for ${key} names unknown group ${override.group}`);
  }
  if (override.enum !== undefined && override.enumFirst !== undefined) {
    throw new Error(`Setting override for ${key} cannot specify both enum and enumFirst.`);
  }
  const declaration = declarations.get(key);
  if (!declaration) return undefined;
  if (override.default !== undefined) validateDefaultOverride(key, declaration, override.default);
  if (override.enum === undefined && override.enumFirst === undefined) return undefined;
  const declared = declaration.enum;
  if (!declared) {
    throw new Error(`Setting override for ${key} specifies enum order for a setting without enum options.`);
  }
  const declaredSet = new Set(declared);
  const items = override.enum ?? override.enumFirst!;
  const kind = override.enum !== undefined ? 'enum' : 'enumFirst';
  const seen = new Set<string>();
  for (const value of items) {
    if (!declaredSet.has(value)) {
      throw new Error(`Setting override for ${key} ${kind} contains unknown value "${value}".`);
    }
    if (seen.has(value)) {
      throw new Error(`Setting override for ${key} ${kind} contains duplicate value "${value}".`);
    }
    seen.add(value);
  }
  if (override.enum !== undefined) {
    if (seen.size !== declared.length) {
      const missing = declared.filter(value => !seen.has(value));
      throw new Error(`Setting override for ${key} enum is missing declared value(s): ${missing.join(', ')}.`);
    }
    return override.enum;
  }
  return [...items, ...declared.filter(value => !seen.has(value))];
}

function validateOverrides(
  supportedKeys: ReadonlySet<string>,
  overrides: Readonly<Record<string, SettingOverride>>,
) {
  return new Map(Object.entries(overrides)
    .filter(([key]) => supportedKeys.has(key))
    .map(([key, override]) => [key, validateOverride(key, override)]));
}

function reorderEnumFields(
  setting: SettingDeclaration,
  orderedEnum: readonly string[],
): Pick<SettingDeclaration, 'enum' | 'enumLabels' | 'enumDescriptions'> {
  const declared = setting.enum!;
  const indices = orderedEnum.map(value => declared.indexOf(value));
  return {
    enum: indices.map(i => declared[i]),
    ...(setting.enumLabels ? { enumLabels: indices.map(i => setting.enumLabels![i]) } : {}),
    ...(setting.enumDescriptions ? { enumDescriptions: indices.map(i => setting.enumDescriptions![i]) } : {}),
  };
}

function applySettingOverride(
  setting: SettingDeclaration,
  supportedKeys: ReadonlySet<string>,
  override: SettingOverride | undefined,
  orderedEnum: readonly string[] | undefined,
): SettingDeclaration {
  const { dependsOn, ...rest } = structuredClone(setting);
  const filteredDependsOn = dependsOn?.filter(dep => supportedKeys.has(dep.key));
  return {
    ...rest,
    label: override?.label ?? rest.label,
    ...(override?.default !== undefined ? { default: override.default } : {}),
    ...(orderedEnum ? reorderEnumFields(rest, orderedEnum) : {}),
    ...(filteredDependsOn && filteredDependsOn.length > 0 ? { dependsOn: filteredDependsOn } : {}),
  };
}

/**
 * Supported scalar controls in catalog order, keyed without the `dataLineageViz` prefix. Group
 * `id`s stay stable when a `title` changes; hosts match on them.
 *
 * @param overrides - Per-key host changes; a key the host does not support is ignored.
 * @throws When an override names an unknown group id, invalid default, or invalid enum order.
 */
export function settingGroups(supportedKeys: ReadonlySet<string>, overrides: Readonly<Record<string, SettingOverride>> = {}) {
  const enumOrders = validateOverrides(supportedKeys, overrides);
  const supported = groups.flatMap(({ id, settings }) => settings
    .filter(({ key }) => supportedKeys.has(key))
    .map(setting => ({ group: overrides[setting.key]?.group ?? id, setting })));
  return groups.map(({ id, title }) => ({
    id,
    title,
    settings: supported.filter(entry => entry.group === id)
      .map(({ setting }) => applySettingOverride(
        setting, supportedKeys, overrides[setting.key], enumOrders.get(setting.key),
      )),
  })).filter(group => group.settings.length);
}

/**
 * Rounds an `integer` setting, then clamps it to `minimum`/`maximum`. Hosts can return fractional
 * or out-of-range values.
 *
 * @param key - Setting key without the `dataLineageViz.` prefix, e.g. `renderLimit`.
 * @param value - The configured value; `undefined` passes through.
 */
export function clampDeclaredNumericSetting(key: string, value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return value;
  const declaration = declarations.get(key);
  if (!declaration) return value;
  const { minimum = -Infinity, maximum = Infinity } = declaration;
  const whole = declaration.type === 'integer' ? Math.round(value) : value;
  return Math.min(maximum, Math.max(minimum, whole));
}

/** The declared numeric default. Throws for an undeclared key. */
export function declaredNumericDefault(key: string): number {
  const value = declarations.get(key)?.default;
  if (typeof value !== 'number') throw new Error(`dataLineageViz.${key} declares no numeric default.`);
  return value;
}

/** Reads the configuration values supplied by the host. */
export interface SettingReader {
  get<T>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
}

/**
 * Reads one numeric setting through {@link clampDeclaredNumericSetting}. Host-side numeric reads
 * use this function.
 *
 * @param key - Setting key without the prefix, e.g. `tableStatistics.sampleSize`.
 * @param fallback - Used when unset or not a finite number. Defaults to the declared value.
 */
export function readDeclaredNumericSetting(
  cfg: SettingReader,
  key: string,
  fallback: number = declaredNumericDefault(key),
): number {
  return numericValue(key, cfg.get(key)) ?? fallback;
}

function numericValue(key: string, value: unknown) {
  return typeof value === 'number' && Number.isFinite(value)
    ? clampDeclaredNumericSetting(key, value) : undefined;
}

/**
 * Returns a shouldPause check for one invocation. Pass the `performance.now()` start to count
 * setup time. Zero disables the check; a running model call can outlast the interval.
 */
export function automaticContinuation(settings: SettingReader, invocationStartedAt?: number): (() => boolean) | undefined {
  const seconds = readDeclaredNumericSetting(settings, CONTINUATION_INTERVAL);
  if (!seconds) return undefined;
  const start = invocationStartedAt ?? performance.now();
  return () => performance.now() - start >= seconds * 1000;
}

/** The `dataLineageViz.ai.*` numeric settings sizing one AI turn, each held to its declaration. */
export interface TurnSettings {
  /** `ai.discoveryNodeCap`: maximum scope nodes one catalog request admits. */
  readonly discoveryNodeCap: number;
  /** `ai.discoveryTokenBudget`: maximum estimated DDL tokens one catalog request admits. */
  readonly discoveryTokenBudget: number;
  /** `ai.maxRounds`: maximum rounds of one exploration. */
  readonly maxRounds: number;
  /** `ai.maxTraceColumns`: maximum starting columns one column trace may select. */
  readonly maxTraceColumns: number;
}

/**
 * Each value is read through {@link readDeclaredNumericSetting}: rounded, clamped and defaulted.
 *
 * @param cfg - The `dataLineageViz` configuration section.
 */
export function readTurnSettings(cfg: SettingReader): TurnSettings {
  return {
    discoveryNodeCap: readDeclaredNumericSetting(cfg, 'ai.discoveryNodeCap'),
    discoveryTokenBudget: readDeclaredNumericSetting(cfg, 'ai.discoveryTokenBudget'),
    maxRounds: readDeclaredNumericSetting(cfg, 'ai.maxRounds'),
    maxTraceColumns: readDeclaredNumericSetting(cfg, 'ai.maxTraceColumns'),
  };
}

function normalizeWithDefault(key: string, value: unknown, fallbackDefault?: number | boolean | string) {
  const declaration = declarations.get(key);
  if (!declaration) return undefined;
  const effectiveDefault = fallbackDefault ?? declaration.default;
  if (declaration.type === 'integer') return numericValue(key, value) ?? effectiveDefault;
  if (declaration.type === 'boolean') return typeof value === 'boolean' ? value : effectiveDefault;
  return typeof value === 'string' && declaration.enum?.includes(value) ? value : effectiveDefault;
}

/** Normalize a scalar control to its catalog range or default. Unknown keys yield undefined. */
export function normalizeSetting(key: string, value: unknown) {
  return normalizeWithDefault(key, value);
}

/** Read scalar controls and validate overrides only for settings supported by this host. */
export function settingsFromValues(
  values: Readonly<Record<string, unknown>>,
  supportedKeys: ReadonlySet<string>,
  overrides: Readonly<Record<string, SettingOverride>> = {},
): SettingReader {
  validateOverrides(supportedKeys, overrides);
  return {
    get<T>(key: string, fallback?: T) {
      const value = supportedKeys.has(key)
        ? normalizeWithDefault(key, Object.hasOwn(values, key) ? values[key] : undefined, overrides[key]?.default)
        : undefined;
      return (value ?? fallback) as T;
    },
  };
}

/** Serializable display and graph configuration shared by hosts and the webview. */
export function buildExtensionConfig(
  cfg: SettingReader,
): Omit<ExtensionConfig, 'tableStatistics' | 'dmvQueryTimeout'> {
  const read = <T>(key: string) => normalizeSetting(key, cfg.get(key)) as T;
  const patterns = z.array(z.string()).safeParse(cfg.get('excludePatterns'));
  return {
    excludePatterns: patterns.success ? patterns.data : [],
    maxNodes: read('maxNodes'),
    layout: {
      direction: read('layout.direction'),
      rankSeparation: read('layout.rankSeparation'),
      nodeSeparation: read('layout.nodeSeparation'),
      edgeAnimation: read('layout.edgeAnimation'),
      highlightAnimation: read('layout.highlightAnimation'),
      minimapEnabled: read('layout.minimapEnabled'),
      edgeStyle: read('layout.edgeStyle'),
    },
    externalRefs: { enabled: read('externalRefs.enabled') },
    overview: {
      enabled: read('overview.enabled'),
      threshold: read('overview.threshold'),
      schemaDoubleClickBehavior: read('overview.schemaDoubleClickBehavior'),
    },
    renderLimit: read('renderLimit'),
    trace: {
      defaultUpstreamLevels: read('trace.defaultUpstreamLevels'),
      defaultDownstreamLevels: read('trace.defaultDownstreamLevels'),
    },
    analysis: {
      hubMinDegree: read('analysis.hubMinDegree'),
      islandMaxSize: read('analysis.islandMaxSize'),
      longestPathMinNodes: read('analysis.longestPathMinNodes'),
    },
  };
}
