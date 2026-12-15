/** Loads public DACPAC data and production parse rules/templates into a headless session. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createConfigLoader } from '../../src/configLoader';
import { Logger, type LogChannel } from '../../src/utils/log';
import { loadDacpacModel } from '../../src/bridge/handlers/load';
import { bindModelToSession } from '../../src/bridge/bindModel';
import { AiSession } from '../../src/ai/session/session';
import { type TurnTokenBudget } from '../../src/ai/support/tokenBudget';
import { shippedTurnBudget } from './turnBudget';

/** Repository root: launchers run with the repository as their working directory. */
export function repoPath(...segments: string[]): string {
  return join(process.cwd(), ...segments);
}

function bundled(name: string) {
  const path = repoPath('assets', name);
  return { path, read: () => readFile(path, 'utf8') };
}

const files = createConfigLoader({ bundled });

/** Installs the shipped parser rules and reads the import queries for the headless runtime. */
export async function loadHarnessDatabaseConfig(channel: LogChannel) {
  await files.loadParseRules();
  return createConfigLoader({ bundled }, Logger.create(channel, 'Config')).loadDmvQueries();
}

/** Inputs for one headless session; every path defaults to the tracked fixture/asset. */
export interface HarnessSessionOptions {
  /** Absolute path of the dacpac to load. */
  readonly dacpacPath?: string;
  /**
   * The lane model's input window, in tokens.
   *
   * @remarks
   * Drives the calibration the chat host performs from the model's `maxInputTokens`.
   * A lane that does not know its window passes 0: the budget takes the named fallback window,
   * the chat host's behaviour for a model that reports none.
   */
  readonly contextWindow: number;
}

/** A fully loaded harness session plus the token budget calibrated for its lane. */
export interface HarnessSession {
  /** A session in the state a completed model load leaves behind. */
  readonly session: AiSession;
  /** Turn budget the caller's model port must carry (`calibrateTurnBudget` over lane window). */
  readonly budget: TurnTokenBudget;
}

/**
 * Builds one fully loaded session: parse rules, dacpac model, column store, bare graph, templates.
 *
 * @param options - Fixture paths and the lane's context window.
 * @returns The session and the budget calibrated for it.
 */
export async function createHarnessSession(options: HarnessSessionOptions): Promise<HarnessSession> {
  const dacpacPath = options.dacpacPath ?? repoPath('assets', 'demo.dacpac');

  // Rules FIRST: `parseSqlBody` recovers far fewer dependencies without them, so a graph built
  // before this call is merely smaller rather than wrong — the hardest kind of defect to notice.
  await files.loadParseRules();
  const model = await loadDacpacModel(() => readFile(dacpacPath));

  const session = new AiSession();
  session.templateSet = await files.loadAiOutputTemplates();
  bindModelToSession(session, model, { isDb: false, sourceLabel: 'dacpac' });
  const budget = shippedTurnBudget(options.contextWindow);
  return { session, budget };
}
