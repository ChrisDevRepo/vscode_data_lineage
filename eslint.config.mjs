import { readFileSync } from 'node:fs';
import sonarjs from 'eslint-plugin-sonarjs';
import tsdoc from 'eslint-plugin-tsdoc';
import tseslint from 'typescript-eslint';

// The same patterns serve no-restricted-imports and ESLint's regex attribute selectors.
const HOST_APIS = [
  { regex: '^vscode$', message: 'Core takes plain values, callbacks or a port; only host files import vscode.' },
  { regex: String.raw`^@microsoft\u002Fvscode-azext-`, message: 'Host specifics live in the host files behind a port.' },
];
const HOST_ADAPTER = {
  regex: String.raw`(?:^|\u002F)host-vscode(?:\u002F|$)`,
  message: 'Only the webview bootstrap picks the host adapter; core reaches it through a port.',
};
const WEBVIEW_COMPONENTS = {
  regex: String.raw`(?:^|\u002F)(?:components|hooks|webview|detail|ui|contexts)(?:\u002F|$)`,
  message: 'The engine stays independent of the UI layer; move the shared type or helper out of UI folders.',
};
const REACT_PACKAGES = {
  regex: String.raw`^react(?:-dom)?(?:\u002F|$)`,
  message: 'The engine stays independent of React.',
};
const NODE_BUILTINS = {
  regex: String.raw`^(?:node:|(?:fs|path|os|crypto|worker_threads|child_process|net|tls|util|stream|http|https|buffer|tedious)(?:\u002F|$))`,
  message: 'Browser-safe core modules must not import Node built-ins or Node-only database drivers.',
};

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, (char) => (char === '/' ? String.raw`\u002F` : `\\${char}`));

/** Every command title the extension contributes, as VS Code shows it (category prefix included). */
const COMMAND_TITLES = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'))
  .contributes.commands.map(({ category, title }) => (category ? `${escapeRegex(category)}: ` : '') + escapeRegex(title));

/** Host wording that shared text must not carry: the adapter supplies host names through a port. */
const HOST_TEXT = [
  String.raw`VS\s+Code\b`, String.raw`[Cc]ommand\s+[Pp]alette`, String.raw`[Oo]utput\s+(?:[Cc]hannel|[Pp]anel)`,
  String.raw`[Rr]eload\s+(?:the\s+)?[Ww]indow\b`, String.raw`\bsettings\.json\b`,
  String.raw`--vscode-`, String.raw`workbench\.action\.`, String.raw`GitHub\s+Copilot`,
  String.raw`extension-host`, String.raw`[Oo]pen\s+in\s+[Ee]ditor\b`,
  ...COMMAND_TITLES,
].join('|');

const NODE_GLOBALS = ['process', 'Buffer', '__dirname'].map((name) => ({ name, message: 'Browser-safe core modules must not read Node globals.' }));

function restrictImports(patterns, extraGlobals = [], hostText = true) {
  return {
    'no-restricted-globals': ['error', { name: 'acquireVsCodeApi', message: HOST_ADAPTER.message }, ...extraGlobals],
    'no-restricted-imports': ['error', { patterns }],
    'no-restricted-syntax': ['error', ...patterns.map(({ regex, message }) => {
      const match = `/${regex}/i`;
      const selector = [
        `ImportExpression[source.value=${match}]`,
        `CallExpression[callee.name="require"][arguments.0.value=${match}]`,
        `TSImportType[source.value=${match}]`,
        `ImportExpression[source.expressions.length=0][source.quasis.0.value.cooked=${match}]`,
        `CallExpression[callee.name="require"][arguments.0.expressions.length=0][arguments.0.quasis.0.value.cooked=${match}]`,
      ].join(', ');
      return { selector, message };
    }), ...(hostText ? [{
      selector: [
        `Literal[value=/${HOST_TEXT}/]`,
        `TemplateElement[value.cooked=/${HOST_TEXT}/]`,
        `JSXText[value=/${HOST_TEXT}/]`,
      ].join(', '),
      message: 'Core text stays host-neutral; the adapter supplies host names through a port (for example `settingsName` in the bootstrap).',
    }] : [])],
  };
}

/** The host adapter folder: the one place that may import host APIs. */
const HOST_FILES = ['src/host-vscode/**'];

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
      // Registry source kept as shipped. See src/components/chat/vendor/SOURCE.md.
      'src/components/chat/vendor/**/*.{ts,tsx}',
    ],
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    // Loaded without rules so existing `eslint-disable @typescript-eslint/...` comments resolve.
    plugins: { tsdoc, sonarjs, '@typescript-eslint': tseslint.plugin },
    rules: {
      'tsdoc/syntax': 'error',
      // Dead stores, unused collections and empty catches are errors.
      'no-empty': ['error', { allowEmptyCatch: false }],
      'sonarjs/no-dead-store': 'error',
      'sonarjs/no-unused-collection': 'error',
      'sonarjs/no-redundant-jump': 'error',
      'sonarjs/no-identical-conditions': 'error',
      'sonarjs/no-all-duplicated-branches': 'error',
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
    rules: restrictImports([...HOST_APIS, HOST_ADAPTER]),
  },
  {
    // Bootstrap: core except that it may import the host adapter folder.
    files: [BOOTSTRAP_FILE],
    rules: restrictImports(HOST_APIS, [], false),
  },
  {
    // Browser-safe core zone: no host APIs, host adapter or Node built-ins.
    files: [
      'src/{bridge,components,hooks,contexts,detail,ui,webview,export,types,utils}/**/*.{ts,tsx}',
      'src/{ports,configCore,configLoader,settingsCatalog}.ts',
    ],
    rules: restrictImports([...HOST_APIS, HOST_ADAPTER, NODE_BUILTINS], NODE_GLOBALS),
  },
  {
    // Engine zone: core, and independent of the UI layer and DOM globals.
    files: ['src/engine/**/*.{ts,tsx}'],
    rules: restrictImports(
      [...HOST_APIS, HOST_ADAPTER, WEBVIEW_COMPONENTS, REACT_PACKAGES],
      [
        { name: 'window', message: 'The engine stays independent of DOM globals.' },
        { name: 'document', message: 'The engine stays independent of DOM globals.' },
      ],
    ),
  },
);
