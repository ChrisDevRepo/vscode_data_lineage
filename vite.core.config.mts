import { defineConfig, esmExternalRequirePlugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { coreChatBuild } from './scripts/core-chat-build.mjs';
import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';

const external = [/^react(?:-dom)?(?:\/|$)/, /^@xyflow\/react(?:\/|$)/, 'graphology', 'zod'];

export default defineConfig({
  plugins: [
    react(), tailwindcss(), coreChatBuild(),
    esmExternalRequirePlugin({ external }),
    {
      name: 'browser-model-file-ids',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source === 'node:crypto' && importer === resolve('src/engine/modelBuilder.ts')) {
          return resolve('src/core/externalFileHash.browser.ts');
        }
        if (isBuiltin(source)) this.error(`The browser package cannot use ${source}, imported by ${importer}.`);
      },
    },
  ],
  publicDir: false,
  base: "./",
  resolve: { tsconfigPaths: true },
  build: {
    target: 'es2022',
    license: { fileName: 'BUNDLED_LICENSES.md' },
    outDir: 'out/core-package',
    lib: {
      entry: {
        workbench: 'src/core/workbench.ts',
        settings: 'src/core/settings.ts',
        analysis: 'src/core/analysis.ts',
        database: 'src/core/database.ts',
        chat: 'src/core/chat.ts',
        dacpac: 'src/core/dacpac.ts',
        style: 'src/core/styles.ts',
      },
      formats: ['es'],
      fileName: (_format, name) => name + '.js',
      cssFileName: 'style',
    },
  },
});
