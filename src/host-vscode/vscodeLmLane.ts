/**
 * The VS Code language-model lane: the models VS Code lists through `vscode.lm` (GitHub Copilot,
 * and other providers VS Code manages, such as bring-your-own-key), offered in place of the
 * `ai.models` entries while `dataLineageViz.ai.provider` is `vscode-lm`.
 */
import type { ModelLane } from '../ai/providers/modelLanes';
import { lmChatFor, vendorOfSelection, type LmModelInfo } from './vscodeLmTransport';

/** The `dataLineageViz.ai.provider` values; `vscode-lm` is the setting's default. */
export type AiProviderMode = 'vscode-lm' | 'api-key';

/** Reads a raw `dataLineageViz.ai.provider` value; `vscode-lm` when absent or unknown. */
export function parseAiProviderMode(raw: unknown): AiProviderMode {
  return raw === 'api-key' ? 'api-key' : 'vscode-lm';
}

/** The model command that opens VS Code's language models editor. */
export const MANAGE_VSCODE_COMMAND = 'manage-vscode';

const MANAGE = { command: MANAGE_VSCODE_COMMAND, label: 'Manage in VS Code' };

/** The lane over `catalog`, the models VS Code lists; `undefined` until the first load. */
export function vscodeLmLane(catalog: () => readonly LmModelInfo[] | undefined): ModelLane {
  return {
    id: 'vscode-lm',
    groups: [
      { id: 'copilot', heading: 'GitHub Copilot', order: 0, manage: MANAGE },
      { id: 'vscode-byok', heading: 'VS Code BYOK', order: 10, manage: MANAGE },
    ],
    live: {
      catalog,
      group: (model) => (model.vendor === 'copilot' ? 'copilot' : 'vscode-byok'),
      vendorOf: vendorOfSelection,
      chat: (id) => lmChatFor(catalog())(id),
      label: 'VS Code LM',
      emptyNotice: 'No VS Code language model is available. Sign in to a provider in VS Code, or switch dataLineageViz.ai.provider to "api-key".',
    },
  };
}
