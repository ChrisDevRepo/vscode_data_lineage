/**
 * A browser host that registers only the base API-key lanes ships no ChatGPT, Copilot or VS Code
 * language-model code, heading or picker group: the core chat entry imports no lane, so a browser
 * bundle of it holds none of their strings.
 */
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const LANE_STRINGS = ['chatgpt', 'copilot', 'vscode-lm'];

/**
 * The repository's own code, bundled for a browser from the core chat entry: the host controller,
 * the port factory, the runtime and the chat pane. Packages stay external: a third-party word is
 * not the core's. The extension manifest `configCore.ts` reads is stubbed: its settings text names
 * the VS Code lanes and belongs to the settings, not to the chat entry.
 */
async function bundle(entry: string): Promise<string> {
  const result = await build({
    stdin: { contents: entry, resolveDir: ROOT, loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm', packages: 'external', logLevel: 'silent',
    loader: { '.css': 'empty', '.yaml': 'text' },
    plugins: [{
      name: 'manifest-stub',
      setup: (b) => b.onLoad({ filter: /[\\/]package\.json$/ }, () => ({ contents: 'export const contributes = { configuration: { properties: {} } };', loader: 'js' })),
    }],
  });
  return result.outputFiles[0]!.text.toLowerCase();
}

const CORE_CHAT = `
  export { ChatController } from './src/bridge/chatHandlers';
  export { createConfiguredModelPort } from './src/ai/providers/modelPortFactory';
  export { LineageRuntime } from './src/ai/runtime/lineageRuntime';
  export { default as ChatPane } from './src/components/chat/ChatPane';
`;

describe('core chat entry, browser bundle', () => {
  it('holds no lane string with base lanes only', async () => {
    const code = await bundle(CORE_CHAT);
    expect(code).toContain('createconfiguredmodelport');
    for (const word of LANE_STRINGS) expect(code, word).not.toContain(word);
  });

  it('holds them once the host imports its lanes, so the check can fail', async () => {
    const code = await bundle(`${CORE_CHAT}
      export { chatgptLane } from './src/ai/providers/chatgptLane';
      export { vscodeLmLane } from './src/host-vscode/vscodeLmLane';`);
    for (const word of ['chatgpt', 'copilot', 'vscode-lm']) expect(code, word).toContain(word);
  });
});
