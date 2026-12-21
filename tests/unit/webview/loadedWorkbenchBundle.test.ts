import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';

const extensionRoot = fileURLToPath(new URL('../../..', import.meta.url));

/** Stubs Vite `?worker&inline` imports so esbuild can trace the browser module graph. */
const viteWorkerStubPlugin: esbuild.Plugin = {
  name: 'vite-worker-stub',
  setup(build) {
    build.onResolve({ filter: /\?worker&inline$/ }, args => ({
      path: args.path,
      namespace: 'vite-worker-stub',
    }));
    build.onLoad({ filter: /.*/, namespace: 'vite-worker-stub' }, () => ({
      contents: 'export default class WorkerStub {}',
      loader: 'js',
    }));
  },
};

describe('LoadedWorkbench bundle isolation', () => {
  it('excludes desktop project-shell modules from the browser entry graph', async () => {
    const result = await esbuild.build({
      stdin: {
        contents: "export { LoadedWorkbench } from './src/components/LoadedWorkbench';",
        resolveDir: extensionRoot,
        loader: 'ts',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      packages: 'external',
      metafile: true,
      write: false,
      loader: {
        '.css': 'empty',
        '.yaml': 'text',
      },
      plugins: [viteWorkerStubPlugin],
    });

    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some(file => file.endsWith('src/components/LoadedWorkbench.tsx'))).toBe(true);
    for (const forbidden of [
      'StartScreen.tsx',
      'CreateFlow.tsx',
      'VisualizingScreen.tsx',
      'useDacpacLoader.ts',
    ]) {
      expect(inputs.filter(file => file.endsWith(`/${forbidden}`)), forbidden).toEqual([]);
    }
  });
});
