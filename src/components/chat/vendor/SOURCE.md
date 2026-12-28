# Vendored assistant-ui registry source

This directory contains assistant-ui registry items and shadcn/ui components exactly as the CLI
writes them. The `@ln-chat-vendor/` import prefix comes from the `components.json` aliases.
[Third-party notices](../../../../THIRD_PARTY_NOTICES.md) include their MIT licenses.
The [chat thread](../ChatThread.tsx) uses public `@assistant-ui/react` primitives.
Its layout and [follow-up row](../ChatFollowups.tsx) draw on the registry's `thread` and
`follow-up-suggestions` items. Message text and errors use the app's shared
[`ChatMarkdown`](../../markdown/ChatMarkdown.tsx) renderer. The theme lives in `src/index.css`.

| | |
|---|---|
| Registry | `https://r.assistant-ui.com/<item>.json` |
| Retained items | `model-selector`, `tooltip-icon-button`, `utils` and the shadcn `button`, `command`, `dialog`, `popover`, `textarea` and `tooltip` components |
| Fetched | 2026-11-24 |
| CLI | `shadcn@4.23.0` |
| Runtime | `@assistant-ui/react` 0.15.38 |
| Config | `components.json` aliases and the `@ln-chat-vendor/*` path in `tsconfig.json` |

## Re-pull

1. In a scratch directory, create a `package.json` with `react` and `tailwindcss`, copy
   `components.json` and the `@ln-chat-vendor/*` path from `tsconfig.json` (mapped to `./src/*`),
   and create `src/index.css` with `@import "tailwindcss";`.
2. Run `npm_config_ignore_scripts=true npx --yes shadcn@4.23.0 add -y https://r.assistant-ui.com/{model-selector,tooltip-icon-button,utils}.json textarea`.
3. Copy the generated registry files into this directory. The CLI writes the `utils` item to
   `src/lib/utils.ts`. Copy it to `vendor/lib/utils.ts` so it resolves through the alias.
4. Review the diff, update this provenance table and the pinned dependency versions as needed,
   then run `npm run build`, `npm run typecheck`, `npm run lint`, `npm run knip` and
   `node scripts/generate-third-party-notices.mjs`.
