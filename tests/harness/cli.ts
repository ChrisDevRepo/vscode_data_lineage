/**
 * Optional service runners; no question registry, scoring, campaign scheduling, or default service
 * calls.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { sanitizeProviderErrorDiagnostic } from '../../src/ai/support/text';
import { AiTraceWriter } from '../../src/ai/observability/aiTraceWriter';
import { fileTraceSink } from '../../src/ai/observability/fileTraceSink';
import { apiKeySecretName, isNamedEntry, parseModelEntries, type ModelEntry } from '../../src/ai/providers/modelEntries';
import { createConfiguredModelPort } from '../../src/ai/providers/modelPortFactory';
import { loadLmCatalog } from '../../src/host-vscode/vscodeLmTransport';
import { vscodeLmLane } from '../../src/host-vscode/vscodeLmLane';
import type { ProviderModelPortOptions, ProviderModelPort } from '../../src/ai/model/providerModelPort';
import type { AiSession } from '../../src/ai/session/session';
import { discoveryFollowupRequest, followupButtons } from '../../src/bridge/followupButtons';
import type { FilterChangedState } from '../../src/bridge/handlers/settings';
import { UiToHostMsgSchema } from '../../src/engine/shared/bridgeContract';
import { readStoredRun, type StoredAiRun } from '../../src/ai/session/runStore';
import { BuiltInConnectionSchema } from '../../src/engine/db/connectionSettings';
import { openBuiltInSession } from '../../src/engine/db/builtInProvider';
import { DEFAULT_CONFIG } from '../../src/engine/types';
import { importDatabase, previewDatabase } from '../../src/engine/databaseImport';
import { createHeadlessLogger } from './headlessLogger';
import { statedCard } from './cardCheck';
import { GateRoundSchema, StatedCardSchema, type GateRoundPolicy, type StatedCard } from './gatePolicy';
import { runHarnessTurn, type HarnessTurnOptions } from './runTurn';
import { createHarnessSession, loadHarnessDatabaseConfig, loadHarnessParseRules, repoPath } from './sessionFactory';
import { setShimLogSink } from './vscodeHostShim';

const DEFAULT_PROMPT = 'Summarize the loaded database and its main dependencies.';
const HELP = `Optional testing toolset (no scoring):
  npm run test:ai:headless -- [--dacpac FILE] [--prompt TEXT] [--followup TEXT|click:LABEL ...]
                            [--gate JSON] [--cards open|closed] [--expect-cards JSON]
                            [--ui-state FILE] [--stored-run FILE]
                            [--timeout-ms N] [--trace-verbose]
  npm run test:db:smoke -- [--timeout-ms N]
AI runs one model entry on the product provider port: AI_TEST_ENDPOINT (the entry url),
AI_TEST_API_KEY, AI_TEST_MODEL, AI_TEST_API_TYPE (chat-completions|responses),
or, for a named provider, AI_TEST_PROVIDER (azure|openai|anthropic; the url only where the provider needs one) and optional AI_TEST_EFFORT instead of AI_TEST_API_TYPE,
AI_TEST_MAX_INPUT_TOKENS, AI_TEST_MAX_OUTPUT_TOKENS, optional AI_TEST_FORCED_TOOL_CHOICE
(true sends a forced choice on responses) and AI_TEST_REQUEST_BODY (JSON; generic endpoints may include the thinking level).
A VS Code language model instead (only inside an extension host that lists it; the shim has no vscode.lm):
AI_TEST_VSCODE_LM_SELECTOR, the vendor, family and/or id of a model the host lists, as JSON; no endpoint, key or input window (the model reports it).
DB uses DB_TEST_SERVER, DB_TEST_DATABASE, DB_TEST_USER, DB_TEST_PASSWORD, optional
DB_TEST_PORT, DB_TEST_ENCRYPT and DB_TEST_TRUST_SERVER_CERTIFICATE. All services require explicit setup.
Artifacts are written only under ignored test-results/headless. AI gates are
simulated: --gate takes a JSON array of rounds, round N answering card N across the run's turns;
a card past the list is held open (run.json turns[].unansweredCard). A round is {"kind":"approve"},
{"kind":"deny"} or {"kind":"refine","instruction":"..."}. Without --gate every card is approved.
--expect-cards takes a JSON array with the card each turn is expected to show, null for none, such as
{"origin":"[dbo].[Orders]","depthIntent":{"upstream":{"levels":1,"exactness":"exact"},"downstream":{"levels":0,"exactness":"exact"}}}.
A card that differs gets one Change that names the wrong fields, then its round's answer (run.json correction).
"afterChange", a list of such cards in it, states the card after the turn's first, second, ... refine round.
--ui-state FILE is the screen the user has open: the filter-changed buffer the webview posts (JSON, checked by the bridge
schema); --stored-run FILE is the run a bookmark of that screen holds (JSON, checked by the run-store schema).
--cards closed (default) stops before the next --followup once a card is held open (run.json
stoppedAfterTurn, stopReason unanswered_card); --cards open continues with it.
--followup click:LABEL is the user's click on the chat panel's follow-up button LABEL: the session must
offer that button after the previous turn (else the run fails as a harness error naming the label), and
the request follows the panel path for "Start deeper hop-by-hop analysis" and "Show graph preview".
This runner does not test interactive VS Code consent.`;

/** The JSON array an option holds, each entry read by `schema`. */
function jsonList<T>(flag: string, schema: z.ZodType<T>, value: string): T[] {
  try {
    return z.array(schema).parse(JSON.parse(value));
  } catch (error) {
    throw error instanceof z.ZodError ? error : new Error(`${flag} must be a JSON array.`);
  }
}

/** Parses bounded runner options; rejects unknown flags before any service call. */
export function parseOptions(kind: string, args: readonly string[]) {
  let dacpac = repoPath('assets', 'demo.dacpac');
  let prompt = DEFAULT_PROMPT;
  let timeoutMs = 300_000;
  let verbose = false;
  let gate: GateRoundPolicy[] | undefined;
  let cards: 'open' | 'closed' = 'closed';
  let expectCards: Array<StatedCard | null> = [];
  const followups: string[] = [];
  let uiState: FilterChangedState | undefined;
  let storedRun: StoredAiRun | undefined;
  const fixture = (path: string): unknown => JSON.parse(readFileSync(resolve(path), 'utf8'));
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (kind === 'ai' && flag === '--trace-verbose') {
      verbose = true;
      continue;
    }
    if (!(flag === '--timeout-ms' || kind === 'ai' && ['--dacpac', '--prompt', '--followup', '--gate', '--cards', '--expect-cards', '--ui-state', '--stored-run'].includes(flag))) {
      throw new Error(`Unknown option ${flag}. Use --help.`);
    }
    const value = args[++i];
    if (!value?.trim() || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    if (flag === '--timeout-ms') timeoutMs = z.coerce.number().int().min(1).max(7_200_000).parse(value);
    if (flag === '--dacpac') dacpac = resolve(value);
    if (flag === '--prompt') prompt = value;
    if (flag === '--followup') followups.push(value);
    if (flag === '--cards') cards = z.enum(['open', 'closed']).parse(value);
    if (flag === '--ui-state') {
      const message = UiToHostMsgSchema.parse({ type: 'filter-changed', uiState: fixture(value) });
      if (message.type === 'filter-changed') uiState = message.uiState;
    }
    if (flag === '--stored-run') {
      storedRun = readStoredRun({ get: () => fixture(value) }, 'fixture');
      if (!storedRun) throw new Error('--stored-run is not a stored run.');
    }
    if (flag === '--gate') gate = jsonList(flag, GateRoundSchema, value);
    if (flag === '--expect-cards') expectCards = jsonList(flag, StatedCardSchema.nullable(), value);
  }
  return { dacpac, prompt, followups, gate, cards, expectCards, timeoutMs, verbose, uiState, storedRun };
}

/** Resolves a typed follow-up or the request for an offered `click:LABEL` action. */
export function followupRequest(step: string, session: AiSession): Pick<HarnessTurnOptions, 'prompt' | 'executionTrigger'> {
  if (!step.startsWith('click:')) return { prompt: step };
  const label = step.slice('click:'.length).trim();
  const button = followupButtons(session).find(candidate => candidate.label === label);
  if (!button) throw new Error(`Harness error: follow-up click "${label}" is not offered by the session.`);
  if (!button.offerId) throw new Error(`Harness error: follow-up click "${label}" is not supported by this runner.`);
  const offer = discoveryFollowupRequest(session, button.offerId);
  if (!offer) throw new Error(`Harness error: follow-up click "${label}" is not offered by the session.`);
  return offer.request;
}

/** Resolves SQL-login configuration without provisioning a database or persisting credentials. */
export function databaseConfig(env: NodeJS.ProcessEnv) {
  for (const key of ['DB_TEST_SERVER', 'DB_TEST_DATABASE', 'DB_TEST_USER', 'DB_TEST_PASSWORD']) {
    if (!env[key]?.trim()) throw new Error(`Set ${key} for the database smoke.`);
  }
  const bool = (key: string, fallback: boolean) => {
    if (env[key] === undefined || env[key] === '') return fallback;
    return z.enum(['true', 'false']).parse(env[key]) === 'true';
  };
  return BuiltInConnectionSchema.parse({
    id: 'headless-smoke', name: 'Headless smoke', authenticationType: 'sqlLogin',
    server: env.DB_TEST_SERVER, database: env.DB_TEST_DATABASE, user: env.DB_TEST_USER,
    ...(env.DB_TEST_PORT ? { port: z.coerce.number().int().min(1).max(65535).parse(env.DB_TEST_PORT) } : {}),
    encrypt: bool('DB_TEST_ENCRYPT', true), trustServerCertificate: bool('DB_TEST_TRUST_SERVER_CERTIFICATE', false),
  });
}

/**
 * The model entry the AI_TEST_* variables describe, read by the product's own entry schema (the
 * same validation `ai.models` gets). Faults name the entry field (the AI_TEST_* variable of the
 * same name), never a value.
 */
export function aiTestEntry(env: NodeJS.ProcessEnv): ModelEntry {
  const text = (key: string) => env[key]?.trim() || undefined;
  const provider = text('AI_TEST_PROVIDER');
  const wire = provider ? [] : ['AI_TEST_ENDPOINT', 'AI_TEST_API_TYPE'];
  const missing = [...wire, 'AI_TEST_MODEL', 'AI_TEST_MAX_INPUT_TOKENS', 'AI_TEST_MAX_OUTPUT_TOKENS'].filter(key => !text(key));
  if (missing.length) throw new Error(`Set ${missing.join(', ')} for the headless AI run (npm run test:ai:headless).`);
  if (!text('AI_TEST_API_KEY')) throw new Error('Set AI_TEST_API_KEY for the headless AI run (npm run test:ai:headless).');
  const forced = text('AI_TEST_FORCED_TOOL_CHOICE');
  if (forced !== undefined && forced !== 'true' && forced !== 'false') throw new Error('AI_TEST_FORCED_TOOL_CHOICE must be true or false.');
  let requestBody: unknown;
  try {
    requestBody = text('AI_TEST_REQUEST_BODY') === undefined ? undefined : JSON.parse(text('AI_TEST_REQUEST_BODY')!);
  } catch {
    throw new Error('AI_TEST_REQUEST_BODY must be JSON.');
  }
  const { entries, invalid } = parseModelEntries([{
    id: 'headless', name: 'Headless', model: text('AI_TEST_MODEL'),
    ...(text('AI_TEST_ENDPOINT') ? { url: text('AI_TEST_ENDPOINT') } : {}),
    ...(provider ? { provider } : {}),
    ...(text('AI_TEST_API_TYPE') ? { apiType: text('AI_TEST_API_TYPE') } : {}),
    ...(text('AI_TEST_EFFORT') ? { effort: text('AI_TEST_EFFORT') } : {}),
    maxInputTokens: Number(text('AI_TEST_MAX_INPUT_TOKENS')), maxOutputTokens: Number(text('AI_TEST_MAX_OUTPUT_TOKENS')),
    ...(forced === undefined ? {} : { forcedToolChoice: forced === 'true' }),
    ...(requestBody === undefined ? {} : { requestBody }),
  }]);
  const [entry] = entries;
  if (!entry) throw new Error(`Invalid model entry: ${invalid.flatMap(entry => entry.issues).join('; ')}. Use --help.`);
  return entry;
}

/**
 * The port of the entry `aiTestEntry` read, through the product's own factory: the key sits where
 * SecretStorage holds a user's, and the entry's own `effort` is its thinking level.
 */
export function createAiTestPort(entry: ModelEntry, apiKey: string, options: ProviderModelPortOptions): Promise<ProviderModelPort> {
  return createConfiguredModelPort(
    { provider: 'api-key', environment: 'node', models: [entry], secrets: { get: async name => (name === apiKeySecretName(entry) ? apiKey : undefined) } },
    { ...options, entryId: entry.id },
  );
}

const LmSelectorSchema = z.strictObject({
  vendor: z.string().min(1).optional(),
  family: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
});

/**
 * The model selector AI_TEST_VSCODE_LM_SELECTOR holds (JSON); faults name the variable, never a
 * value.
 */
export function aiTestLmSelector(env: NodeJS.ProcessEnv): z.infer<typeof LmSelectorSchema> {
  let raw: unknown;
  try {
    raw = JSON.parse(env.AI_TEST_VSCODE_LM_SELECTOR ?? '');
  } catch {
    throw new Error('AI_TEST_VSCODE_LM_SELECTOR must be JSON.');
  }
  const parsed = LmSelectorSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid AI_TEST_VSCODE_LM_SELECTOR: ${parsed.error.issues.map(issue => issue.path.join('.') || 'selector').join(', ')}.`);
  return parsed.data;
}

/** Runs one selected smoke with explicit configuration and its runtime outcome. */
export async function main(kind: 'ai' | 'db', args: readonly string[]): Promise<number> {
  if (args.includes('--help')) { console.log(HELP); return 0; }
  let options: ReturnType<typeof parseOptions>;
  let entry: ModelEntry | undefined;
  let lmSelector: ReturnType<typeof aiTestLmSelector> | undefined;
  let db: ReturnType<typeof databaseConfig> | undefined;
  try {
    options = parseOptions(kind, args);
    if (kind === 'db') db = databaseConfig(process.env);
    else if (process.env.AI_TEST_VSCODE_LM_SELECTOR) lmSelector = aiTestLmSelector(process.env);
    else entry = aiTestEntry(process.env);
  } catch (error) {
    const detail = error instanceof z.ZodError
      ? `Invalid configuration fields: ${error.issues.map(issue => issue.path.join('.')).join(', ') || 'runner option'}.`
      : error instanceof TypeError ? 'Invalid service URL.' : error instanceof Error ? error.message : 'Invalid configuration.';
    console.error(`CONFIG: ${detail} Use --help and .env.example.`);
    return 4;
  }
  const runDir = repoPath('test-results', 'headless', `${kind}-${randomUUID()}`);
  mkdirSync(runDir, { recursive: true });
  const logger = createHeadlessLogger('headless', join(runDir, 'host.log'));
  setShimLogSink(line => logger.info(line));
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(), options.timeoutMs);
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  const result: Record<string, unknown> = { kind, runtime: 'error', durationMs: 0 };
  const started = Date.now();
  let traceWriter: AiTraceWriter | undefined;
  try {
    if (db) {
      const queries = await loadHarnessDatabaseConfig(logger);
      const session = await openBuiltInSession(db, {
        outputChannel: logger, loadQueries: async () => queries,
        queryTimeoutSeconds: () => DEFAULT_CONFIG.dmvQueryTimeout,
      }, { password: process.env.DB_TEST_PASSWORD, signal: controller.signal });
      if (!session) throw new Error('Database connection cancelled.');
      if (controller.signal.aborted) { await session.dispose(); throw new Error('Database connection cancelled.'); }
      const closeOnAbort = () => { void session.dispose().catch(() => logger.error('Database session cleanup failed.')); };
      controller.signal.addEventListener('abort', closeOnAbort, { once: true });
      try {
        const preview = await previewDatabase(session, { queries, timeoutMs: options.timeoutMs }, logger);
        if (!preview.totalObjects) throw new Error('No visible test objects; check metadata permissions.');
        const model = await importDatabase(session, {
          parseRules: await loadHarnessParseRules(), schemas: preview.schemas.map(s => s.name), queries, timeoutMs: options.timeoutMs, externalRefs: true,
        }, logger);
        if (!model.nodes.length) throw new Error('Metadata import returned no objects.');
        result.runtime = controller.signal.aborted ? 'cancelled' : 'ok';
        result.objects = model.nodes.length;
        result.edges = model.edges.length;
      } finally {
        controller.signal.removeEventListener('abort', closeOnAbort);
        await session.dispose();
      }
    } else {
      traceWriter = new AiTraceWriter(fileTraceSink);
      await traceWriter.enable(runDir, { origin: 'headless-harness', verbose: options.verbose });
      // A language model takes its window from the host (the first listed model that fits the
      // selector); an OpenAI entry runs on its key.
      const lm = lmSelector ? await loadLmCatalog() : undefined;
      const lmInfo = lmSelector ? lm!.find(info => Object.entries(lmSelector).every(([key, value]) => info[key as keyof typeof lmSelector] === value)) : undefined;
      if (lmSelector && !lmInfo) throw new Error('No VS Code language model matches AI_TEST_VSCODE_LM_SELECTOR.');
      const { session, budget } = await createHarnessSession({ dacpacPath: options.dacpac, contextWindow: lmInfo ? lmInfo.maxInputTokens : entry!.maxInputTokens });
      result.model = lmInfo ? lmInfo.id : entry!.model;
      result.apiType = lmInfo ? 'vscode-lm' : isNamedEntry(entry!) ? entry.provider : entry!.apiType;
      const turns: Array<{ outcome: string; modelCalls: number; gates: unknown; unansweredCard?: true; heldCard?: unknown }> = [];
      let answeredCards = 0;
      for (const [index, step] of [options.prompt, ...options.followups].entries()) {
        const request = index === 0 ? { prompt: step } : followupRequest(step, session);
        const requestId = randomUUID();
        const portOptions: ProviderModelPortOptions = { requestId, budget, traceVerbose: options.verbose, wireLog: record => { void traceWriter!.write(record); } };
        const port = lmInfo
          ? await createConfiguredModelPort({ provider: 'vscode-lm', environment: 'node', lanes: [vscodeLmLane(() => lm)] }, { ...portOptions, entryId: lmInfo.selectionId })
          : await createAiTestPort(entry!, process.env.AI_TEST_API_KEY!.trim(), portOptions);
        const turn = await runHarnessTurn({ session, model: port, requestId, ...request, runDir: join(runDir, `turn-${index + 1}`), logger, signal: controller.signal, traceWriter, ...(options.uiState === undefined ? {} : { uiState: options.uiState }), ...(options.storedRun ? { storedRun: options.storedRun } : {}), ...(options.gate ? { gate: options.gate, gateOffset: answeredCards } : {}), statedCard: (answered, changes) => statedCard(options.expectCards, index, answered, changes) });
        answeredCards += turn.gates.length;
        turns.push({ outcome: turn.outcome.outcome, modelCalls: turn.outcome.modelCalls, gates: turn.gates, ...(turn.unansweredCard ? { unansweredCard: true as const } : {}), ...(turn.heldCard ? { heldCard: turn.heldCard } : {}) });
        if (turn.outcome.outcome !== 'ok') break;
        if (turn.unansweredCard && options.cards === 'closed') {
          result.stoppedAfterTurn = index + 1;
          result.stopReason = 'unanswered_card';
          break;
        }
      }
      result.turns = turns;
      result.runtime = turns.at(-1)?.outcome ?? 'error';
      await traceWriter.close();
    }
  } catch (error) {
    const diagnostic = sanitizeProviderErrorDiagnostic(error, kind);
    const safeDiagnostic = JSON.stringify(diagnostic, (_key, value: unknown) => {
      if (typeof value !== 'string') return value;
      for (const key of ['DB_TEST_PASSWORD', 'AI_TEST_API_KEY']) {
        const secret = process.env[key];
        if (secret) value = (value as string).split(secret).join('[redacted]');
      }
      return value;
    });
    logger.error(`Smoke failed: ${safeDiagnostic}`);
    result.runtime = controller.signal.aborted ? 'cancelled' : 'error';
  } finally {
    clearTimeout(watchdog);
    process.removeListener('SIGINT', interrupt);
    await traceWriter?.close();
    setShimLogSink(() => {});
    result.durationMs = Date.now() - started;
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify({ ...result, artifacts: runDir }));
  }
  return result.runtime === 'cancelled' ? 3 : result.runtime !== 'ok' ? 2 : 0;
}
