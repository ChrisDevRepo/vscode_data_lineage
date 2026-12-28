import { parseAiOutputTemplatesYaml, readAiOutputSections, REQUIRED_AI_TEMPLATE_KEYS } from '../../configCore';
import type { Logger } from '../../utils/log';
import { AI_TEMPLATE_SCHEMA_VERSION, EMPTY_AI_TEMPLATES, type AiOutputTemplateSet } from '../session/types';
import { BUNDLED_OUTPUT_DEFINITIONS, OUTPUT_DEFINITION_KEYS, type OutputDefinitionKey } from './outputDefinitions';

/** Default set for a host that could not read the bundled templates. */
export const EMPTY_TEMPLATE_SET: AiOutputTemplateSet = Object.freeze({
  templates: Object.freeze({ ...EMPTY_AI_TEMPLATES }),
  sections: Object.freeze({}),
  definitions: BUNDLED_OUTPUT_DEFINITIONS,
});

interface SkippedItem {
  readonly what: 'AI template' | 'AI template sections' | 'AI definition';
  /** File-supplied key for local debug output only. */
  readonly key: string;
  readonly reason: string;
}

/** Resolution diagnostics contain no instruction bodies or section values. */
export interface TemplateResolution {
  readonly value: AiOutputTemplateSet;
  readonly loadedKeys: readonly string[];
  readonly skipped: readonly SkippedItem[];
  /** A rejected overlay version, or null if the overlay omitted its version. */
  readonly incompatibleVersion?: number | null;
}

/** Logs the entries a template file lost; the caller reports an incompatible version. */
export function logSkippedTemplates({ skipped }: TemplateResolution, logger?: Logger): void {
  for (const { what, key, reason } of skipped) {
    logger?.warn(`Skipped ${what}: ${reason}`);
    logger?.debug(`Skipped ${what} '${key}'`);
  }
}

/**
 * Resolves a bundled YAML file or, with a base set, a partial user overlay. An incompatible bundle
 * throws and an incompatible overlay leaves the base intact. Invalid label lists affect only
 * that recipe's labels.
 *
 * @throws If YAML syntax or the file structure is invalid.
 */
export function resolveAiOutputTemplates(text: string, base?: AiOutputTemplateSet): TemplateResolution {
  // YAML parser errors can quote the private document in the exception message.
  let parsed;
  try {
    parsed = parseAiOutputTemplatesYaml(text);
  } catch {
    throw new Error('Invalid AI output template YAML or structure.');
  }
  if (parsed.schemaVersion !== AI_TEMPLATE_SCHEMA_VERSION) {
    if (!base) throw new Error('Missing or incompatible AI output template bundle version.');
    return { value: base, loadedKeys: [], skipped: [], incompatibleVersion: parsed.schemaVersion ?? null };
  }

  const defaults = base ?? EMPTY_TEMPLATE_SET;
  const templates = { ...defaults.templates };
  const skipped: SkippedItem[] = [];
  const loadedKeys: string[] = [];
  const malformed = (what: SkippedItem['what'], key: string) => {
    if (!base) throw new Error(`Invalid AI output template bundle entry '${key}'.`);
    skipped.push({ what, key, reason: 'entry is not an object with string fields' });
  };
  for (const key of Object.keys(parsed)) {
    if (key !== 'schemaVersion' && key !== 'definitions' && !Object.hasOwn(templates, key)) {
      skipped.push({ what: 'AI template', key, reason: `unknown key — must be one of ${REQUIRED_AI_TEMPLATE_KEYS.join(', ')}` });
    }
  }
  for (const key of REQUIRED_AI_TEMPLATE_KEYS) {
    const entry = parsed[key];
    const instruction = entry?.instruction?.trim();
    if (Object.hasOwn(parsed, key) && !entry) {
      malformed('AI template', key);
    } else if (instruction) {
      templates[key] = instruction;
      loadedKeys.push(key);
    } else if (!base || entry !== undefined) {
      skipped.push({ what: 'AI template', key, reason: "missing or blank 'instruction' field" });
    }
  }

  const { sections, rejected } = readAiOutputSections(parsed);
  for (const key of rejected) {
    skipped.push({ what: 'AI template sections', key, reason: 'must be a non-empty list of section labels' });
  }
  for (const labels of Object.values(sections)) Object.freeze(labels);

  const definitions = { ...defaults.definitions };
  if (Object.hasOwn(parsed, 'definitions') && !parsed.definitions) malformed('AI definition', 'definitions');
  for (const [key, patch] of Object.entries(parsed.definitions ?? {})) {
    if (!Object.hasOwn(definitions, key)) {
      skipped.push({ what: 'AI definition', key, reason: `unknown key — must be one of ${OUTPUT_DEFINITION_KEYS.join(', ')}` });
    } else if (!patch) {
      malformed('AI definition', key);
    } else if (patch.text !== undefined) {
      const text = patch.text.trim();
      if (text) {
        definitions[key as OutputDefinitionKey] = text;
        loadedKeys.push(`definitions.${key}`);
      } else skipped.push({ what: 'AI definition', key, reason: "blank 'text' field" });
    }
  }
  const value = Object.freeze({
    templates: Object.freeze(templates),
    sections: Object.freeze({ ...defaults.sections, ...sections }),
    definitions: Object.freeze(definitions),
  });
  return { value, loadedKeys, skipped };
}
