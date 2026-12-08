import tsdoc from 'eslint-plugin-tsdoc';
import tseslint from 'typescript-eslint';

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
);
