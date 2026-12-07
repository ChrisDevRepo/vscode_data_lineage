import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';
import pkg from './package.json';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    // Inject version at build time — single source of truth from package.json
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  root: 'src',
  base: './',
  build: {
    // The webview CSP permits fonts from its asset source, so fonts must remain files.
    assetsInlineLimit: (filePath) => /\.(?:woff2?|ttf|otf)$/i.test(filePath) ? false : undefined,
    // Webview only runs in VS Code's current-Electron Chromium; a modern target
    // keeps the bundler from down-leveling natively-supported syntax (e.g. destructuring).
    target: 'es2022',
    outDir: '../dist',
    emptyOutDir: true,
    rolldownOptions: {
      input: resolve(__dirname, 'src/index.html'),
      output: {
        entryFileNames: `assets/[name].js`,
        chunkFileNames: `assets/[name].js`,
        assetFileNames: `assets/[name].[ext]`,
        codeSplitting: {
          groups: [
            {
              name: 'flow-vendor',
              test: /node_modules[\\/]@xyflow[\\/]react[\\/]/,
            },
            {
              name: 'monaco-vendor',
              test: /node_modules[\\/]monaco-editor[\\/]/,
            },
          ],
        },
      },
    },
    chunkSizeWarningLimit: 3000,
  },
  resolve: {
    // Prefer TypeScript source when generated JavaScript artifacts are present locally.
    extensions: ['.ts', '.tsx', '.mjs', '.js', '.jsx', '.json'],
    // `@/` is the shadcn alias the vendored chat registry files use (`components.json`);
    // `tsconfig.json` `paths` maps it to the vendor directory only, so it cannot collide with
    // `src/components/ui`.
    tsconfigPaths: true,
  },
});
