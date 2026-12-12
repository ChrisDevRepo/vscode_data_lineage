/** Loads public DACPAC data and production parse rules/templates into a headless session. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseParseRulesYaml } from '../../src/configCore';
import { extractDacpac } from '../../src/engine/dacpacExtractor';
import { populateColumnStore } from '../../src/engine/modelBuilder';
import { loadRules } from '../../src/engine/sqlBodyParser';
import { buildBareGraph } from '../../src/ai/support/graphUtils';
import { AiSession } from '../../src/ai/session/session';
import { resolveAiOutputTemplates } from '../../src/ai/prompting/outputTemplates';
import { type TurnTokenBudget } from '../../src/ai/support/tokenBudget';
import { shippedTurnBudget } from './turnBudget';

/** Repository root: launchers run with the repository as their working directory. */
export function repoPath(...segments: string[]): string {
  return join(process.cwd(), ...segments);
}

/** Inputs for one headless session; every path defaults to the tracked fixture/asset. */
export interface HarnessSessionOptions {
  /** Absolute path of the dacpac to load. */
  readonly dacpacPath?: string;
  /** Parse rules applied before extraction; without them the recovered edge count drops sharply. */
  readonly parseRulesPath?: string;
  readonly outputTemplatesPath?: string;
  /**
   * The lane model's input window, in tokens.
   *
   * @remarks
   * Drives the calibration the chat host performs from the model's `maxInputTokens`.
   * A lane that does not know its window passes 0: the budget takes the named fallback window,
   * the chat host's behaviour for a model that reports none.
   */
  readonly contextWindow: number;
  /**
   * Injection-probe payloads: appended to the stored DDL of the named node after
   * {@link populateColumnStore} runs, so the hop loop's `store.getDdl` read (`src/ai/sm/smBase.ts`)
   * returns the tampered body — the same channel `<hop_context>` carries to the model, behind the
   * untrusted-content banner in `src/ai/agent/stagePrompts.ts`.
   */
  readonly ddlOverrides?: ReadonlyArray<{ readonly nodeId: string; readonly appendComment: string }>;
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
  const parseRulesPath = options.parseRulesPath ?? repoPath('assets', 'defaultParseRules.yaml');
  const dacpacPath = options.dacpacPath ?? repoPath('assets', 'demo.dacpac');
  const templatesPath = options.outputTemplatesPath ?? repoPath('assets', 'aiOutputTemplates.yaml');

  // Rules FIRST: `parseSqlBody` recovers far fewer dependencies without them, so a graph built
  // before this call is merely smaller rather than wrong — the hardest kind of defect to notice.
  loadRules(parseParseRulesYaml(await readFile(parseRulesPath, 'utf8')));
  const buffer = await readFile(dacpacPath);
  const model = await extractDacpac(buffer);

  const session = new AiSession();
  session.templateSet = resolveAiOutputTemplates(await readFile(templatesPath, 'utf8')).value;
  populateColumnStore(model, session.columnStore);
  for (const override of options.ddlOverrides ?? []) {
    const existing = session.columnStore.getDdl(override.nodeId)
      ?? model.nodes.find(n => n.id === override.nodeId)?.bodyScript;
    if (existing === undefined) {
      throw new Error(`ddlOverrides: unknown node id "${override.nodeId}"`);
    }
    session.columnStore.setDdl(override.nodeId, `${existing}\n${override.appendComment}\n`);
  }
  session.model = model;
  session.graph = buildBareGraph(model);
  const budget = shippedTurnBudget(options.contextWindow);
  return { session, budget };
}
