/**
 * Pure config parsing for extension startup: YAML config files and the manifest settings of
 * `dataLineageViz.*` settings.
 *
 * No `vscode` import: `src/host-vscode/extension.ts` is the host wrapper that performs the
 * `vscode.workspace.fs` read plus logging and notification around these functions.
 */
import type { ExtensionConfig } from './engine/types';
import * as yaml from 'js-yaml';
import { z } from 'zod';
import { AI_SECTION_KEY_BY_ANGLE, type AiOutputSections, type AiOutputTemplates, type AiSectionAngle } from './ai/session/types';
import { contributes } from '../package.json';

/**
 * Shape of `assets/aiOutputTemplates.yaml` and any custom overlay file: an optional `schemaVersion`
 * scalar, an optional `definitions` map, plus one template object per report key
 * (`{ instruction?: string, ...extra }`); `catchall` rejects any other scalar.
 *
 * `schemaVersion` is coerced to a number (`"1"` → `1`), since hand-authored YAML may quote it and
 * the `extension.ts` gate compares it with strict `!==`; a `number | string` union would always
 * fail that and silently disable the overlay. A capture recipe's optional `sections` is read by
 * {@link readAiOutputSections}, which validates per key so a malformed list costs only that list.
 */
const OutputDefinitionSchema = z.object({
  scope: z.enum(['shared', 'bb', 'ct']).optional(),
  text: z.string().optional(),
  sides: z.record(z.string(), z.enum(['DIRECT', 'INDIRECT'])).optional(),
}).passthrough();

const AiOutputTemplatesConfigSchema = z.object({
  schemaVersion: z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]).optional(),
  /** Meanings and which details belong. Report instruction keys stay beside this key. */
  definitions: z.record(z.string(), OutputDefinitionSchema).optional(),
}).catchall(z.object({
  instruction: z.string().optional(),
  sections: z.unknown().optional(),
}).passthrough());

/** Parsed AI-output-templates YAML; the return contract of {@link parseAiOutputTemplatesYaml}. */
export type AiOutputTemplatesConfig = z.infer<typeof AiOutputTemplatesConfigSchema>;

/** Shape of `assets/defaultParseRules.yaml` and any custom overlay file. */
const RawParseRulesYamlSchema = z.object({
  rules: z.array(z.record(z.string(), z.any())).optional(),
}).passthrough();

/**
 * Parsed parse-rules YAML, deliberately raw (`rules` entries stay untyped):
 * `sqlBodyParser.loadRules` validates each rule, so this proves only the file structure. "Raw"
 * avoids a clash with the strict `ParseRulesConfig` in `sqlBodyParser.ts`.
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
 * Reads the optional `sections` label list of each capture recipe. A recipe without the field
 * contributes nothing; a malformed value (not a non-empty list of non-blank strings) goes to
 * `rejected` and is skipped, so the loader warns and the built-in list stays in force.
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
 * Parses and validates raw YAML text against {@link AiOutputTemplatesConfigSchema}. Throws on
 * unparsable YAML or a schema mismatch, with no fallback; callers keep their own try/catch and
 * notification.
 */
export function parseAiOutputTemplatesYaml(text: string): AiOutputTemplatesConfig {
  const rawParsed = yaml.load(text);
  return AiOutputTemplatesConfigSchema.parse(rawParsed);
}

/**
 * Parses and validates raw YAML text against the parse-rules file schema. Throws on unparsable YAML
 * or a schema mismatch, with no fallback; callers keep their own try/catch and notification.
 */
export function parseParseRulesYaml(text: string): RawParseRulesYaml {
  const rawParsed = yaml.load(text);
  return RawParseRulesYamlSchema.parse(rawParsed);
}

interface SettingDeclaration {
  key: string;
  label: string;
  section?: string;
  advanced?: boolean;
  type: 'integer' | 'boolean' | 'string';
  default: number | boolean | string;
  enum?: readonly string[];
  enumDescriptions?: readonly string[];
  markdownDescription: string;
  minimum?: number;
  maximum?: number;
  order?: number;
}

const ACRONYMS = new Set(['ai', 'sql', 'dmv', 'ddl']);

/** `layout.edgeStyle` → `Layout › Edge style`: sentence case per segment, acronyms upper. */
function labelFromKey(key: string): string {
  return key.split('.').map(segment => segment.replace(/([a-z])([A-Z])/g, '$1 $2').split(' ')
    .map(word => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase())).join(' '))
    .map(text => text.charAt(0).toUpperCase() + text.slice(1)).join(' › ');
}

const groups = contributes.configuration.map(({ id, title, properties }) => ({
  id,
  title,
  settings: Object.entries(properties).flatMap(([name, declaration]): SettingDeclaration[] => {
    const { type } = declaration;
    if (type !== 'integer' && type !== 'boolean' && !('enum' in declaration)) return [];
    const key = name.slice('dataLineageViz.'.length);
    // A key in its group's own namespace (`layout.edgeStyle` in `dataLineageViz.layout`) drops it.
    const own = `dataLineageViz.${key.split('.')[0]}` === id;
    return [{ ...declaration, key, label: labelFromKey(own ? key.slice(key.indexOf('.') + 1) : key) } as SettingDeclaration];
  }).sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)),
}));
// Only hosts with segmented turns offer this control. Local turns have no time limit.
const continuationInterval = 'ai.automaticContinuationInterval';
groups.find(group => group.settings.some(setting => setting.key === 'ai.enabled'))!.settings.push({
  key: continuationInterval, section: 'Analysis', advanced: true,
  label: 'Automatic continuation interval', type: 'integer', minimum: 0, default: 0,
  markdownDescription: 'Seconds before continuing the same analysis at the next safe boundary. Set to 0 for no limit.',
});
const declarations = new Map(groups.flatMap(group => group.settings.map(d => [d.key, d] as const)));

/** A host's change to one setting: its group id and/or its label. */
export interface SettingOverride {
  /** The `id` of the group the setting moves to. */
  group?: string;
  /** Replaces the derived label. */
  label?: string;
}

/**
 * Supported scalar controls in manifest order. Keys omit the dataLineageViz prefix. A group's `id`
 * is its manifest category id, stable across renames of its English `title`; a host matches on it.
 *
 * @param overrides - Per-key host changes; a key the host does not support is ignored.
 * @throws When an override names a group id the manifest does not declare.
 */
export function settingGroups(supportedKeys: ReadonlySet<string>, overrides: Readonly<Record<string, SettingOverride>> = {}) {
  const ids = new Set(groups.map(group => group.id));
  for (const [key, { group }] of Object.entries(overrides)) {
    if (group !== undefined && !ids.has(group)) throw new Error(`Setting override for ${key} names unknown group ${group}`);
  }
  const supported = groups.flatMap(({ id, settings }) => settings
    .filter(({ key }) => supportedKeys.has(key))
    .map(setting => ({ group: overrides[setting.key]?.group ?? id, setting })));
  return groups.map(({ id, title }) => ({
    id,
    title,
    settings: supported.filter(entry => entry.group === id)
      .map(({ setting }) => ({ ...structuredClone(setting), label: overrides[setting.key]?.label ?? setting.label })),
  })).filter(group => group.settings.length);
}

/**
 * Holds a numeric `dataLineageViz.*` setting to its declaration: rounded for `integer`,
 * then clamped to `minimum`/`maximum`. VS Code only flags a fractional or out-of-range value in the
 * Settings UI and still returns it from `get`, so it is enforced where settings are read.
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

/**
 * Minimal reader surface of a `vscode.WorkspaceConfiguration`, structural so this module stays
 * host-free.
 */
export interface SettingReader {
  get<T>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
}

/**
 * Reads one numeric `dataLineageViz.*` setting held to its declaration
 * ({@link clampDeclaredNumericSetting}); the one reader every host-side numeric setting goes
 * through.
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
 * Create the segment's shouldPause callback once per invocation. Hosts can seed their interval
 * before applying saved values and pass the invocation's performance.now() start to include setup.
 * Zero disables the policy. A running model call can outlast the interval.
 */
export function automaticContinuation(settings: SettingReader, invocationStartedAt?: number): (() => boolean) | undefined {
  const seconds = readDeclaredNumericSetting(settings, continuationInterval);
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
 * Reads the {@link TurnSettings} through {@link readDeclaredNumericSetting}, so each is rounded,
 * clamped to its manifest range and, when unset, the manifest default.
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

/** Normalize a scalar control to its manifest range or default. Unknown keys yield undefined. */
export function normalizeSetting(key: string, value: unknown) {
  const declaration = declarations.get(key);
  if (!declaration) return undefined;
  if (declaration.type === 'integer') return numericValue(key, value) ?? declaration.default;
  if (declaration.type === 'boolean') return typeof value === 'boolean' ? value : declaration.default;
  return typeof value === 'string' && declaration.enum?.includes(value) ? value : declaration.default;
}

/** Read only the scalar controls supported by this host. */
export function settingsFromValues(
  values: Readonly<Record<string, unknown>>,
  supportedKeys: ReadonlySet<string>,
): SettingReader {
  return {
    get<T>(key: string, fallback?: T) {
      const value = supportedKeys.has(key)
        ? normalizeSetting(key, Object.hasOwn(values, key) ? values[key] : undefined)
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
