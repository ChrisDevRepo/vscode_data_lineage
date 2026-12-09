import tsdoc from 'eslint-plugin-tsdoc';
import tseslint from 'typescript-eslint';

/** Host APIs core never imports, `import type` included. */
const HOST_API_PATHS = [{ name: 'vscode', message: 'Core takes plain values, callbacks or a port; only the host files import vscode.' }];
const HOST_SDK_PATTERNS = [{ group: ['@microsoft/vscode-azext-*'], message: 'Host specifics live in the host files behind a port.' }];
/** The host adapter folder: only the bootstrap picks it. */
const HOST_DIR_PATTERNS = [{ group: ['**/host-vscode', '**/host-vscode/**'], message: 'Only the bootstrap (src/index.tsx) picks the host adapter; core reaches it through a port.' }];
const HOST_API_PATTERNS = [...HOST_SDK_PATTERNS, ...HOST_DIR_PATTERNS];
/** Forms `no-restricted-imports` cannot see: dynamic import, require, import-equals, inline type import. */
const HOST_API_SYNTAX = [
  'ImportExpression[source.value="vscode"]',
  'CallExpression[callee.name="require"][arguments.0.value="vscode"]',
  'TSExternalModuleReference[expression.value="vscode"]',
  'TSImportType[argument.literal.value="vscode"]',
].map((selector) => ({ selector, message: 'Core never loads vscode; only the host files do.' }));
/** Host files that may import host APIs; the `src/{bridge,host}` and loose `src` entries move into `src/host-vscode/` later. */
const HOST_FILES = [
  'src/host-vscode/**',
  'src/{extension,extensionRuntime,panelProvider,sidebarProvider,commands}.ts',
  'src/{bridge,host}/**',
  'src/utils/{paths,migration,getUri}.ts',
  'src/ai/providers/vscodeLmTransport.ts',
];

/** The webview bootstrap: the one core file that picks the host adapter, so it alone may import `host-vscode`. */
const BOOTSTRAP_FILE = 'src/index.tsx';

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
    ignores: [...HOST_FILES, BOOTSTRAP_FILE],
    rules: {
      'no-restricted-imports': ['error', { paths: HOST_API_PATHS, patterns: HOST_API_PATTERNS }],
      'no-restricted-syntax': ['error', ...HOST_API_SYNTAX],
    },
  },
  {
    // Bootstrap: core except that it may import the host adapter folder.
    files: [BOOTSTRAP_FILE],
    rules: {
      'no-restricted-imports': ['error', { paths: HOST_API_PATHS, patterns: HOST_SDK_PATTERNS }],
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
