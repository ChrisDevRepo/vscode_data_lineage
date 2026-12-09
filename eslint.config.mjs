import tsdoc from 'eslint-plugin-tsdoc';
import tseslint from 'typescript-eslint';

/** Host APIs core never imports, `import type` included. */
const HOST_API_PATHS = [{ name: 'vscode', message: 'Core takes plain values, callbacks or a port; only the host files import vscode.' }];
const HOST_API_PATTERNS = [{ group: ['@microsoft/vscode-azext-*', '**/host-vscode', '**/host-vscode/**'], message: 'Host specifics live in the host files behind a port.' }];
/** Forms `no-restricted-imports` cannot see: dynamic import, require, import-equals, inline type import. */
const HOST_API_SYNTAX = [
  'ImportExpression[source.value="vscode"]',
  'CallExpression[callee.name="require"][arguments.0.value="vscode"]',
  'TSExternalModuleReference[expression.value="vscode"]',
  'TSImportType[argument.literal.value="vscode"]',
].map((selector) => ({ selector, message: 'Core never loads vscode; only the host files do.' }));
/** Host files that may import host APIs until they move to `src/host-vscode/`. */
const HOST_FILES = [
  'src/{extension,extensionRuntime,panelProvider,sidebarProvider,commands}.ts',
  'src/{bridge,host}/**',
  'src/utils/{notifications,paths,migration,getUri}.ts',
  'src/ai/providers/vscodeLmTransport.ts',
];

// Gate-enforced: tsdoc findings are errors; the gate's `lint` and `knip` steps fail on any finding.
export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'out/**',
      'test-results/**',
      '.vscode-test/**',
      // Registry source kept as shipped (src/components/chat/vendor/SOURCE.md); its comments name rules this repo does not load.
      'src/components/chat/vendor/**/*.{ts,tsx}',
      // ...except the one file we own.
      '!src/components/chat/vendor/components/assistant-ui/elements/markdown-text.tsx',
    ],
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    // Loaded without rules so existing `eslint-disable @typescript-eslint/...` comments resolve.
    plugins: { tsdoc, '@typescript-eslint': tseslint.plugin },
    rules: {
      'tsdoc/syntax': 'error',
      // Deprecated; swap to @stylistic/max-len with ESLint 11. `code` is set high so only comments are judged.
      'max-len': [
        'error',
        {
          code: 100000,
          comments: 100,
          ignoreUrls: true,
          ignoreStrings: true,
          ignoreTemplateLiterals: true,
          ignoreRegExpLiterals: true,
        },
      ],
    },
  },
  // One block per zone: flat config replaces rule options between matching blocks, so a zone repeats every restriction it inherits.
  {
    // Core zone: every `src` file that is not a host file.
    files: ['src/**/*.{ts,tsx}'],
    ignores: HOST_FILES,
    rules: {
      'no-restricted-imports': ['error', { paths: HOST_API_PATHS, patterns: HOST_API_PATTERNS }],
      'no-restricted-syntax': ['error', ...HOST_API_SYNTAX],
    },
  },
  {
    // Engine zone: core, and independent of the webview layer.
    files: ['src/engine/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: HOST_API_PATHS,
          patterns: [...HOST_API_PATTERNS, { group: ['**/components', '**/components/**'], message: 'The engine stays independent of the webview layer; move the shared type or helper out of src/components.' }],
        },
      ],
      'no-restricted-syntax': ['error', ...HOST_API_SYNTAX],
    },
  },
);
