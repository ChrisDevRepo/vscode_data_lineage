import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// `vscode` only exists in the extension host; alias it to a stub so source files
// that import it resolve under unit tests.
const vscodeStub = fileURLToPath(new URL('./tests/stubs/vscode.ts', import.meta.url));
// Its CommonJS build requires `vscode` directly, past the alias above.
const vscodeAzureAuthStub = fileURLToPath(new URL('./tests/stubs/vscodeAzureAuth.ts', import.meta.url));

export default defineConfig({
  plugins: [react()],
  // `tsconfigPaths` resolves the vendored chat sources' `@ln-chat-vendor/` imports as the Vite
  // build does.
  resolve: { alias: { vscode: vscodeStub, '@microsoft/vscode-azext-azureauth': vscodeAzureAuthStub }, tsconfigPaths: true },
  define: {
    __APP_VERSION__: JSON.stringify('test'),
  },
  test: {
    globals: true,
    setupFiles: [fileURLToPath(new URL('./tests/stubs/regexWorker.ts', import.meta.url))],
    environment: 'node',
    // A missing stored file fails like a different one, also outside CI; `-u` writes it.
    update: 'none',
    testTimeout: 10_000,
    // The default is availableParallelism - 1 (17 workers on the development host). Parallel
    // jsdom/React imports at that width starve their own fake-timer `act` transactions when a local
    // model uses the same machine. Four workers keep the deterministic gate bounded under that
    // supported concurrent workload without weakening assertions or extending timeouts.
    maxWorkers: 4,
    // `.tsx` alongside `.ts` for the component tests that mount a webview leaf; the unit tsconfig
    // already includes `**/*.tsx` and inherits `jsx: react-jsx`. Same lane, not a new one.
    include: ['tests/unit/**/*.test.ts', 'tests/unit/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      // Scoped to the deterministic core — SQL parsing and graph/BFS. A repo-wide number
      // would let well-covered surfaces mask a gap here, and would make the threshold move
      // for reasons unrelated to the code it is meant to protect.
      include: [
        'src/engine/sqlBodyParser.ts',
        'src/engine/graphAnalysis.ts',
        'src/engine/graphBuilder.ts',
        'src/engine/graphGuards.ts',
        'src/engine/modelBuilder.ts',
        'src/engine/shared/lineageTrace.ts',
        'src/engine/shared/sqlIdentifier.ts',
        'src/engine/shared/sqlMetadata.ts',
        'src/engine/shared/sqlReader.ts',
        'src/engine/shared/sqlSpans.ts',
        'src/engine/shared/sqlStatements.ts',
        'src/engine/shared/sqlTokens.ts',
        'src/engine/traceScope.ts',
        'src/engine/shared/sqlRegex.ts',
        'src/engine/shared/nodeIdResolution.ts',
      ],
      reporter: ['text', 'json-summary'],
      reportsDirectory: 'test-results/coverage-core',
      // Per-file floors, measured from an observed run and raised only when a later run
      // clears the higher number. Deliberately not a single repo-wide number: one aggregate
      // lets a well-covered module offset a bare one, which is the failure this is meant to
      // catch. `graphBuilder.ts` sits far below its siblings — that floor records the gap
      // rather than excusing it, and exists to stop it widening.
      thresholds: {
        '**/src/engine/graphAnalysis.ts': { statements: 98, branches: 88, functions: 100, lines: 100 },
        '**/src/engine/sqlBodyParser.ts': { statements: 88, branches: 81, functions: 100, lines: 94 },
        '**/src/engine/graphBuilder.ts': { statements: 84, branches: 70, functions: 85, lines: 87 },
        '**/src/engine/graphGuards.ts': { statements: 54, branches: 52, functions: 69, lines: 56 },
        '**/src/engine/modelBuilder.ts': { statements: 93, branches: 89, functions: 97, lines: 92 },
        '**/src/engine/traceScope.ts': { statements: 78, branches: 77, functions: 84, lines: 78 },
        '**/src/engine/shared/lineageTrace.ts': { statements: 62, branches: 58, functions: 77, lines: 65 },
        '**/src/engine/shared/sqlIdentifier.ts': { statements: 81, branches: 60, functions: 100, lines: 100 },
        '**/src/engine/shared/sqlMetadata.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        '**/src/engine/shared/sqlReader.ts': { statements: 99, branches: 97, functions: 100, lines: 100 },
        '**/src/engine/shared/sqlSpans.ts': { statements: 94, branches: 82, functions: 50, lines: 94 },
        '**/src/engine/shared/sqlStatements.ts': { statements: 98, branches: 98, functions: 100, lines: 100 },
        '**/src/engine/shared/sqlTokens.ts': { statements: 100, branches: 96, functions: 100, lines: 100 },
        '**/src/engine/shared/sqlRegex.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
        '**/src/engine/shared/nodeIdResolution.ts': { statements: 92, branches: 75, functions: 100, lines: 100 },
      },
    },
  },
});
