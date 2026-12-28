# Changelog

## [1.3.0] - Unreleased

### Added
- AI chat panel in the graph view with `/search`, `/trace`, a model picker and approval before exploration. It replaces the deprecated `@lineage` chat participant. By default it uses the models VS Code offers, such as GitHub Copilot, with no setup.
- Your own AI models by API key (`dataLineageViz.ai.provider` set to `api-key`): Azure AI Foundry, OpenAI, Anthropic or an OpenAI-compatible endpoint. Each entry's `requestBody` is the provider's request as written, with no token limit from the extension.

### Changed
- Improved SQL parsing and redesigned custom parse rules (YAML); see `docs/PARSE_RULES.md`. Rules of a 1.2.x file (`category`, `pattern`, `priority`) are left out with a warning: rewrite them with `objects` and `source` or `target`.
- Names without a schema are linked when the whole database holds the name once; several objects of that name give a warning.
- AI output templates are version 4 and can customize `definitions` for chat replies, discovery summaries, capture recipes and final reports. The `structural_summary` key is gone.
- A custom template file from 1.2.x is ignored with a warning and the built-in templates apply. Generate a new file with "Data Lineage: Create AI Output Templates" and adjust it.
- "Data Lineage: Create Parse Rules", "Data Lineage: Create DMV Queries" and "Data Lineage: Create AI Output Templates" create a new file when the existing one differs from the built-in file and keep the old one as `<name>.<YYYYMMDD-HHmmss>.bak`. Before, they only opened the existing file.
- Custom DMV query files are checked before import; only the known catalog queries with read-only `sys.*` SQL are used, otherwise the built-in queries. A file with the `platform-info` query of 1.2.6 or earlier is refused: remove that entry, or create a new file with "Data Lineage: Create DMV Queries" and move your changes over.
- `dataLineageViz.ai.discoveryTokenBudget` is no longer capped at one eighth of the model's input window.
- GUI adjustments across the graph, Detail Search, schema legend, export dialog and Draw.io export (one card per object or collapsed schema, with a schema legend).

### Removed
- The `@lineage` chat participant and its `#` tools; use the chat panel.

### Fixed
- Draw.io exports omit hidden objects, hidden connections and connections to hidden objects.
- Switching views cancels pending recovery timers so a previous error cannot reload the new view.
- Database connection errors and webview crash reports redact sensitive details before logging.
- Column traces no longer treat delete-only operations as sources of column values.
- Lineage keeps same-named objects in different schemas or on different linked servers distinct.
- Object names in string literals and file paths for `COPY` and `BULK INSERT` no longer create false dependencies.
- Column traces now account for column defaults from DACPAC and database imports.
- Table details, column traces and AI answers show the formula of a computed table column.
- Connections wait for a paused Azure SQL database to resume.
- Previews and imports check that the required metadata is available.
- Table statistics use the displayed database’s connection and handle row counts for views.
- Closing the graph cancels pending loads.
- AI column traces show columns that do not supply the value but affect the rows or the value as indirect.
- AI column traces continue through tables and views whose metadata lists no columns.
- Procedures that insert, delete or merge through a common table expression show the write to its table.
- A call of a procedure in another database is shown as a call, not as a read.
- Procedures with dynamic SQL or a cursor show a warning, and the tooltip lists names that are not in the loaded model.
- AI column traces no longer include objects linked only by an EXEC call, because a call moves no column.
- Follow-up questions use the earlier follow-ups of the same analysis.
- Follow-up questions about a table at the edge of a trace include the next level of dependencies.
- AI analysis uses the declared primary, unique and foreign keys of the tables around an object.
- AI correction messages explain what needs to change.
- Saved AI runs from older versions open again.
- Opening another project ends the AI analysis of the previous one; follow-up questions and late results no longer mix the two.
- A mistake in a custom parse rule file gives a warning that names the rule and the reason.
- Logs redact secrets before shortening long values.
- Text on dimmed graph nodes, column rows and AI labels stays readable in light, dark and high-contrast themes.
- AI report and Markdown rendering load lazily when opened instead of during initial graph load.
- Missing database connection errors stay visible instead of being cleared by a follow-up cancellation message.
- In a panel opened with "Data Lineage: Open Demo", a reload of the view no longer replaces a project you opened there with the demo.
- A trace typed after an earlier chat answer follows its own question, not the question of that answer.
- A model whose objects have no dependencies opens the graph instead of timing out.
- Cancelling a load in the progress notification or a password prompt leaves the loading screen instead of ending in a timeout.
- Leaving a trace, analysis or AI bookmark no longer offers an "Update" that removes its objects.
- An AI preview can no longer overwrite the saved view behind it through "Update".
- An unchanged bookmark is no longer shown as modified.
- Saving an AI preview as a bookmark keeps the report open at the same place.
- Jumping to the already selected object keeps it selected.
- Screen readers get the highlighted suggestion in Quick Jump and Path Finder.
- A database load no longer says "Reading file", and an empty graph names the filters that can hide its objects.

### Dependencies
- Security updates: dompurify, minimatch, tedious.
- New for the chat panel and API-key models: @assistant-ui/react, @langchain/openai, @langchain/anthropic, openai, @anthropic-ai/sdk.
- Build and test tooling: Vite 8, TypeScript 6, Vitest 5.
- Graph and tree components: @xyflow/react 13, react-arborist 4. Other dependency updates.

## [1.2.6] - 2026-11-21

### Removed
- SQL Server (mssql) extension connection and the `dataLineageViz.database.connectionProvider` setting; a saved mssql project asks to reconnect.
- The **with positions** bookmark option.

### Changed
- AI output templates version 3: re-create custom template files.

### Fixed
- GUI: light-theme colors and contrast, settings, loading and notifications.
- AI analysis: clearer rejection feedback and retries, analysis kept inside the approved scope, column traces, shorter prompts; output templates gain a shared section for business and technical capture.

### Dependencies
- Security updates: dompurify, zod, fast-xml-parser, @azure/msal-node, undici, vite, fast-uri, markdown-it, @vitest/mocker.
- Dependency updates (patch and minor releases).

## [1.2.5] - 2026-10-07

### Changed
- The approval card stays short with large filters: exclusions show as counts and long object lists end in **+N more**.

### Fixed
- Several improvements in backend rejection handling for AI analysis.

### Dependencies
- Security updates: katex, source-map-js.

## [1.2.4] - 2026-10-06

### Fixed
- Approval card object names show underscores and other Markdown characters as written instead of with a leading backslash.
- The schema legend's expanded list scrolls inside the canvas so every schema is reachable; **Show less** stays visible below the list, and scrolling the list no longer zooms the graph.
- Column traces follow only the columns whose value produces the traced column; join, filter, group and order columns are explained, not traced.

## [1.2.3] - 2026-10-04

### Fixed
- Parameterized functions imported from DACPACs now retain their parameters and return types when the signature is stored inside the function implementation.
- Column traces stage the writer→carrier relation of a writer procedure even when the hop omits `writes_to`, so the column-lineage view stays one chain connected to the traced origin instead of detaching the branches a writer feeds ([#59](https://github.com/ChrisDevRepo/vscode_data_lineage/issues/59)).

## [1.2.2] - 2026-10-01

### Added
- Built-in SQL Server connections (SQL login or Microsoft Entra ID) replace the SQL Server (mssql) extension's connection-sharing API, which Microsoft is retiring ([#57](https://github.com/ChrisDevRepo/vscode_data_lineage/issues/57)). Select them with `dataLineageViz.database.connectionProvider`; the mssql extension stays the default for now.

### Fixed
- DACPAC import handles encoded names, dotted column names, `(max)` lengths, CLR type names and foreign-key actions.

### Dependencies
- New for built-in connections: tedious, @microsoft/vscode-azext-azureauth.
- Security updates: undici, markdown-it, brace-expansion, fast-uri.

## [1.2.1] - 2026-09-30

### Added
- **Trace navigator** in the trace view: browse a trace by level, highlight routes and find objects.
- Setting `dataLineageViz.ai.maxTraceColumns` caps the starting columns of one column trace.

### Changed
- `@lineage` backend reworked on LangChain/LangGraph standards: optimized messaging, fewer and clearer rejections.
- Clearer AI limits: an analysis over a limit is refused up front with the setting to change.
- Compact approval card and better follow-up handling in chat.
- Faster graph rendering on large models: layout runs in a background worker, with more stable layout and view handling and a higher object limit.
- Accessibility improvements across the graph and detail views.
- Dependencies updated: React 19.3.0, @xyflow/react 12.11.6, DOMPurify 3.4.16, fast-xml-parser 5.11.1, js-yaml 5.4.2, JSZip 3.10.2, marked 18.0.14, Zod 4.6.5. New: comlink for the layout worker, react-arborist for the trace navigator.

### Fixed
- AI approval card and notices stay visible in current VS Code releases.
- Settings, search, reload and error-reporting fixes.
- Graph and assistant views stay in sync with the active filters and AI setting.
- Database projects connect again with SQL Server (mssql) extension v1.46, which removed the connection API Data Lineage used. Connections now come from the connections saved in the SQL Server extension.
- Open Wizard asks to close the open view instead of doing nothing.

### Known issues
- Microsoft is retiring the mssql connection-sharing API, so the SQL Server extension shows a retirement notice when Data Lineage connects. A built-in SQL driver will replace it in a coming release.

## [1.2.0] - 2026-09-23

### Added
- **Detail view** (Objects / Detail switch on AI previews and AI bookmarks): column-level findings of an AI analysis, rendered on the same objects; procedures and scalar functions render as compact hubs. The column-flow tooltip on objects is removed.
- The assistant reads the current screen state and recalls a saved AI view's findings and open questions in later chats.
- Column trace runs the same exploration as an object trace plus column findings, synthesizes at full depth, continues past objects without a SQL body, and records a column decision for every route.
- A follow-up adds the requested object, or its chain to the source or to the end, to the presented graph; a render amendment patches the committed report. "Explore related objects" lists candidates, marks those already on the graph, and asks before adding.

### Changed
- Rejection and repair handling: one guard stops repeated errors, broken array boundaries are repaired, over-long names are repaired per field, and every dropped value is logged.
- An explicit graph/render request is answered in discovery.
- `@lineage` SQL code search reports the governing IF/WHILE condition of each hit.
- In an untrusted workspace, workspace values for `dataLineageViz.parseRulesFile`, `dmvQueriesFile`, `excludePatterns` and `ai.outputTemplateFile` are ignored until the workspace is trusted.

### Fixed
- Parser and trace: bracketed `]]` escapes, comments inside identifiers.
- Display: large graphs stay responsive while dragging, over-limit views report it, saved views fit the graph on restore, and the collapsed report rail stays docked.
- Assistant: XML/unfenced tool calls are read without stalling the turn, bookmarks recall their AI run, formula notes reach the report, and a broad SQL code search stays within memory and time limits.
- Webview: search hits keep their pending zoom; the AI description overlay is simplified.

## [1.1.0] - 2026-08-20

### Added
- The analysis engine runs on LangChain/LangGraph, with a request-scoped bridge to the model supplied by VS Code.
- A "Show graph preview" follow-up renders a bounded lineage view without running a full analysis.

### Changed
- Scope gate buttons (Approve & Proceed, Change scope, Cancel) invoke a command directly instead of posting a chat reply.
- The chat answer carries the summary, intro, and closing of the result.
- Dependencies updated; `npm audit` reports no known vulnerabilities.

### Removed
- Settings `dataLineageViz.ai.contextPayloadBudget` and `dataLineageViz.ai.showToolInvocations`.
- Chat tool references `#lineage_get_scope_bundle` and `#lineage_present_result`; both tools are now internal to the analysis engine.

### Fixed
- A saved database project is no longer discarded when one of its records carries a field this build does not recognise.
- A live connection reports a database platform even when the engine-metadata query identifies none, falling back to the server-reported platform.
- References into schemas not selected during a live database import are classified correctly instead of being reported as unresolved.

## [1.0.3] - 2026-07-19

### Added
- Copilot Chat buttons (Approve & Proceed, Refine scope, Cancel) for gate resolution.
- Post-approval discovery memo to carry semantic intent across SM hops.
- Runtime schema expansion during the scope gate.
- Transactional repair for AI tool calls (validates and merges exact field patches via a held draft).
- Closed-stream guard on the chat response writer to handle cancellation and unexpected stream closures.

### Changed
- Bounded AI memory using sliding-window token eviction and post-walkthrough hop compaction.
- Completed session turns now replay only the minimal trailing tool-pair.
- Migrated webview UI to Tailwind CSS v4.

### Fixed
- Fixed new-chat isolation to prevent inheriting state from previous sessions.
- Fixed cancellation propagation to correctly terminate background analysis when "Stop" is clicked.
- Fixed stale detail panel data persisting after schema deselection.
- Fixed silent failures on unresolved column references during AI previews.
- Fixed synthesis phase by injecting a one-shot corrective if `present_result` is skipped, with fallback to a deterministic archive render.

## [1.0.2] - 2026-06-26

### Added
- **Schema View for large graphs** — expand and collapse schemas in place; opening several at once is additive.
- **Edit a trace by hand** — add or remove neighbours with ＋ / －; the trace always stays connected.
- **Refresh command** — resync display settings without reloading the data.
- **draw.io export** now covers the schema overview and expanded views.

### Changed
- Redesigned large-graph overview and unified keyboard shortcuts.
- Schema View no longer auto-switches back to Object View when filters drop the node count below the threshold — after load, the toolbar toggle is the only thing that changes the view; `renderLimit` remains the sole safety gate.
- Extracted utility functions from `lineageParticipant.ts` into `participantUtils.ts` to reduce the monolith size.

### Fixed
- Clearer error notifications on failed view, project, or export actions.
- Graceful fallback when built-in templates or parse rules fail to load.
- External-only schemas no longer crash the graph.
- The panel auto-recovers after a display crash, with clearer error messages.
- Schema View is steadier (collapse on rebuild, *Clear All Filters*, schema-node clicks).

## [1.0.1] - 2026-05-20

### Added
- **Detail Search: scope dimming.** Results from schemas/nodes outside the active filter now render dimmed with a ⊘ "Not in current view" separator, consistent with Quick Jump.
- **AI preview descriptions** can now be maximized and resized for easier reading.

### Fixed
- **AI lineage tracing no longer stalls.** When the assistant references an object or column that isn't in the loaded model, it now notes it and moves on — instead of retrying until it gave up with a half-finished ("partial") trace.

### Changed
- **Clearer AI self-correction.** When the assistant makes a genuine mistake (such as a column that doesn't exist on an object), it now gets a specific, actionable correction with the valid options instead of a generic failure — improving trace accuracy.

## [1.0.0] - 2026-05-12

### Changed
- **Chat-first answers.** Lineage questions return structured Markdown in chat by default; the graph panel and walkthrough only launch when explicitly requested.
- **Asymmetric depth tracing.** Specify independent upstream/downstream depths in a single request (e.g. "3 upstream, 1 downstream").
- **Schema color palette expanded to 15 colors** for both light and dark themes; schemas beyond the 10th now map to a second set of lighter paired variants, giving each additional schema a distinct color.

### Added
- **One-click deeper analysis.** Post-discovery pill launches the hop-by-hop walkthrough with scope preview and consent gate — no need to re-type the question.
- **Persistent discovery context.** The AI carries a memo of the discovery findings and any focus/exclusion instructions through every hop of the walkthrough.
- **Customizable chat output** via `aiOutputTemplates.yaml`.

### Removed
- **Inline mode** — superseded by the chat-vs-walkthrough split.


## [0.9.x] - 2026-02 to 2026-04

### Added
- **`@lineage` AI assistant** — natural-language lineage questions in Copilot Chat; choose `business`, `technical`, or `both` analysis lens; scope approval gate with Schema → Type → Node preview before every run
- **Column tracing** — follow a named column hop-by-hop through views, procedures, and functions, tracking renames and transformations
- **Database import** — SQL Server, Azure SQL, Fabric DW, and Synapse via live connection; platform auto-detected
- **Schema overview** — graphs with 150+ nodes open as a schema-level bubble map; double-click to drill in
- **Find Path** — shortest dependency path between any two nodes
- **Graph Analysis** — islands, hubs, orphans, longest paths, cycles
- **Table design viewer** — columns, constraints, foreign keys, and statistics
- **Column metadata** — column details for views and table-valued functions in the detail panel
- **Project sessions** — save connections, schema selections, and filter states as named projects with exclusion rules
- **AI output templates** — customizable `@lineage` output format via `dataLineageViz.ai.outputTemplateFile`

## [0.8.x] - 2026-02

- Export to Draw.io, UDF detection, EXEC return values, correct read/write edge directions

## [0.7.x] - 2026-02

- Detail Search, Node Info Bar, Demo Data, `dacpac-sql` language

## [0.6.x] - 2026-01

- Fabric + SSDT support, Interactive Trace, Schema Focus, Smart Search, DDL Viewer, Custom Parse Rules

## [0.5.0]

- Initial preview release
