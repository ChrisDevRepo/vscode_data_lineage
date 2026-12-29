/**
 * The Copilot models Microsoft moves under Other Models although no newer version of their line
 * exists. VS Code reads the list from the same public file and does not pass it to extensions. As
 * VS Code does, the saved list serves at once and one download per window start renews it.
 */
import { z } from 'zod';
import type { KeyValueStore } from '../ports';
import type { Logger } from '../utils/log';
import { errorMessage } from '../utils/errorMessage';
import { modelFetch } from './modelFetch';

/** `chatParticipantRegistry` in VS Code's `product.json`. */
const CHAT_CONTROL_URL = 'https://main.vscode-cdn.net/extensions/chat.json';
const TIMEOUT_MS = 10_000;
const STORE_KEY = 'dataLineageViz.ai.movedDownModels';

const PlanSchema = z.record(z.string(), z.object({ demoted: z.boolean().optional() })).optional();
/** One list per Copilot plan. The plan is not on VS Code's API, so the lists count together. */
const ChatControlSchema = z.object({ models: z.object({ free: PlanSchema, paid: PlanSchema }) });
const SavedSchema = z.array(z.string()).catch([]);

async function download(): Promise<string[]> {
  const reply = await modelFetch(CHAT_CONTROL_URL, {
    signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
  });
  if (!reply.ok) {
    await reply.body?.cancel();
    throw new Error(`HTTP ${reply.status}`);
  }
  const { models: { free, paid } } = ChatControlSchema.parse(await reply.json());
  const listed = [free, paid].flatMap((plan) => Object.entries(plan ?? {}));
  return [...new Set(listed.flatMap(([id, { demoted }]) => (demoted ? [id] : [])))].sort();
}

export class MovedDownModels {
  private asked = false;

  constructor(private readonly store: KeyValueStore, private readonly logger: Pick<Logger, 'debug'>) {}

  /** The saved ids; empty before the first download. */
  ids(): ReadonlySet<string> {
    return new Set(SavedSchema.parse(this.store.get(STORE_KEY)));
  }

  /** Downloads and saves the list on the first call of the session; true when it changed. */
  async renew(): Promise<boolean> {
    if (this.asked) return false;
    this.asked = true;
    try {
      const ids = await download();
      const saved = this.ids();
      const changed = ids.length !== saved.size || ids.some((id) => !saved.has(id));
      if (changed) await this.store.update(STORE_KEY, ids);
      this.logger.debug(`Microsoft's model list read: ${ids.length} models under Other Models, ${changed ? 'changed' : 'unchanged'}`);
      return changed;
    } catch (error) {
      this.logger.debug(`Microsoft's model list not read, the saved one stays in use: ${errorMessage(error)}`);
      return false;
    }
  }
}
