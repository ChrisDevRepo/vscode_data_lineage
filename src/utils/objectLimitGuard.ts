import type { HostTransport } from '../ports';
import type { DatabaseModel } from '../engine/types';
import { checkObjectLimit, formatObjectLimitMessage } from '../engine/modelFilters';
import { notifyUser } from './notify';
import type { LogCategory } from '../engine/shared/bridgeContract';
import { webLog } from './webLog';

/**
 * Refuses a model that exceeds `dataLineageViz.maxNodes` on the webview side: posts the shared
 * limit warning to the host and logs the refusal under `category`. The one place
 * the webview wires {@link checkObjectLimit} to the host channels, so every surface refuses alike.
 *
 * @param model - Candidate model, already filtered to the selection under evaluation.
 * @param settingName - The host's name for a setting key in the refusal text; absent: the bare key.
 * @returns The refusal message, or `null` when within the limit.
 */
export function refuseOverObjectLimit(host: HostTransport, model: DatabaseModel, maxNodes: number, category: LogCategory, settingName?: (key: string) => string): string | null {
  const check = checkObjectLimit(model, maxNodes);
  if (check.ok) return null;
  const text = formatObjectLimitMessage(check.count, check.limit, settingName);
  notifyUser(text, host);
  webLog(category, 'info', `Refused — ${text}`, host);
  return text;
}
