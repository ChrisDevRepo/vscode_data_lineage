import { parseParseRulesYaml } from './configCore';
import { compileParseRules, type CompiledParseRules } from './engine/sqlBodyParser';
import { resolveCatalogQueries } from './engine/catalogQueryGuard';
import { parseBuiltInDmvConfig, type DmvQuery } from './engine/connectionManager';
import { EMPTY_TEMPLATE_SET, resolveAiOutputTemplates } from './ai/prompting/outputTemplates';
import { AI_TEMPLATE_SCHEMA_VERSION, type AiOutputTemplateSet } from './ai/session/types';
import type { Notifier } from './ports';
import type { Logger } from './utils/log';
import { errorMessage } from './utils/errorMessage';
import { createNotices } from './utils/notifications';

/** YAML source resolved by the host; the loader owns parsing and fallback. */
export interface ConfigFile {
  readonly path: string;
  read(): Promise<string>;
}

/** A host's configured override and, when resolvable, the file it names. */
export interface ConfigOverride {
  readonly path: string;
  readonly name: string;
  readonly file?: ConfigFile;
  remember?(): Promise<void>;
}

/** The bundled and configured YAML files supplied by a host. */
export interface ConfigFiles {
  bundled(name: string): ConfigFile;
  custom?(setting: string): ConfigOverride | undefined;
}

/**
 * Reads bundled and custom YAML through host-supplied ports. Without a logger, a bundled parse-rule
 * or template failure is thrown to the caller.
 */
export function createConfigLoader(files: ConfigFiles, logger?: Logger, notifier?: Notifier) {
  const notices = createNotices(notifier);
  const warning = (operation: string, message: string, context: Record<string, unknown>) => {
    if (logger) notices.notifyWarningOnce(logger, operation, message, context);
  };

  function read(file: ConfigFile, label: string, source: 'built-in' | 'custom') {
    logger?.debug(`Reading ${label} ${source}: ${file.path}`);
    return file.read();
  }

  async function builtIn<T>(
    name: string, label: string, degraded: string, parse: (text: string) => T,
  ): Promise<T | undefined> {
    const file = files.bundled(name);
    try {
      return parse(await read(file, label, 'built-in'));
    } catch (error) {
      if (!logger) throw error;
      const operation = `Load built-in ${label}`;
      const message = `Data Lineage: failed to load built-in ${label} — ${degraded}. See the application log for details.`;
      notices.notifyErrorOnce(logger, operation, message, error, { path: file.path });
    }
  }

  async function custom<T>(
    setting: string,
    label: string,
    fallbackMessage: (path: string, unresolved: boolean) => string | undefined,
    apply: (
      text: string,
      source: Pick<ConfigOverride, 'path' | 'name'>,
      warn: (message: string, context: Record<string, unknown>) => void,
    ) => T | undefined,
  ): Promise<T | undefined> {
    const override = files.custom?.(setting);
    if (!override) return;
    const path = override.file?.path ?? override.path;
    const warn = (message: string, context: Record<string, unknown>) => (
      warning(`Load custom ${label}`, message, { ...context, path, setting })
    );
    const fallback = (reason: string) => {
      const message = fallbackMessage(path, !override.file);
      if (message) {
        warn(message, { reason, fallback: 'built-in defaults' });
        return;
      }
      logger?.warn(`Fallback ${label} custom → built-in: ${reason}`);
      logger?.debug(`Fallback ${label} custom → built-in: path "${path}"`);
    };
    if (!override.file) {
      fallback('cannot resolve path');
      return;
    }
    let applied: T | undefined;
    try {
      applied = apply(await read(override.file, label, 'custom'), { name: override.name, path }, warn);
    } catch (error) {
      fallback(errorMessage(error));
      return;
    }
    if (applied !== undefined && override.remember) {
      try {
        await override.remember();
      } catch (error) {
        warn(`Using custom ${label} from "${path}", but the resolved path could not be saved.`,
          { reason: errorMessage(error) });
      }
    }
    return applied;
  }

  return {
    /** Compiles the parsing rules in use with their label; `undefined` when no config loads. */
    async loadParseRules(): Promise<{ rules: CompiledParseRules; label: string } | undefined> {
      const bundled = await builtIn('defaultParseRules.yaml', 'parse rules',
        'SQL lineage parsing may be degraded', parseParseRulesYaml);
      const override = await custom('parseRulesFile', 'parse rules',
        (path, unresolved) => unresolved ? undefined : `Failed to load custom parse rules from "${path}" — using built-in defaults. See the application log for details.`,
        (text, source, warn) => {
          const config = parseParseRulesYaml(text);
          if (config.rules) return { config, name: source.name };
          warn(`Custom parse rules invalid at "${source.path}" — using built-in defaults.`,
            { reason: 'missing or invalid rules array', fallback: 'built-in defaults' });
        });
      const config = override?.config ?? bundled;
      if (!config) {
        logger?.error('parse rule load', { code: 'no-config' });
        return;
      }
      const result = compileParseRules(config, override ? bundled : undefined);
      const source = override ? (result.usedDefaults ? 'built-in (fallback)' : 'custom') : 'built-in';
      for (const error of result.errors) logger?.debug(`Skipped parse rule: ${error}`);
      logger?.info(`Applied parse rules: ${result.loaded} loaded from ${source}, ${result.skipped.length} skipped`);
      if (result.skipped.length > 0 || result.usedDefaults) {
        warning('Apply parse rules', result.loaded === 0
          ? 'Data Lineage: Parse rules config invalid — see the application log.'
          : result.usedDefaults
            ? 'Data Lineage: the custom parse rules file has no valid rule — extraction uses the built-in rules. See the application log.'
            : `Data Lineage: ${result.skipped.length} parse rule(s) skipped as invalid — extraction runs with the remaining ${result.loaded}. See the application log.`, {
          source,
          reason: result.loaded === 0 || result.usedDefaults ? 'no valid rules in config' : 'invalid rules skipped',
          skipped: result.skipped.length, loaded: result.loaded,
        });
      }
      const label = result.usedDefaults ? 'built-in rules (fallback)' : override ? `custom (${override.name})` : 'built-in rules';
      return { rules: result.rules, label };
    },

    /** Loads the bundled templates overlaid by an override with the current schema version. */
    async loadAiOutputTemplates(): Promise<AiOutputTemplateSet> {
      const parse = (text: string, base?: AiOutputTemplateSet) => {
        const result = resolveAiOutputTemplates(text, base);
        for (const { what, key, reason } of result.skipped) {
          logger?.warn(`Skipped ${what}: ${reason}`);
          logger?.debug(`Skipped ${what} '${key}'`);
        }
        return result;
      };
      const bundled = await builtIn('aiOutputTemplates.yaml', 'AI output templates',
        'AI descriptions may be degraded', parse);
      const base = bundled?.value ?? EMPTY_TEMPLATE_SET;
      const override = await custom('ai.outputTemplateFile', 'AI output templates',
        (path) => `Data Lineage: Failed to load custom AI output templates from "${path}" — using built-in defaults.`,
        (text, _source, warn) => {
          const result = parse(text, base);
          const version = result.incompatibleVersion;
          if (version === undefined) return result;
          warn(
            `Data Lineage: Custom AI output templates declare schemaVersion ${String(version ?? 'missing')} but this ` +
            `release expects ${AI_TEMPLATE_SCHEMA_VERSION} — the template structure changed. Start from the current ` +
            `bundled file and re-apply your edits; using built-in defaults until then.`,
            { customVersion: version ?? null, expectedVersion: AI_TEMPLATE_SCHEMA_VERSION, fallback: 'built-in defaults' },
          );
        });
      const keys = override?.loadedKeys ?? [];
      const overlaid = override ? ` overlaid from custom (${keys.join(', ') || 'none'})` : ' overlaid';
      logger?.info(`Applied AI templates: ${bundled?.loadedKeys.length ?? 0} loaded from built-in, ${keys.length}${overlaid}`);
      return override?.value ?? base;
    },

    /** Loads the bundled or validated custom import queries for the current contract version. */
    async loadDmvQueries(): Promise<DmvQuery[]> {
      const bundled = parseBuiltInDmvConfig(await read(files.bundled('dmvQueries.yaml'), 'DMV queries', 'built-in'));
      const override = await custom('dmvQueriesFile', 'DMV queries',
        (path, unresolved) => unresolved
          ? `Cannot resolve DMV queries path "${path}" — using built-in defaults.`
          : 'Failed to load custom DMV queries — using built-in defaults. See the application log.',
        (text, _source, warn) => {
          const resolved = resolveCatalogQueries(text, bundled);
          if (!resolved.ok) {
            const target = resolved.queryName ? ` (${resolved.queryName})` : '';
            warn(
              resolved.code === 'invalid-version'
                ? `Custom DMV queries do not match contract version ${bundled.version} — start from the current `
                  + 'bundled file and re-apply your edits; using built-in defaults until then.'
                : `Custom DMV queries rejected${target}: ${resolved.reason} Using built-in defaults.`,
              {
                code: resolved.code,
                queryName: resolved.queryName ?? null,
                expectedVersion: bundled.version,
                fallback: 'built-in defaults',
              },
            );
            return;
          }
          return { queries: resolved.queries, overridden: resolved.overridden.length };
        });
      const queries = override?.queries ?? bundled.queries;
      const source = override ? `custom (${override.overridden} overridden)` : 'built-in';
      logger?.info(`Applied DMV queries: ${queries.length} loaded from ${source}`);
      return queries;
    },
  };
}
