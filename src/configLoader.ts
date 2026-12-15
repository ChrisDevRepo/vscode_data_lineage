import { parseParseRulesYaml } from './configCore';
import { loadRules } from './engine/sqlBodyParser';
import {
  isDmvQuery, parseBuiltInDmvConfig, parseDmvQueriesYaml,
  REQUIRED_DMV_QUERIES, type DmvQuery,
} from './engine/connectionManager';
import { EMPTY_TEMPLATE_SET, resolveAiOutputTemplates } from './ai/prompting/outputTemplates';
import { AI_TEMPLATE_SCHEMA_VERSION, type AiOutputTemplateSet } from './ai/session/types';
import type { Notifier } from './ports';
import type { Logger } from './utils/log';
import { errorMessage } from './utils/errorMessage';
import { createNotices } from './utils/notifications';

/** YAML source resolved by the host; the loader owns parsing and fallback. */
interface ConfigFile {
  readonly path: string;
  read(): Promise<string>;
}

/** A host's configured override and, when resolvable, the file it names. */
interface ConfigOverride {
  readonly path: string;
  readonly name: string;
  readonly file?: ConfigFile;
  remember?(): Promise<void>;
}

/** The bundled and configured YAML files supplied by a host. */
interface ConfigFiles {
  bundled(name: string): ConfigFile;
  custom?(setting: string): ConfigOverride | undefined;
}

/**
 * Reads the app's bundled and custom YAML through host-supplied file and notification ports.
 * Without a logger, a bundled parse-rule or template read failure is raised to the caller.
 */
export function createConfigLoader(files: ConfigFiles, logger?: Logger, notifier?: Notifier) {
  const notices = notifier && createNotices(notifier);
  const warning = (operation: string, message: string, context: Record<string, unknown>) => {
    if (logger && notices) notices.notifyWarningOnce(logger, operation, message, context);
    else logger?.warn(operation);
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
      if (notices) notices.notifyErrorOnce(logger, operation, message, error, { path: file.path });
      else logger.error(operation, error);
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
      if (message) warn(message, { reason, fallback: 'built-in defaults' });
      else logger?.debug(`Fallback ${label} custom → built-in: ${reason}, path "${path}"`);
    };
    if (!override.file) {
      fallback('cannot resolve path');
      return;
    }
    try {
      const applied = apply(await read(override.file, label, 'custom'), { name: override.name, path }, warn);
      if (applied !== undefined) await override.remember?.();
      return applied;
    } catch (error) {
      fallback(errorMessage(error));
    }
  }

  return {
    /** Installs parsing rules and returns the display label of the rules in use. */
    async loadParseRules(): Promise<string | undefined> {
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
      const result = loadRules(config, override ? bundled : undefined);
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
      return result.usedDefaults ? 'built-in rules (fallback)' : override ? `custom (${override.name})` : 'built-in rules';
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
          const parsed = parseDmvQueriesYaml(text);
          if (parsed.version !== bundled.version) {
            warn(
              `Custom DMV queries declare version ${String(parsed.version ?? 'missing')} but this release ships ` +
              `version ${bundled.version} — the query contract changed. Start from the current bundled file and ` +
              `re-apply your edits; using built-in defaults until then.`,
              { customVersion: parsed.version ?? null, expectedVersion: bundled.version, fallback: 'built-in defaults' },
            );
            return;
          }
          const queries = parsed.queries ?? [];
          const valid = queries.filter((query, index): query is DmvQuery => {
            if (isDmvQuery(query)) return true;
            logger?.debug(`Skipped DMV query[${index}]: 'name' and 'sql' must be non-empty strings`);
            return false;
          });
          if (!valid.length) {
            warn('Custom DMV queries invalid — using built-in defaults.',
              { reason: 'missing or invalid queries array', fallback: 'built-in defaults' });
            return;
          }
          const missingNames = Object.values(REQUIRED_DMV_QUERIES).filter(name => !valid.some(query => query.name === name));
          if (missingNames.length) {
            warn(`Custom DMV queries missing: ${missingNames.join(', ')}. DB import may fail.`, { missingNames });
          }
          return { queries: valid, skipped: queries.length - valid.length };
        });
      const queries = override?.queries ?? bundled.queries;
      const skipped = override?.skipped ?? 0;
      logger?.[skipped > 0 ? 'warn' : 'info'](`Applied DMV queries: ${queries.length} loaded from ${override ? 'custom' : 'built-in'}, ${skipped} skipped`);
      return queries;
    },
  };
}
