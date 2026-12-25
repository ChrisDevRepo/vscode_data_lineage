/** The DACPAC connector: reads the metadata of a `.dacpac` file for the shared parser. */
import { Logger, trunc, LOG_TRUNC_LIST } from '../../utils/log';
import { requireCapability, safeBaseName, type DacpacFile, type HandlerState, type PortsFor } from '../host';
import type { MessageHandlers } from '../dispatch';
import { postProjectsList } from '../handlers/projects';
import type { DatabaseModel } from '../../engine/types';
import { extractDacpac, extractSchemaPreview, extractDacpacFiltered } from '../../engine/dacpacExtractor';
import { redactSecrets } from '../../utils/redact';
import { errorMessage } from '../../utils/errorMessage';
import type { CompiledParseRules } from '../../engine/sqlBodyParser';
import type { DacpacConnection } from '../../engine/projectStore';
import type { UiToHostMsg } from '../../engine/shared/bridgeContract';
import { buildExtensionConfig } from '../../configCore';
import {
  inlineNotices, isModelOverLimit,
  type LoadHost, type LoadLifecycle, type ReportLoadError, type SavedProject,
} from './lifecycle';

const MAX_DACPAC_BYTES = 50 * 1024 * 1024;

function isDacpacTooLarge(bytes: number, report: ReportLoadError): boolean {
  if (bytes <= MAX_DACPAC_BYTES) return false;
  const mb = (bytes / 1024 / 1024).toFixed(1);
  const message = `Dacpac too large (${mb} MB). Max supported is ${MAX_DACPAC_BYTES / 1024 / 1024} MB.`;
  report(
    'Validate dacpac size',
    message,
    new Error(`DACPAC size ${bytes} exceeds ${MAX_DACPAC_BYTES}`),
    { bytes, maxBytes: MAX_DACPAC_BYTES },
  );
  return true;
}

async function readDacpac(
  read: () => PromiseLike<Uint8Array>, report: ReportLoadError, signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const data = await read();
  if (!signal?.aborted && !isDacpacTooLarge(data.byteLength, report)) return data;
}

interface DacpacLoadOptions {
  readonly externalRefsEnabled?: boolean;
  readonly maxNodes?: number;
  readonly logger?: Logger;
  readonly report: ReportLoadError;
  readonly settingName?: (key: string) => string;
  readonly signal?: AbortSignal;
}

/** Reads and validates a full DACPAC load; a file or model over its limit goes to `report`. */
export async function loadDacpacModel(
  parseRules: CompiledParseRules,
  read: () => PromiseLike<Uint8Array>,
  options: DacpacLoadOptions,
): Promise<DatabaseModel | undefined> {
  const { externalRefsEnabled, maxNodes, logger, report, settingName, signal } = options;
  const data = await readDacpac(read, report, signal);
  if (!data || signal?.aborted) return;
  const model = await extractDacpac(parseRules, data, logger, { externalRefsEnabled });
  if (signal?.aborted || (maxNodes !== undefined
    && isModelOverLimit(model, maxNodes, report, settingName))) return;
  return model;
}

type DacpacMessage = 'open-dacpac' | 'load-demo' | 'dacpac-visualize';

/** Loads a model from a DACPAC file, a saved DACPAC project or the bundled demo. */
export function createDacpacConnector(
  state: HandlerState,
  ports: PortsFor<'channel' | 'store' | 'dacpacs' | 'settingName', keyof LoadHost>,
  { parseRules, inlineError, installModel, loadHandler }: LoadLifecycle,
) {
  const { channel, store } = ports;
  const { getSession } = state;
  // A request needing an omitted group is refused on arrival, not when the handlers are built.
  const dacpacs = () => requireCapability(ports.dacpacs, 'DACPAC files');
  const bridgeLogger = Logger.create(channel, 'Bridge');
  const dacpacLogger = Logger.create(channel, 'Dacpac');

  function install(model: DatabaseModel, project?: { id: string; name: string } | null): void {
    const conn = project && store.load()?.projects.find(p => p.id === project.id)?.connection;
    const sourceLabel = conn?.type === 'dacpac' ? `dacpac (${safeBaseName(conn.path) || 'dacpac'})` : 'dacpac';
    installModel(model, { sourceLabel, project });
  }

  async function previewDacpac(file: DacpacFile, host: LoadHost, signal: AbortSignal) {
    const data = await readDacpac(() => file.read(), inlineError(host, dacpacLogger), signal);
    if (data && !signal.aborted) return extractSchemaPreview(data);
  }

  type DacpacPreview = NonNullable<HandlerState['cachedDacpac']>;
  /**
   * Builds the selected schemas of a parsed dacpac and installs the model, unless it is over the
   * object limit.
   */
  function installFilteredDacpac(
    host: LoadHost,
    dacpac: DacpacPreview,
    schemas: readonly string[],
    config: ReturnType<typeof buildExtensionConfig>,
    project: { id: string; name: string } | null,
    sourceName: string,
  ): void {
    const logger = Logger.create(channel, 'Parse');
    const model = extractDacpacFiltered(parseRules(), dacpac.elements, new Set(schemas), dacpac.dspName, logger, {
      externalRefsEnabled: config.externalRefs.enabled,
      identifierCaseSensitive: dacpac.identifierCaseSensitive,
      databaseName: dacpac.databaseName,
    });
    if (isModelOverLimit(model, config.maxNodes, inlineError(host, logger), ports.settingName)) return;
    logger.info(`Dacpac filtered — ${model.nodes.length} nodes, ${model.edges.length} edges`);
    install(model, project);
    host.postMessage({ type: 'model-loaded', model, config, sourceName, projectId: project?.id });
  }

  const loadDemo = loadHandler(async (host, live) => {
    const config = buildExtensionConfig(host.getConfiguration());
    try {
      const demo = dacpacs().demo();
      dacpacLogger.debug(`Loading demo dacpac from: ${demo.path}`);
      const logger = Logger.create(channel, 'Parse');
      const model = await loadDacpacModel(parseRules(), () => demo.read(), {
        externalRefsEnabled: config.externalRefs.enabled,
        maxNodes: config.maxNodes,
        logger,
        report: inlineError(host, logger),
        settingName: ports.settingName,
        signal: live(),
      });
      if (!model || live().aborted) return;
      install(model);
      getSession().projectName = 'Demo';
      dacpacLogger.info(`Demo loaded: ${model.nodes.length} nodes`);
      host.postMessage({ type: 'model-loaded', model, config, sourceName: 'AdventureWorks (Demo)', autoVisualize: true, isDemo: true });
    } catch (err) {
      if (live().aborted) return;
      const msg = redactSecrets(errorMessage(err));
      inlineNotices.notifyError(
        dacpacLogger,
        'Load demo',
        `Data Lineage: Failed to load demo — ${msg}`,
        err,
        { asset: 'assets/demo.dacpac' },
      );
      host.postMessage({ type: 'load-error', message: `Failed to load demo — ${msg}` });
    }
  });

  /** Reopens a saved DACPAC project: its stored schemas, or the schema selection without any. */
  async function openProject(host: LoadHost, live: () => AbortSignal, connection: DacpacConnection, saved: SavedProject): Promise<void> {
    try {
      const file = dacpacs().file(connection.path);
      bridgeLogger.debug(`Reading dacpac file: ${file.path}`);
      const extracted = await previewDacpac(file, host, live());
      if (!extracted || live().aborted) return;

      await saved.update();
      if (live().aborted) return;
      const latest = saved.current();
      postProjectsList(host, store.load(), bridgeLogger);

      const config = buildExtensionConfig(host.getConfiguration());
      const schemas = connection.schemas;

      if (schemas && schemas.length > 0) {
        bridgeLogger.debug(`Extracting filtered dacpac for schemas: ${trunc(schemas, LOG_TRUNC_LIST)}`);
        installFilteredDacpac(host, extracted, schemas, config, latest, latest.name);
      } else {
        bridgeLogger.debug('No schemas in project, showing preview');
        const { preview } = extracted;
        state.cachedDacpac = extracted;
        host.postMessage({ type: 'dacpac-schema-preview', preview, config, sourceName: connection.displayName });
        dacpacLogger.info(`Schema preview — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
      }
    } catch (err) {
      if (live().aborted) return;
      if (dacpacs().isNotFound(err)) {
        bridgeLogger.warn('Dacpac file not found');
        bridgeLogger.debug(`Dacpac file not found: ${connection.path}`);
        host.postMessage({ type: 'last-dacpac-gone' });
      } else {
        const reason = redactSecrets(errorMessage(err));
        bridgeLogger.error('Load project', err);
        bridgeLogger.debug(`Load project failed: ${connection.path}`);
        host.postMessage({ type: 'load-error', message: `Could not load ${connection.displayName}: ${reason}` });
      }
    }
  }

  const handlers: Pick<MessageHandlers<UiToHostMsg>, DacpacMessage> = {
    'open-dacpac': loadHandler(async (host, live) => {
      let filePath: string | undefined;
      try {
        const file = await dacpacs().pick();
        if (live().aborted) return;
        if (!file) {
          bridgeLogger.info('Dacpac picker cancelled');
          host.postMessage({ type: 'load-cancelled' });
          return;
        }
        filePath = file.path;
        bridgeLogger.info('Dacpac selected');
        bridgeLogger.debug(`Selected dacpac: ${filePath}`);
        const config = buildExtensionConfig(host.getConfiguration());
        const extracted = await previewDacpac(file, host, live());
        if (!extracted || live().aborted) return;
        const { preview } = extracted;
        state.cachedDacpac = extracted;
        host.postMessage({
          type: 'dacpac-schema-preview',
          preview,
          config,
          sourceName: safeBaseName(filePath, '.dacpac') || 'dacpac',
          filePath,
        });
        dacpacLogger.info(`Schema preview — ${preview.schemas.length} schemas, ${preview.totalObjects} objects`);
      } catch (err) {
        if (live().aborted) return;
        const reason = redactSecrets(errorMessage(err));
        const name = (filePath && safeBaseName(filePath)) || 'DACPAC picker';
        dacpacLogger.error('Open dacpac', err);
        if (filePath) dacpacLogger.debug(`Open dacpac failed: ${filePath}`);
        host.postMessage({ type: 'load-error', message: `Could not open ${name}: ${reason}` });
      }
    }),
    'load-demo': loadDemo,
    'dacpac-visualize': loadHandler(async (host, _live, msg) => {
      if (!state.cachedDacpac) {
        bridgeLogger.error('Dacpac visualize', { code: 'session-expired' });
        host.postMessage({ type: 'load-error', message: 'Session expired. Please reopen the file.' });
        return;
      }
      const config = buildExtensionConfig(host.getConfiguration());
      const sess = getSession();
      const projectName = msg.projectName ?? sess.projectName ?? 'dacpac';
      try {
        installFilteredDacpac(host, state.cachedDacpac, msg.schemas, config, msg.projectId ? { id: msg.projectId, name: projectName } : null, projectName);
      } catch (err) {
        const reason = redactSecrets(errorMessage(err));
        dacpacLogger.error('Dacpac visualize', err);
        host.postMessage({ type: 'load-error', message: `Could not build the lineage model: ${reason}` });
      }
    }),
  };
  return { handlers, openProject };
}
