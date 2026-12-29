# Features

Explore the loaded graph, follow dependencies and ask questions about the SQL. For setup, see [VS Code commands](#in-vs-code).

---

## Commands and entry points

Use the graph toolbar to search, filter, trace and export the current view. Press **?** in the graph to open Help.

---

## Database connections

The built-in [catalog queries](DMV_QUERIES.md) read metadata. Import permissions depend on the connection the host uses. A custom query file is [validated](DMV_QUERIES.md#what-must-stay-fixed) as read-only `sys.*` catalog SQL before it runs with that connection’s permissions.

---

## Keyboard shortcuts

Shortcuts apply while the graph has focus.

| Key | Action |
|-----|--------|
| <kbd>/</kbd> | Focus Quick Jump |
| <kbd>f</kbd> | Fit the graph to the viewport |
| <kbd>?</kbd> | Open Help |
| <kbd>s</kbd> | Toggle Schema View |
| <kbd>h</kbd> | Toggle schema clusters in Expanded Schema View |
| <kbd>Delete</kbd> | Exclude the selected node from the view (plain graph only, not external references) |
| <kbd>Esc</kbd> | Close active input, then exit the current mode |
| <kbd>[</kbd> / <kbd>]</kbd> | Previous / next AI report section, while the report pane has focus |

Bare-key shortcuts are ignored while typing in an input and with a Ctrl, Cmd or
Alt modifier. <kbd>Esc</kbd> closes the active input, dropdown or help panel
first, then steps back one level per press (AI preview, saved trace/analysis/AI
bookmark, selected analysis group, analysis, trace, and expanded schemas one at
a time).

---

## Schema View

When a loaded graph has more objects than `dataLineageViz.overview.threshold` (capped at `renderLimit`), the workbench starts in **Schema View**: one cluster node per schema, with object counts and type distribution. Otherwise it starts in Object View. After that, the toolbar **Schema View** toggle switches between the two views, except while a trace, analysis, saved trace/analysis/AI bookmark or AI preview is active, when `overview.enabled` is off, or when the model has no more objects than the threshold, where it is disabled; filters and exclusions do not re-check the threshold.

- Double-clicking a schema cluster expands that schema as object nodes. By default (`expandOnly`) the clicked schema becomes the only expanded one; set `dataLineageViz.overview.schemaDoubleClickBehavior` to `expand` to add it alongside schemas already expanded.
- Selecting a schema cluster shows **Expand** (keeps other expanded schemas open) and **Expand Only** (collapses the others) on its toolbar; right-click offers **Expand schema** / **Collapse schema**.
- Quick Jump and Detail Search group results as **Visible**, **In Schema Cluster**, and **Not in Current Filter**. Selecting an object in a schema cluster expands that schema.
- **Refresh View** resets the schema, type, external-reference, and focus schema filters, collapses expanded schemas, and re-applies the initial Object View / Schema View decision. Exclusion rules and the Hide Isolated toggle persist.
- Settings: `dataLineageViz.overview.enabled`, `dataLineageViz.overview.threshold`, `dataLineageViz.overview.schemaDoubleClickBehavior`.

### Rendering limits

`dataLineageViz.maxNodes` limits the objects (including virtual external-reference nodes) loaded. A selection above it is refused: nothing is loaded, the prior view stays, and an error names the count, the limit and the setting.

`dataLineageViz.renderLimit` limits the nodes drawn at once. When a selection would draw more, the graph shows a *Render limit reached* notice instead. A trace, path, analysis or AI preview counts only its own nodes; in Schema View each collapsed schema counts as one. Search and DDL use the whole loaded model. The AI tools search it too; an AI trace follows the current filters.

---

## Filters & bookmarks

### Filters

- **Schema filter** — show only selected schemas (grid icon in the toolbar).
- **Type filter** — show / hide tables, views, procedures, functions, external tables.
- **Hide isolated** — hide nodes with no dependencies in the current view.
- **Focus schema** — star a schema to show it together with schemas connected to it by at least one dependency.

### Bookmarks

Save the current filter state as a named bookmark. Bookmarks keep schema, object-type, isolation, external-reference, focus, and exclusion choices; trace, analysis, and AI views can also be saved. Restore them from the toolbar dropdown.

A bookmark saved from a completed AI exploration also keeps the run. With that bookmark applied, the assistant can recall the findings instead of repeating the work. Findings on objects whose DDL changed since are flagged as stale. Older bookmarks may have no saved run. Deleting a bookmark or its project deletes its run record.

---

## Exclusion rules

Hide nodes from the graph using pattern-based rules. Rules apply without reloading the data.

To hide objects on every load, list the same patterns in `dataLineageViz.excludePatterns`. That setting is applied when a source is opened and takes effect after the data source is reloaded.

### Three ways to add a rule

1. Open the exclusion dropdown (ban icon in toolbar) and type a pattern.
2. In the plain graph, right-click a catalog object and select **Exclude from view**. This option is unavailable for virtual external references.
3. In the plain graph, select a node and press <kbd>Delete</kbd>.

### Pattern syntax

Patterns are case-insensitive regular expressions matched against both `schema.name` and the object's full name. `%` means "anything".

| Pattern | Matches |
|---------|---------|
| `%tmp%` | Any name containing "tmp" |
| `dbo.%` | `dbo`, any character, then anything; not anchored, so `mydbo.x` also matches. Use `^dbo\.` for the schema only |
| `%_stg$` | Any name ending in "_stg" |
| `^dbo\.tmp_` | Regex: starts with `dbo.tmp_` |

Escape `.` for a literal dot and use `^` / `$` to anchor a name. Exclusion rules are saved per bookmark.

---

## Trace & path finding

### Trace levels

Right-click a node and select **Trace Levels** to explore upstream (inputs) or downstream (outputs) dependencies. The graph filters to the discovered subgraph.

- A configuration bar sets the Upstream and Downstream levels (0–99, or **All**) and shows the object count the choice would produce, marked when it is over `dataLineageViz.renderLimit`. **Apply** runs the trace.
- Default depth is configurable: `dataLineageViz.trace.defaultUpstreamLevels`, `dataLineageViz.trace.defaultDownstreamLevels`.
- Press <kbd>Esc</kbd> to exit trace mode.

### Edit a trace

After running **Trace Levels**, refine the result on the graph without re-running it:

- **Add a neighbour** — the **+** control adds a direct upstream or downstream neighbour. Filtered neighbours are greyed out. Enable **Include objects outside the filters** in the trace banner to allow them.
- **Prune** — a **−** facing the origin removes the clicked object, never one between it and the origin, whether it has one route or several. A **−** facing away removes the chosen neighbour. **Remove from trace** in the context menu removes the clicked object directly. The origin stays, and objects that lose their last path to it leave with the cut.
- The trace navigator footer lists the edit counts and a **Reset** button that restores the starting scope. <kbd>Esc</kbd> exits the trace.

Editing applies to Trace Levels results, not to a computed shortest path.

### Trace navigator

While a trace or path is shown, the navigator panel (opened from its top-left button; its close button collapses it back) lists it as a tree of **Upstream** and **Downstream** hop levels, plus a **Connected** group for objects neither direction reaches. It is not shown while Detail Search or an analysis is open.

- Click a row to light up the routes from the starting point to that node.
- In a Trace Levels result, check rows (or <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+click) to show only the routes to the checked nodes. **Show all** restores the trace.
- **+** on a section loads one more level through the active filters. **−** removes that side's outermost level. **Expand all** and **Collapse all** control which levels are open in the tree.
- <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>F</kbd> in the panel finds objects.

### Find path

Right-click a node and select **Find Path**, then type the name of a second node in the bar and pick it. The graph shows the shortest dependency path between them, trying the first node to the second and then the reverse. The bar shows "No connection found" when neither direction has a path.

---

## Detail search

Use the toolbar search icon for a case-insensitive search inside SQL bodies (views, procedures, functions) and column names (tables, external tables, views, table-valued functions). **Quick Jump** (<kbd>/</kbd>) matches object names and qualified IDs.

---

## Node details

Right-click a node and select **Show Details** to open an info bar for it.

- **In / Out** — count of connected input / output nodes (hover for the full list).
- **Unresolved** — references the parser found that match no object in the loaded catalog.
- **Excluded** — objects it references that load-time `dataLineageViz.excludePatterns` removed.

**Show Table Details** (tables and external tables) and **Show DDL** (other objects) open a detail panel beside the graph. It shows column metadata (name, data type, nullability, primary key, unique/check flags) and foreign keys. Views and functions that have both columns and a definition get **DDL** and **Columns** tabs. Press <kbd>Ctrl</kbd>+<kbd>F</kbd> (<kbd>Cmd</kbd>+<kbd>F</kbd> on macOS) in the SQL text, or the search button above it, to search in it. After a Detail Search the box holds that text.

---

## Column analysis view

The result of a column analysis has two views, **Objects** and **Detail**. **Detail** lists the traced columns of each object and opens with the direct lineage lit: the path that carries the value. Point at or click a column to light its own path; <kbd>Esc</kbd> or a click on the canvas clears it.

- Columns under **Indirect** carry no value. They decide the rows or which value is taken, for example as a join key or in a filter.
- Symbols on a row show what a step does with the column; the hover text names each step.
- A gray card with a dashed border only joins or filters. The legend explains it in both views.

---

## Detect graph patterns

The analysis dropdown finds disconnected groups, hubs, unconnected objects,
long dependency paths, cycles, and external references. Select a result group
to focus the graph on that subset. Adjust the [analysis thresholds](#layout-trace-and-analysis) in Settings.

---

## Export

Export the current graph to a `.drawio` file with coloured nodes, directed edges, and a schema legend. The file opens directly in [diagrams.net](https://app.diagrams.net/).

---

## Table profiling

> Database import only. See [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md) for operational details and limitations.

On-demand column statistics for one table, over a separate database connection. Profiling runs only when you request it. It issues read-only row-count and aggregate `SELECT` queries and needs `SELECT` permission on the profiled tables.

- **Quick** — row count, null count and distinct count per column, plus completeness and uniqueness percentages.
- **Standard** — adds min/max, average and standard deviation for numbers, min/max for dates, string length and empty-string counts, and zero counts for nullable numeric columns.

Standard mode can be disabled with `dataLineageViz.tableStatistics.standardModeEnabled`.

Tables above `tableStatistics.sampleThreshold` rows are sampled instead of fully scanned; see [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md#sampling). External tables are skipped by default, because they query remote data sources. Each query has a timeout, and columns above `tableStatistics.maxColumns` are skipped.

---

## AI chat panel

Use **Chat** on the right edge of the graph to ask about the loaded model. The composer accepts text. When chat is disabled, opening its tab explains why. Toolbar controls that do not fit beside the pane move into the **…** menu. The graph scrolls to keep the view accessible.

- **Tabs and panes.** Chat and the AI report each have a short tab on the right edge of the graph. A click opens the pane, a second click or **Esc** collapses it; the arrow keys move between the tabs. Drag the edge of a pane that faces the graph, or focus it and use the arrow keys, to resize the pane. Its size is kept. The report can also be docked left or at the bottom. When space runs out, the panes shrink first; then the one you used longest ago collapses to its tab.
- **Chat.** A running answer keeps streaming while the pane is collapsed. **New chat** starts a fresh conversation and stops a running answer.
- **Commands.** Type `/` in the composer to list them. `/search` answers from the lookup tools only; `/trace` (optionally with `[schema].[table].[column]`) plans a hop-by-hop exploration; `/clear` (alias `/new`) starts a new chat, like **New chat**, with no model call.
- **Model picker text.** A model's name may end in brackets: the thinking level your entry's `requestBody` sets, for example `My model (Medium)`. VS Code models show only their name: Copilot Chat applies the thinking level and context size you set there, and does not report them. Hover over a truncated name to read it in full. Models with the same display name are told apart by `[id]` after the name.
- **Approval.** Before a hop-by-hop exploration reads any object, an approval card shows the plan, with **Show full plan (N objects)** for the full list: **Approve**, **Refine** (describe the change, then **Send change**) or **Cancel**. When the exploration replaces the analysis shown now, the card says so. Write wishes in your own words, for example "skip `dbo.vOrders`" or "ignore filter criteria": the full plan shows how the assistant understood them, and approved instructions apply to every step.
- **Hop-by-hop switch.** A question whose discovery would pull more than `ai.discoveryNodeCap` objects or `ai.discoveryTokenBudget` tokens of DDL is not answered directly; it is offered as a hop-by-hop exploration for your approval.
- **Follow-up buttons.** **Start deeper hop-by-hop analysis** (when an exploration is offered), **Show graph preview** (when such an answer drew none) and **Show full description** (when the answer has a longer description).
- **Output templates.** [AI output templates](AI_PROMPTS.md) control the wording asked of the AI for chat answers, the analysis of each object and the final report, including highlights and notes.
- **SQL in reports.** `@ai` marks added comments and comments that could not be verified against the quoted object's SQL. `-- ...` marks omitted lines. The marks remain when you copy SQL, export the report or reopen a bookmark.

The selected model receives the SQL and metadata returned by the tools, including SQL from a local DACPAC.

---

## Advanced settings

See [VS Code settings](#settings-and-diagnostics).

Customization files are documented separately:

- [`PARSE_RULES.md`](PARSE_RULES.md) for SQL extraction rules;
- [`DMV_QUERIES.md`](DMV_QUERIES.md) for live-import queries;
- [`AI_PROMPTS.md`](AI_PROMPTS.md) for AI output templates; and
- [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md) for profiling behavior.

### Settings reference

All keys start with `dataLineageViz.`. See [chat and model setup](#chat-and-model-setup) for provider-specific options.

#### Import and parsing

| Setting | Default | Detail |
|---|---|---|
| `maxNodes` | 2000 (10–5000) | Objects, including virtual external-reference nodes, loaded. A selection over the limit is refused. See [Rendering limits](#rendering-limits). |
| `renderLimit` | 750 (100–1500) | Nodes drawn at once. Above it, the graph shows a *Render limit reached* notice. |
| `excludePatterns` | `[]` | Case-insensitive regular expressions, matched against `schema.name` and the full name; `%` is a wildcard. Applied when a source is opened. For filtering without a reload use the toolbar exclusion rules ([Exclusion rules](#exclusion-rules)). |
| `externalRefs.enabled` | on | Draws `OPENROWSET`, `COPY INTO` and `BULK INSERT` file paths and cross-database three- and four-part names as virtual external nodes. Off creates none. External tables are unaffected. |
| `overview.enabled` | on | Allows Schema View. Off keeps every load in Object View and disables the Schema View toggle. |
| `overview.threshold` | 150 (10–1000) | Object count above which a new load starts in Schema View. Values above `renderLimit` count as `renderLimit`. |
| `overview.schemaDoubleClickBehavior` | `expandOnly` | `expand` adds the double-clicked schema to the expanded schemas; `expandOnly` makes it the only expanded one. |
| `parseRulesFile` | empty | Path to your own [parse rules](PARSE_RULES.md). A rule adds links to what the extension reads itself, or replaces the reading of chosen objects; empty means no rule. |

#### Database connection

| Setting | Default | Detail |
|---|---|---|
| `database.connections` | `[]` | Saved connection definitions. The host manages passwords separately. |
| `dmvQueryTimeout` | 120 s (10–600) | Time allowed per metadata query; raise for large databases. |
| `dmvQueriesFile` | empty | Path to [custom catalog queries](DMV_QUERIES.md). Empty uses the built-in queries. |

#### Table statistics

Database import only; see [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md).

| Setting | Default | Detail |
|---|---|---|
| `tableStatistics.enabled` | on | Shows column statistics and row counts in the detail panel. Profiling still runs only on request. |
| `tableStatistics.standardModeEnabled` | on | Offers Standard mode. Off leaves Quick mode, which runs lighter queries. |
| `tableStatistics.excludeExternalTables` | on | Skips external tables, which query remote sources (S3, Blob, other databases). |
| `tableStatistics.queryTimeout` | 60 s (10–600) | Time allowed per profiling query. |
| `tableStatistics.sampleThreshold` | 100000 (0–999999999) | Row count above which a table is sampled instead of fully scanned; `0` samples every nonempty table. |
| `tableStatistics.sampleSize` | 10000 (100–1000000) | Approximate number of rows read when a large table is sampled. |
| `tableStatistics.useApproxDistinct` | on | Uses `APPROX_COUNT_DISTINCT` instead of `COUNT(DISTINCT)`: faster, about 2% error. Needs SQL Server 2019 or later; turn off on older versions. |
| `tableStatistics.maxColumns` | 50 (1–500) | Columns profiled per table; the rest are skipped. |

#### Layout, trace and analysis

| Setting | Default | Detail |
|---|---|---|
| `layout.direction` | `LR` | `LR` left to right, `TB` top to bottom. |
| `layout.edgeStyle` | `default` | `default` bezier curves, `smoothstep` rounded steps, `step` sharp steps, `straight` straight lines. |
| `layout.edgeAnimation` | on | Animates highlighted or focused route edges in an active trace or path (up to 200 edges). |
| `layout.highlightAnimation` | off | Animates edges when a node is clicked. |
| `layout.minimapEnabled` | on | Shows the minimap. |
| `layout.rankSeparation` | 120 px (20–300) | Gap between dependency layers. |
| `layout.nodeSeparation` | 30 px (10–200) | Gap between nodes within a layer. |
| `trace.defaultUpstreamLevels` | 3 (0–99) | Levels of inputs a trace starts with; `0` leaves out the upstream direction. |
| `trace.defaultDownstreamLevels` | 3 (0–99) | Levels of outputs a trace starts with; `0` leaves out the downstream direction. |
| `analysis.hubMinDegree` | 8 (1–50) | Connections an object needs to be listed as a hub. |
| `analysis.islandMaxSize` | 500 (2–1000) | Largest connected group reported as an island; lower it to list only small isolated groups. |
| `analysis.longestPathMinNodes` | 5 (2–50) | Objects a chain needs to appear in longest-path analysis. |

The `analysis.*` settings apply to the filtered graph in both the analysis panel and the AI's pattern detection.

#### AI

| Setting | Default | Detail |
|---|---|---|
| `ai.enabled` | on | Turns the chat panel and its tools on or off. |
| `ai.maxRounds` | 50 (5–100) | Rounds per deep analysis, one for each procedure, view or function it reads. An analysis that needs more is not started. |
| `ai.maxTraceColumns` | 10 (min 1) | Starting columns one column trace may follow. A trace that selects more is not started. |
| `ai.discoveryNodeCap` | 10 (1–30) | Scope nodes a discovery answer may pull in one request before it is offered as a deep analysis for approval. |
| `ai.discoveryTokenBudget` | 10000 (1000–32000) | Estimated DDL tokens for one discovery request. Exceeding it or the node cap offers a deep analysis for approval. |
| `ai.outputTemplateFile` | empty | Path to [custom AI output templates](AI_PROMPTS.md). Empty uses the built-in templates. |

## In VS Code

Open the Command Palette and filter for **Data Lineage**. Commands cover data
loading and refresh, object search, settings, customization-file scaffolding,
AI graph results, and diagnostics. The activity-bar view exposes the common
loading and settings actions.
Open the [README](../README.md) for installation and quick start.

### Connections and search

Saved database connections use SQL login or Microsoft Entra ID. Windows authentication is not supported. Entra sign-in uses VS Code's Microsoft account picker. Passwords, certificate trust and the other connection details are in [`SECURITY.md`](../SECURITY.md#connections).

Manage connections through **Add Database Connection**, **Edit Database Connection**, **Remove Database Connection**, and **Update Database Password** in the Command Palette. Enter the database name directly. A database-scoped login may not be able to list databases.

See [Troubleshooting](TROUBLESHOOTING.md#import-and-connection) for connection errors and saved projects that need a new connection.

**Data Lineage: Search Objects** in the Command Palette opens a Quick Pick with up to 20 matches over loaded object names and qualified IDs. Graph shortcuts are local to the webview. The extension registers no global keybindings. Bookmarks are saved per project.

### Settings and diagnostics

Run **Data Lineage: Settings** or search "dataLineageViz" in VS Code Settings.

- Reload the data source after changing `maxNodes`, `excludePatterns`, `externalRefs.enabled`, `parseRulesFile` or `dmvQueriesFile`.
- `ai.enabled` needs a window reload. The other `ai.*` limits are read on every request.
- Create custom files with **Data Lineage: Create Parse Rules**, **Data Lineage: Create DMV Queries** or **Data Lineage: Create AI Output Templates**. Follow the [customization guides](#advanced-settings) to select your file.

To debug AI answers, run **Data Lineage: Enable AI Trace Logging for This Session** (needs an open workspace folder). The trace is saved under the folder's `tmp/lm-trace/` directory and the file path is shown in the status bar. It can contain schema, table, column, SQL, prompt and response text, so review it before sharing and do not commit it. Logging stops when the extension host restarts.

### Chat and model setup

Closing the graph panel ends the chat. **Refresh View** keeps the current chat and any pending approval. A full webview reload cancels the active turn and restores completed discovery messages. To turn chat off, set `dataLineageViz.ai.enabled` to `false` and reload the window.

- **Two-mode transport switch (`dataLineageViz.ai.provider`).** Choose between **`vscode-lm`** (default: VS Code language models from your Copilot subscription, **Chat: Manage Language Models** or provider extensions) and **`api-key`** (your own models in `dataLineageViz.ai.models`, with API keys in VS Code secret storage). A compact footer at the bottom of the chat pane shows the active mode (`Mode: VS Code LM` or `Mode: Direct API key`).
- **Your own models.** Set `dataLineageViz.ai.provider` to `api-key`. Run **Add AI Model** or choose **Add model** in chat. Choose a provider and give the entry a display name.
  - **Azure AI Foundry.** Enter the resource endpoint, an API key for that resource, an existing deployment name and a thinking level.
  - **OpenAI** and **Anthropic.** Enter an API key, pick a listed model and a thinking level.
  - **Other OpenAI-compatible.** Enter the base URL, model name, key and wire format.
- **What an entry holds.** `requestBody` is the request of your provider's API, in its own names and values, sent as written: `model` (the deployment name on Azure), output cap, thinking level, sampling and the rest. Copy the parameters from your provider's documentation. The extension sets no token limit and checks no parameter; the provider's error is shown as received. Messages, tools, tool choice, answer format and streaming always come from the extension, as do `thinking` on Anthropic and `parallel_tool_calls` on Azure: such keys in an entry are dropped. A name that looks like a credential is refused.
- **What the wizard writes.** `model`, and for Azure AI Foundry, OpenAI and Anthropic a chosen thinking level: `reasoning.effort`, on Anthropic `output_config.effort`; **Default** writes none. For a model picked from Anthropic's list it also writes the listed maximum as `max_tokens`, which Anthropic's API requires.
- **Connection test.** The wizard sends a short test request with the entry before saving. If the test fails, choose **Edit**, **Save and open settings.json** to fix the entry there, or **Cancel**.
- **VS Code language models (`vscode-lm` mode).** The picker lists supported chat models available through VS Code. VS Code handles Copilot sign-in. You set them up in VS Code; the extension sends them no parameter, so a Copilot model uses the thinking effort chosen in the Copilot Chat model picker (**>** next to the model name), else VS Code's default. The first request shows the provider's consent dialog, and its quota or billing applies. The chat starts on your last pick, else the first entry of the list. With no model, the chat shows a no-model message.
- **Models: `dataLineageViz.ai.models`.** In `api-key` mode, `dataLineageViz.ai.models` holds Azure AI Foundry, OpenAI and Anthropic models (`provider`: `azure`, `openai`, `anthropic`) and OpenAI-compatible endpoints (`provider` omitted or `openai-compatible`; Chat Completions or Responses), with keys in VS Code secret storage. VS Code language models are never `ai.models` entries; the picker lists them from VS Code when `dataLineageViz.ai.provider` is `vscode-lm`. An invalid entry is named in a warning and not offered.
- **Manage models.** In `vscode-lm` mode the picker shows, as Copilot Chat does, one group per provider: under **GitHub Copilot** the models above **Other Models** in Copilot Chat (an older model stays while it is your saved pick), then each provider you set up in VS Code; two entries of the same provider share a group. In both modes a group with more than 20 models, such as OpenRouter's, opens with the model in use and **Show all … models**. Models you hid in Copilot Chat still appear, as VS Code does not report that choice. Choose **Manage in VS Code** to edit them. **Add AI Model** and **Update AI Model Key** only show a message in this mode. In `api-key` mode the picker shows **Add model** when empty. Otherwise it groups entries under **Azure AI Foundry**, **OpenAI**, **Anthropic** and **OpenAI compatible**. Empty groups are hidden.
- **Change or remove an entry.** Open **Manage models…** at the end of the picker. **Edit AI Model** changes the display name, model name or deployment, thinking level, and the endpoint for Azure or other OpenAI-compatible entries; the rest of `requestBody` stays, `max_tokens` included. Choose **Update AI Model Key** to replace a key. **Remove AI Model** deletes the entry and its key.
- **API keys.** The key is stored in VS Code's secret storage, bound to the entry's id, provider and base URL, by **Add AI Model** or **Update AI Model Key**. **Edit AI Model** has no key step: it keeps the saved key, and changing the base URL deletes it (run **Update AI Model Key** for the new URL). A key is never in settings, logs or the webview.

| Setting | Default | Detail |
|---|---|---|
| `ai.provider` | `vscode-lm` (`vscode-lm` \| `api-key`) | Chooses where chat models come from: `vscode-lm` (VS Code language models / Copilot subscription) or `api-key` (your own models in `ai.models`, with API keys in VS Code secret storage). |
| `ai.models` | empty list | Models used when `ai.provider` is `api-key`. Every entry has `id`, `name` and `requestBody` (above). `provider` `azure`, `openai` or `anthropic` may add `url` (the Azure resource endpoint, else an optional override). An OpenAI-compatible entry (`provider` omitted or `openai-compatible`) has `url`, `apiType` (`chat-completions` or `responses`), optional `requestHeaders` (never a key) and `forcedToolChoice` (`true` sends a forced tool choice, else `auto`); there `null` for `temperature` or `top_p` omits it. `"store": false` asks OpenAI or Azure not to store responses. An invalid entry is named and not offered. Store keys with **Add AI Model** or **Update AI Model Key**. |
