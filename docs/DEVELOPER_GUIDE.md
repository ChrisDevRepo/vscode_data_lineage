# Developer Guide

This guide takes you from a fresh clone to a running extension, a green test
run and a first change. Concepts are in [`ARCHITECTURE.md`](ARCHITECTURE.md).
Files you can edit without touching TypeScript:
[`PARSE_RULES.md`](PARSE_RULES.md), [`DMV_QUERIES.md`](DMV_QUERIES.md) and
[`AI_PROMPTS.md`](AI_PROMPTS.md). Forking:
[`../CONTRIBUTING.md`](../CONTRIBUTING.md).

## Prerequisites

| Tool | Requirement | Declared in |
|------|-------------|-------------|
| [Git](https://git-scm.com/) | any recent version | |
| [Node.js](https://nodejs.org/) | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0` | `engines.node` in [`package.json`](../package.json) |
| npm | `>=10` | `engines.npm` in [`package.json`](../package.json) |
| [VS Code](https://code.visualstudio.com/) | `^1.101.0` | `engines.vscode` in [`package.json`](../package.json) |

The CI workflow runs on Node 22. No database, model provider or credentials
are needed to build, run or test. A model (one VS Code provides, or your own
endpoint) is only needed to try the AI.

## Clone and install

```bash
git clone https://github.com/ChrisDevRepo/vscode_data_lineage.git
cd vscode_data_lineage
npm ci
```

Use `npm ci`, not `npm install`: it installs exactly what `package-lock.json`
says. Run it again after any pull that changes `package.json` or
`package-lock.json`, and to replace a stale or copied `node_modules` folder.

LangChain's transitive `langsmith` dependency is replaced by an inert local
stub (`stubs/langsmith/`): `package.json` lists it as `file:./stubs/langsmith`
and `overrides.langsmith` is `$langsmith`, so a plain `npm ci` links the stub.

`postinstall` runs `patch-package` for the two patches in `patches/`. Remove `@langchain+openai+1.8.6.patch` once a stable `@langchain/openai` release carries langchainjs PR #12403; the `graphology-components` patch still needs `patch-package`.

## Build

| Command | What it does |
|---------|--------------|
| `npm run build` | Builds the extension and the webview. |
| `npm run build:ext` | esbuild bundles the extension host into `out/`. |
| `npm run build:webview` | Vite builds the React webview into `dist/`. |
| `npm run watch` | Rebuilds the extension bundle on every save. It does not rebuild the webview. |
| `npm run typecheck` | `tsc --noEmit` for `src/`, then for the core alone (`tsconfig.core.json`). |

Run `npm run build:webview` after any React or CSS change.

## Run and debug the extension

1. Open the cloned folder in VS Code.
2. Press <kbd>F5</kbd> and pick a configuration from
   [`.vscode/launch.json`](../.vscode/launch.json).
   - **Run Extension** builds everything, then opens the Extension Development
     Host.
   - **Run Extension (Watch)** builds the webview once, then watches the
     extension bundle.
3. In the new window, run **Data Lineage: Open Demo**, or open a folder that
   contains a `.dacpac` and run **Data Lineage: Open Wizard**.

Set breakpoints in `src/` files; the build writes source maps next to the
bundles in `out/`. After a change to host code, restart the host
(<kbd>Ctrl+Shift+F5</kbd>, <kbd>Cmd+Shift+F5</kbd> on macOS). After a webview change, rebuild it and reload the
Extension Development Host window.

To debug the webview, run **Developer: Toggle Developer Tools** in the
Extension Development Host.

## Project layout

| Path | Owns |
|------|------|
| [`src/host-vscode/`](../src/host-vscode/) | The VS Code host adapter is the only code that imports `vscode`. It owns activation (`extension.ts` loads the runtime bundle and `extensionRuntime.ts` sets up providers and commands), the Quick Actions sidebar, the webview panel and its theme mapping, the VS Code language-model lane, database sign-in, connection wizards and the connection store. |
| [`src/bridge/`](../src/bridge/) | Host-free message handling for the webview and detail panel: handlers by feature in `handlers/`, one connector per metadata source in `connectors/` (DACPAC, live database), one dispatcher (`dispatch.ts`), and the ports the host implements (`host.ts`). |
| [`src/engine/`](../src/engine/) | DACPAC and live-database ingestion, SQL parser, graph builder, graph analysis, table statistics, connection manager, project store. |
| [`src/engine/graphBuilder.ts`](../src/engine/graphBuilder.ts) | Turns the database model into the directed graph the webview draws and analyses. |
| [`src/engine/shared/`](../src/engine/shared/) | Code shared by the host, the webview and `src/ai/`: the Zod message contract (`bridgeContract.ts`), model schemas, SQL helpers. |
| [`src/engine/db/`](../src/engine/db/) | Database sessions on the built-in `tedious` driver, connection settings and connection error classification. |
| [`src/components/`](../src/components/), [`src/hooks/`](../src/hooks/), [`src/contexts/`](../src/contexts/) | The React webview: graph canvas (React Flow), toolbar, filters, side panels. |
| [`src/detail/`](../src/detail/) | The detail panel with the Monaco SQL viewer. |
| [`src/ai/`](../src/ai/) | The AI agent graph, exploration state machine, tools, prompts and session memory. |
| [`src/export/`](../src/export/) | draw.io export. |
| [`src/utils/`](../src/utils/) | Logging, notifications, redaction, layout worker, helpers. |
| [`src/host-vscode/webview/index.tsx`](../src/host-vscode/webview/index.tsx), [`src/webview/`](../src/webview/) | Webview entry points: `index.tsx` picks the VS Code adapter and calls the shared bootstrap `mountWebview`. |
| [`assets/`](../assets/) | `defaultParseRules.yaml`, `dmvQueries.yaml`, `aiOutputTemplates.yaml` and the demo `.dacpac`. |
| [`tests/`](../tests/) | `unit/`, `integration/`, `scale/`, plus `fixtures/`, `harness/`, `stubs/` and `tools/`. |
| [`scripts/`](../scripts/) | Third-party notices, the isolated search worker build for single-file Node bundles, and the core package build (`core-chat-build.mjs`, `prepare-core-package.mjs`). |

## How the parts fit together

The overview diagram and the role of each part are in
[`ARCHITECTURE.md`](ARCHITECTURE.md#overview).

## Two ingestion paths, one model

```mermaid
flowchart LR
    subgraph DACPAC[DACPAC: file]
        DP[.dacpac file] -->|unzip| MX[model.xml]
        MX --> DX[Objects, dependencies,<br/>full object catalog]
    end
    subgraph LIVE[Live database: catalog queries]
        SRV[(Database*)] -->|Phase 1| CAT[Schema preview,<br/>platform-info]
        CAT --> SEL[Schema selection]
        SEL --> DDL[Phase 2: platform-info, object catalog, data sources,<br/>nodes, columns, constraints, dependencies, unique indexes]
    end
    DX --> PARSE[[SQL parser]]
    DDL --> PARSE
    PARSE --> DM[Database model<br/>shared schema]
    DM --> GB[Graph builder] --> G[Directed object graph]

    style DACPAC stroke:#0288d1,stroke-width:2px
    style LIVE stroke:#ef6c00,stroke-width:2px
```

*The live lane supports SQL Server, Azure SQL, Fabric Data Warehouse, and
Synapse Dedicated SQL Pool. Query availability per platform:
[`DMV_QUERIES.md`](DMV_QUERIES.md).

Both paths produce the same database model. The parser does not know the
source: both use the same statement reader, custom parse rules, normalization
and edge-direction logic. The model records its source (`dacpac` or
`database`). Read that field instead of guessing the source from the platform
label.

Each path has its own connector in
[`src/bridge/connectors/`](../src/bridge/connectors/). A connector only reads its
source; cancelling, the object limit and installing the model are shared
(`lifecycle.ts`). Neither connector imports the other.

- **DACPAC:** [`src/engine/dacpacExtractor.ts`](../src/engine/dacpacExtractor.ts)
  reads `model.xml` from the ZIP archive, derives the platform label from its
  DSP, and keeps the lightweight catalog of all objects. The
  [database name](PARSE_RULES.md#database-name-of-a-dacpac) comes from
  `DacMetadata.xml`.
- **Live database:** [`src/engine/databaseImport.ts`](../src/engine/databaseImport.ts)
  runs the queries in [`assets/dmvQueries.yaml`](../assets/dmvQueries.yaml)
  through [`src/engine/connectionManager.ts`](../src/engine/connectionManager.ts)
  and passes the results to [`src/engine/dmvExtractor.ts`](../src/engine/dmvExtractor.ts).
  Platform detection finishes before the model for the selected schemas is
  built.
- **Connections:** [`src/engine/db/`](../src/engine/db/) and the VS Code side in
  [`src/host-vscode/`](../src/host-vscode/). The built-in `tedious` driver opens the connection. Saved connections live in the
  `dataLineageViz.database.connections` setting; passwords go to VS Code
  `SecretStorage`. See [`../SECURITY.md`](../SECURITY.md#connections).
- **Saved projects:** [`src/engine/projectStore.ts`](../src/engine/projectStore.ts).
  A change to the stored `Project` or `FilterProfile` shape must stay readable
  by `ProjectReadSchema` in `migrateProjectStore()`; records it cannot read are
  discarded with a warning.

## SQL parsing pipeline

```mermaid
flowchart LR
    IN[Raw SQL body] --> C1[Blank comments]
    C1 --> C2[Tokens]
    C2 --> ST[Statements]
    ST --> RD[Names per statement<br/>and parenthesis]
    RD --> RE[Custom parse rules on the raw SQL<br/>add or replace names]
    RE --> CAP[Object refs + edge direction]
    CAP --> SUP[Metadata suppression<br/>system schemas, XML and CLR methods]
```

The reading is in [`src/engine/shared/`](../src/engine/shared/):
`sqlTokens.ts` (tokens), `sqlStatements.ts` (where a statement starts and ends),
`sqlReader.ts` (what each statement reads, writes and calls) and `sqlResolver.ts` (the table behind an
alias, a query or a column).
[`src/engine/sqlBodyParser.ts`](../src/engine/sqlBodyParser.ts) applies the
[custom parse rules](PARSE_RULES.md);
[`src/engine/modelBuilder.ts`](../src/engine/modelBuilder.ts) looks each name up
in the catalog. The lists for metadata suppression are
in [`src/engine/shared/sqlMetadata.ts`](../src/engine/shared/sqlMetadata.ts).

## Host and webview boundary

```mermaid
flowchart LR
    WV[Webview React app] <-->|postMessage<br/>Zod-validated| BC[Message contract<br/>schemas]
    BC <--> EXT[Extension host<br/>panel provider]
```

Messages in both directions are parsed with the Zod schemas in
[`src/engine/shared/bridgeContract.ts`](../src/engine/shared/bridgeContract.ts)
before a handler uses them. To add a message, add its schema there, then a
handler in [`src/bridge/`](../src/bridge/) (host side) or in the webview, and a
test. Webview errors are sent to the host as an `error` message and logged
there.

`src/engine/` must not import from `src/components/`; `npm run gate` checks
this. Engine code reports diagnostics through the `GraphDiagnostics` parameter
passed to each graph build (from `useHostDiagnostics` in the webview), not
through `window`.

## The AI

What the AI may and may not do:
[`ARCHITECTURE.md`](ARCHITECTURE.md#architectural-boundaries). Entry points:

| File or folder | Role |
|----------------|------|
| [`src/ai/model/providerModelPort.ts`](../src/ai/model/providerModelPort.ts) | The model port over the LangChain chat models in `src/ai/providers/` (`ChatOpenAI` for Azure AI Foundry, OpenAI and other OpenAI-compatible endpoints; `ChatAnthropic` for Anthropic) and `VscodeLmChatModel` in `src/host-vscode/vscodeLmTransport.ts`. |
| [`src/ai/agent/graph.ts`](../src/ai/agent/graph.ts) | Phases, retries and the final answer. |
| [`src/ai/sm/smBase.ts`](../src/ai/sm/smBase.ts) | Hop-by-hop exploration: which object is read next, validation, stop conditions. |
| [`src/ai/tools/`](../src/ai/tools/) | The tool registry and handlers. |
| [`src/ai/prompting/`](../src/ai/prompting/) | Prompt builders. Output templates are in `assets/aiOutputTemplates.yaml`. |
| [`src/ai/session/`](../src/ai/session/) | Per-chat memory and saved AI runs. |
| [`src/bridge/chatHandlers.ts`](../src/bridge/chatHandlers.ts), [`src/engine/shared/chatContract.ts`](../src/engine/shared/chatContract.ts) | Chat panel host (model selection, turns, approval, follow-ups) and its Zod message contract. |
| [`src/components/chat/`](../src/components/chat/) | Chat panel webview (assistant-ui), docked by `src/components/ChatDock.tsx`. |
| [`src/ai/runtime/lineageRuntime.ts`](../src/ai/runtime/lineageRuntime.ts) | Runs one chat turn on the agent graph and emits its events. |
| [`src/ai/runtime/turnCheckpoint.ts`](../src/ai/runtime/turnCheckpoint.ts) | Optional transfer of a paused turn between workers using LangGraph’s default `MemorySaver`. |

Prompts and templates: [`AI_PROMPTS.md`](AI_PROMPTS.md).

The AI tools' names, descriptions, Zod input schemas and wiring are defined once in `toolDefs.ts`, `toolSchemas.ts` and `toolProvider.ts` (read-tool logic in `tools.ts`); the registry is `src/ai/tools/registry.ts` and the rejection text `src/ai/support/toolErrorEnvelope.ts`. The chat's stage policy (`toolPolicy.ts`) serves trace and path in discover and completed, and the graph preview in discover when a visual render is requested. The graph preview takes the `present_result` view fields (highlight groups, sections, notes, layout) from the same schemas and builds the view with the same renderer (`orderAndAssemble`, `buildPreviewMetadata`).

### Forwarding workbench state to browser chat

Import `ChatInputSchema` and `createChat` from `data-lineage-viz-core/chat`. Route each
workbench event to the chat handle for the same model and session, even before the
chat view opens.

```ts
const input = ChatInputSchema.safeParse(message);
if (input.success) return chat.receive(input.data);
```

The schema accepts chat actions, `filter-changed` and `render-state`. The handle
updates the filter, graph mode, render limit and rendered snapshot. Keep other
events, including `view-render-result` preview acknowledgements, on their existing
host routes. Dispose the handle when changing accounts or models.

### Browser hosts

Set `data-ln-theme` on `body` to `light`, `dark`, `contrast-light` or
`contrast-dark`. Supply the host palette on `:root`. The shared UI provides
defaults and keeps operating system forced colors active.

```css
:root {
  --ln-bg: #fff;
  --ln-fg: #111;
  --ln-contrast-border: #194879;
  --ln-contrast-active-border: #761e82;
  --ln-code-bg: #eef2f6;
}
```

The optional `--ln-code-bg` colors inline code and blocks in chat and reports.
Inline identifiers in report prose default to a transparent background.
Other code defaults to `--ln-input-bg`. Hosts can change these properties
at runtime without selecting component classes.

For an OpenAI-compatible endpoint, set `provider` to `openai-compatible`,
supply the base `url`, and choose `chat-completions` or `responses` as
`apiType`. For example, a base ending in `/inference/v1` uses
`POST /inference/v1/chat/completions` or `POST /inference/v1/responses`.
Set model options such as reasoning effort in the entry's `requestBody`.
Leave out custom headers and `store: true`. Entries without an explicit
provider remain local to Node.

Pass `hostFetch` to `createChat`. On the server, authorize the viewer
and look up the entry by ID. Check the method, path and JSON body against
that trusted entry with `validateHostRequest` and an explicit list of allowed
tools. Use only the validated result. The server supplies the destination
origin, headers and credentials. Forward cancellation and return the response
without retries or redirects. Never send provider keys to the browser.

### Transferring a paused turn

VS Code runs turns in process. For a segmented turn, call
`await exportPausedCheckpoint(saver, threadId, checkpointId)` only after
`runSegment` returns `paused`. The bytes contain messages and tool data.
Keep them private and bind them to the authorized session and revision.

Authenticate the bytes **before** calling
`await importPausedCheckpoint(bytes, threadId)` with the expected thread ID.
The native serializer restores message classes. Pass the returned
`checkpointer` and `resume: { checkpointId, claim }` to the next segment.
Include a decision only for a pending approval. Each import creates an
independent saver, so the caller must atomically claim the revision once
and reject cancelled or stale turns.

## Test

Run `npm run test:core` after `npm ci`. [Vitest](https://vitest.dev/) stubs the VS Code API, so no window opens.

| Command | Covers |
|---------|--------|
| `npm test` | All unit tests in `tests/unit/`. |
| `npm run test:core` | Parser, engine and webview tests. |
| `npm run test:parser` | SQL parser, DACPAC and DMV extraction. Run it after any parser change. |
| `npm run test:bfs` | Graph engine tests (`tests/unit/engine`). |
| `npm run test:runtime` | AI runtime, tools and security tests (`tests/unit/ai-core`). |
| `npm run coverage:core` | `test:core` with the coverage floors. |
| `npm run typecheck:tests` | Type-checks the unit tests. |
| `npm run test:scale` | Layout of a 1,500-node graph. |
| `npm run gate` | The full pre-push check, described below. |

`npm run gate` runs the product, unit and harness type checks, lint, knip, the
template-version check, the test-tooling and repository checks, core coverage,
the runtime tests, the build and integration type check, the core package build, and the
package-content, LangSmith-absence and third-party-notices checks. Run it before you push; CI runs it
too.

### Optional smoke tests

| Command | Setup and scope |
|---------|-----------------|
| `npm run test:edh` | Runs `bare-environment` and `kill-switch` in VS Code. Requires a display and a first-run download. Append `-- --label bare-environment` to run only the first test suite. |
| `npm run test:ai:headless` | Configure a model provider in `.env`. Append `-- --help` for prompt and follow-up options. |
| `npm run test:db:smoke` | Configure a disposable demo database in `.env`. |
| `npm run test:gui:host` | Run `npm run build` first. Leave the isolated VS Code host running and start `npm run test:gui:smoke` in a second terminal. Playwright opens the demo and checks that the graph appears. |

Copy [`.env.example`](../.env.example) to `.env` for the optional settings.
Git ignores `.env`.

`npm run test:bfs` compares every object and link of the three shipped databases
with `tests/fixtures/lineage/` and shows each changed line. SQL that none of them
holds is not covered: add a focused case in `tests/unit/parser/`, then review the
resulting dependency edges against the SQL.

## Lint and package

| Command | What it does |
|---------|--------------|
| `npm run lint` | ESLint; checks TSDoc comment syntax, comment line length and layer import boundaries. |
| `npm run package` | Builds and writes a `.vsix` file with the local `@vscode/vsce`. |

Packaging uses `--no-dependencies` because every production dependency is
bundled first. Pass the same flag if you call `vsce package` or `vsce publish`
yourself. To try the result: **Extensions: Install from VSIX...**

The VSIX holds only what the `files` allowlist in [`package.json`](../package.json)
names, because `vsce` ignores `.gitignore`. To ship another file, add it there;
[`tests/tools/assert-package-contents.mjs`](../tests/tools/assert-package-contents.mjs)
lists the paths a widened glob must not admit.

## Common changes

### Change how SQL is read

1. Add the failing case to `tests/unit/parser/`.
2. Change the reader in [`src/engine/shared/`](../src/engine/shared/), not the
   rule file: [parse rules](PARSE_RULES.md) are for a user's own needs.
3. Run `npm run test:parser` and `npm run test:bfs`. After an intended change
   of the stored lineage, run `npm run test:bfs -- -u` and check every changed
   line against the SQL.
4. Load a model in the Extension Development Host, set the **Data Lineage
   Viz** Output channel to **Debug**, and compare the `Parsed <schema.name>`
   lines with the SQL.

### Add or change a DMV query

1. Read [`DMV_QUERIES.md`](DMV_QUERIES.md). It lists the columns each query
   must return.
2. Edit [`assets/dmvQueries.yaml`](../assets/dmvQueries.yaml). To try a change
   first, run **Data Lineage: Create DMV Queries** and set
   `dataLineageViz.dmvQueriesFile`.
3. Update `DMV_QUERIES.md` in the same change when the SQL sent to a database
   changes.
4. Run `npm run test:parser`; it includes the DMV extraction tests.

### Change the AI output templates

Edit [`assets/aiOutputTemplates.yaml`](../assets/aiOutputTemplates.yaml) for
shipped wording. See [`AI_PROMPTS.md`](AI_PROMPTS.md) for workspace overlays.
After editing `definitions`, regenerate the bundled fallback from the repository root.

```sh
node tests/tools/assert-template-schema-version.mjs --write-definitions
```

Include the generated `src/ai/prompting/outputDefinitions.generated.json` in
the change. `npm run gate` checks the generated fallback and the template schema version.
When a template or field is moved, merged, removed, renamed or retyped, raise `schemaVersion`
in the YAML and `AI_TEMPLATE_SCHEMA_VERSION` in `src/ai/session/types.ts` together and add a
`CHANGELOG.md` line telling users to re-create their file. Adding a key or rewording a text
needs no new version. Give each new or edited entry a one-line comment: what it is about and
what a user can set.

### Add a setting or command

Declare it under `contributes` in [`package.json`](../package.json) and
register a command in [`src/host-vscode/commands.ts`](../src/host-vscode/commands.ts). A unit test
(`tests/unit/engine/settings-manifest.test.ts`) checks setting defaults
against the code constants.

## Troubleshooting

User-facing problems: [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md). Trace
logging and state dumps for AI work: [`../SECURITY.md`](../SECURITY.md).

## Embedding detail and wizard views

`DetailApp` renders the selected object's header and a single **Close detail panel** button
for SQL, table and column views. Handle the existing `close-detail` message on the panel's
transport to dismiss it.

Set these inherited CSS properties on the element containing a `WizardPanel` or
`SchemaSelector`. They also apply when using the composed catalog onboarding flow.

| Property | Default | Effect |
| --- | --- | --- |
| `--ln-wizard-max-width` | `28rem` | Maximum panel width within its container |
| `--ln-wizard-logo-display` | `flex` | Set to `none` to hide the logo and reclaim its entire row |
| `--ln-wizard-logo-width` | `auto` | Width of the wizard logo image |
| `--ln-wizard-logo-max-height` | `2.5rem` | Maximum height of the wizard logo image |
| `--ln-wizard-font-size` | `0.75rem` | Primary font size for wizard labels, inputs, the empty-schema banner, and navigation links |
| `--ln-font-size-xs` | `10px` | Compact font size for secondary metadata such as counts and bulk action links |
| `--ln-schema-list-height` | `13rem` | Height of the scrollable list, including its padding |

Pass `fillHeight` to `CatalogOnboarding` or `WizardPanel` to give the schema list the space
remaining after the navigation, status, controls and footer. Place `SchemaSelector` directly
in the panel body when assembling a custom wizard. In this mode the list flexes as its
siblings change size. Otherwise it uses `--ln-schema-list-height`.

For example, widen the panel, resize the logo in short panes, and hide it in very short panes.
The pane must have a height supplied by the host layout for size queries.

```css
.catalog-pane {
  container: catalog / size;
  --ln-wizard-max-width: 46rem;
}
@container catalog (max-height: 48rem) {
  .catalog-mount {
    --ln-wizard-logo-width: auto;
    --ln-wizard-logo-max-height: 1.75rem;
  }
}
@container catalog (max-height: 40rem) {
  .catalog-mount { --ln-wizard-logo-display: none; }
}
```

Here `.catalog-mount` is the host's mount element inside `.catalog-pane`.
