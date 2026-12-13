import type { ObjectType } from '../engine/types';
import { schemaKey } from './sql';
import { getThemeKind } from './themeKind';

/** Icons per SQL object type, for lists and labels. */
export const TYPE_COLORS: Record<ObjectType, { icon: string }> = {
  table:     { icon: '■' },
  view:      { icon: '●' },
  procedure: { icon: '▲' },
  function:  { icon: '◆' },
  external:  { icon: '⬡' },
};

/** Display labels per SQL object type. */
export const TYPE_LABELS: Record<ObjectType, string> = {
  table: 'Table',
  view: 'View',
  procedure: 'Stored Procedure',
  function: 'Function',
  external: 'External Table',
};

/** Abbreviated type labels for compact UI surfaces (picker, badges). */
export const SHORT_TYPE_LABELS: Record<ObjectType, string> = {
  table: 'Table',
  view: 'View',
  procedure: 'SP',
  function: 'Fn',
  external: 'Ext',
};

/**
 * 15-entry categorical palette for light themes: ten saturated base hues, then lighter variants of
 * Orange, Green, Pink, Brown and Gray.
 * @internal
 */
export const SCHEMA_COLORS_LIGHT = [
  '#4E79A7', // 1  Blue
  '#F28E2B', // 2  Orange
  '#E15759', // 3  Red
  '#76B7B2', // 4  Teal
  '#59A14F', // 5  Green
  '#EDC948', // 6  Yellow
  '#B07AA1', // 7  Purple
  '#FF9DA7', // 8  Pink
  '#9C755F', // 9  Brown
  '#BAB0AC', // 10 Gray
  '#FFBE7D', // 11 Light Orange
  '#8CD17D', // 12 Light Green
  '#FABFD2', // 13 Light Pink
  '#D7B5A6', // 14 Light Brown
  '#CECCCA', // 15 Light Gray
];

/**
 * 15-entry categorical palette for dark themes: ten brightened base hues, then lighter variants (L
 * ≥ 72%) of Orange, Green, Pink, Brown and Gray. Lighter Blue, Red, Teal, Yellow and Purple are
 * omitted: indistinguishable from their base at these luminances.
 */
const SCHEMA_COLORS_DARK = [
  '#8AB8E6', // 1  Blue
  '#FFAD5C', // 2  Orange
  '#FF8A8C', // 3  Red
  '#A1D6D1', // 4  Teal
  '#88C580', // 5  Green
  '#F7E589', // 6  Yellow
  '#D4A8C7', // 7  Purple
  '#FFC2C9', // 8  Pink
  '#C39B82', // 9  Brown
  '#D9D2CE', // 10 Gray
  '#FFBE7D', // 11 Light Orange (L=74%)
  '#A8DFA0', // 12 Light Green  (L=74%)
  '#FABFD2', // 13 Light Pink   (L=83%)
  '#D7B5A6', // 14 Light Brown  (L=74%)
  '#CECCCA', // 15 Light Gray   (L=80%)
];

/** Deterministic 32-bit string hash, so a schema name always resolves to the same color index. */
function hashString(str: string): number {
  let hash = 2166136261; // FNV-1a offset basis
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619); // FNV prime
    hash >>>= 0;
  }
  return mix32(hash);
}

function shiftL(hex: string, delta: number): string {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  const nl = Math.max(0.08, Math.min(0.92, l + delta / 100));
  const q = nl < 0.5 ? nl * (1 + s) : nl + s - nl * s;
  const p = 2 * nl - q;
  const channel = (t: number) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return '#' + [h + 1 / 3, h, h - 1 / 3]
    .map(t => Math.round(channel(t) * 255).toString(16).padStart(2, '0'))
    .join('');
}

const SCHEMA_COLORS_LIGHT_EXT = [
  ...SCHEMA_COLORS_LIGHT,
  ...SCHEMA_COLORS_LIGHT.map(c => shiftL(c, 14)),
];
const SCHEMA_COLORS_DARK_EXT = [
  ...SCHEMA_COLORS_DARK,
  ...SCHEMA_COLORS_DARK.map(c => shiftL(c, -12)),
];

/** Schema-color assignments keyed by schema name under the source comparison policy. */
export type SchemaColorMap = Map<string, string>;

function requireSchemaName(schema: string): string {
  const normalized = schema.trim();
  if (!normalized) {
    throw new Error('Schema color assignment requires a non-empty schema name');
  }
  return normalized;
}

function getSchemaPalette(forceLight?: boolean): string[] {
  return (!forceLight && isDarkTheme()) ? SCHEMA_COLORS_DARK_EXT : SCHEMA_COLORS_LIGHT_EXT;
}

function mix32(hash: number): number {
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Deterministic theme-aware color for a schema: an FNV-1a hash of the name picks one of 30 slots
 * (the 15 base colors plus 15 lightness-shifted variants), so it is independent of the other loaded
 * schemas.
 *
 * @param forceLight - Ignore the current theme and return the light variant.
 * @param identifierCaseSensitive - Checked source policy; true preserves schema casing in the hash.
 */
export function getSchemaColor(schema: string, forceLight?: boolean, identifierCaseSensitive = false): string {
  const palette = getSchemaPalette(forceLight);
  return palette[getSchemaColorIndex(schema, palette.length, identifierCaseSensitive)];
}

/**
 * Stable preferred palette slot in `[0, paletteSize)` for a schema; a final avalanche improves
 * distribution before the reduction.
 */
function getSchemaColorIndex(schema: string, paletteSize: number, identifierCaseSensitive: boolean): number {
  return hashString(schemaKey(requireSchemaName(schema), identifierCaseSensitive)) % paletteSize;
}

/**
 * Builds a deterministic color map keyed by normalized schema name for the loaded set. Collisions
 * take free palette slots before any color is reused.
 *
 * @param identifierCaseSensitive - Checked source policy; true keeps case-distinct schemas
 *   separate.
 */
export function createSchemaColorMap(schemas: readonly string[], forceLight?: boolean, identifierCaseSensitive = false): SchemaColorMap {
  const palette = getSchemaPalette(forceLight);
  const schemaKeys = Array.from(new Set(schemas.map(s => schemaKey(requireSchemaName(s), identifierCaseSensitive)))).sort();
  const slotCount = schemaKeys.length <= SCHEMA_COLORS_LIGHT.length ? SCHEMA_COLORS_LIGHT.length : palette.length;
  const slotUse = new Array<number>(slotCount).fill(0);
  const map: SchemaColorMap = new Map();

  for (const key of schemaKeys) {
    const hash = hashString(key);
    const preferred = hash % slotCount;
    const step = [1, 7, 11, 13, 17, 19, 23, 29][(hash >>> 8) % 8];
    let selected = preferred;

    for (let attempt = 0; attempt < slotCount; attempt++) {
      const candidate = (preferred + attempt * step) % slotCount;
      if (slotUse[candidate] === 0) {
        selected = candidate;
        break;
      }
      if (slotUse[candidate] < slotUse[selected]) {
        selected = candidate;
      }
    }

    slotUse[selected]++;
    map.set(key, palette[selected]);
  }

  return map;
}

/**
 * Display color for a schema from a precomputed map. Throws when the schema has no entry.
 *
 * @param identifierCaseSensitive - Must match the policy the map was created with.
 */
export function getSchemaColorFromMap(schema: string, colorMap: SchemaColorMap, identifierCaseSensitive = false): string {
  const key = schemaKey(requireSchemaName(schema), identifierCaseSensitive);
  const color = colorMap.get(key);
  if (!color) {
    throw new Error(`No schema color assigned for "${schema}"`);
  }
  return color;
}

/**
 * True when a schema/type aggregate holds only external objects. Those render as external system
 * clusters and take no schema palette slot.
 */
export function isExternalOnlyTypeBreakdown(typeBreakdown: Partial<Record<ObjectType, number>> | undefined): boolean {
  if (!typeBreakdown) return false;
  const externalCount = typeBreakdown.external ?? 0;
  if (externalCount <= 0) return false;
  return (Object.keys(TYPE_LABELS) as ObjectType[])
    .filter(type => type !== 'external')
    .every(type => (typeBreakdown[type] ?? 0) === 0);
}

/**
 * Display color for a rendered schema-like node: the schema palette for real schemas, the fixed
 * external color for external-only aggregates. The comparison policy must match the color map's.
 */
export function getSchemaDisplayColor(
  schema: string,
  colorMap: SchemaColorMap,
  typeBreakdown?: Partial<Record<ObjectType, number>>,
  identifierCaseSensitive = false,
  forceLight = false,
): string {
  return isExternalOnlyTypeBreakdown(typeBreakdown)
    ? getExternalNodeColor(forceLight)
    : getSchemaColorFromMap(schema, colorMap, identifierCaseSensitive);
}

function relativeLuminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Black or white text for a `#rrggbb` background, whichever has the higher WCAG 2 contrast. */
export function getReadableTextColor(background: string): '#000000' | '#ffffff' {
  const l = relativeLuminance(background);
  return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000000' : '#ffffff';
}

/** Fixed light-theme color for every `type === 'external'` node (catalog ET, file, cross-DB). */
const EXTERNAL_NODE_COLOR_LIGHT = '#6B7A8D';
/** Fixed dark-theme color for every `type === 'external'` node (catalog ET, file, cross-DB). */
const EXTERNAL_NODE_COLOR_DARK  = '#94A3B8';

/**
 * Fixed theme-aware color shared by all external nodes (catalog `et`, virtual `file`, virtual
 * `db`), keeping "external system" distinct from real schemas in both themes.
 */
export function getExternalNodeColor(forceLight = false): string {
  return !forceLight && isDarkTheme() ? EXTERNAL_NODE_COLOR_DARK : EXTERNAL_NODE_COLOR_LIGHT;
}

/** Two-letter AI color codes mapped to CSS variables themed by the host theme (chart colors). */
export const AI_COLOR_HEX: Record<string, string> = {
  bu: 'var(--ln-ai-bu)',
  gn: 'var(--ln-ai-gn)',
  rd: 'var(--ln-ai-rd)',
  ye: 'var(--ln-ai-ye)',
  or: 'var(--ln-ai-or)',
  gy: 'var(--ln-ai-gy)',
};

/** Semantic AI roles mapped to two-letter color codes. */
const AI_ROLE_TO_COLOR: Record<string, string> = {
  source: 'bu', transform: 'or', target: 'gn',
  good: 'gn', warn: 'ye', fail: 'rd',
  gy: 'gy',
};

/**
 * Resolves a semantic AI role or raw color code to a two-letter color code; unknown input yields
 * 'gy' (gray).
 */
export function resolveAiColor(role: string): string {
  return AI_ROLE_TO_COLOR[role] ?? 'gy';
}

/** AI color codes mapped to theme-aware glow and shadow CSS variables for highlighted nodes. */
export const AI_COLOR_GLOW: Record<string, { glow: string; shadow: string }> = {
  bu: { glow: 'var(--ln-ai-bu-glow)', shadow: 'var(--ln-ai-bu-shadow)' },
  gn: { glow: 'var(--ln-ai-gn-glow)', shadow: 'var(--ln-ai-gn-shadow)' },
  rd: { glow: 'var(--ln-ai-rd-glow)', shadow: 'var(--ln-ai-rd-shadow)' },
  ye: { glow: 'var(--ln-ai-ye-glow)', shadow: 'var(--ln-ai-ye-shadow)' },
  or: { glow: 'var(--ln-ai-or-glow)', shadow: 'var(--ln-ai-or-shadow)' },
  gy: { glow: 'var(--ln-ai-gy-glow)', shadow: 'var(--ln-ai-gy-shadow)' },
};

/**
 * True for a dark or high-contrast VS Code theme, read from `data-vscode-theme-kind` on the body.
 */
function isDarkTheme(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const kind = getThemeKind();
  return kind === 'vscode-dark' || kind === 'vscode-high-contrast';
}
