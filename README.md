# Data Lineage Viz

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/vscode-1.101+-blue.svg)](https://marketplace.visualstudio.com/items?itemName=datahelper-chwagner.data-lineage-viz)
![Status](https://img.shields.io/badge/status-stable-green.svg)

Visualise SQL dependencies right inside VS Code. Browse your lineage graph with
search, trace, and Schema View — and, with your Copilot or other VS Code
language model, ask the built-in AI chat to explore the loaded model in natural
language.

Import from `.dacpac` files or connect directly to SQL Server, Azure SQL, Fabric Data Warehouse, or Synapse Dedicated SQL Pool.

[![Data Lineage Viz — search, trace, and preview DDL](images/viz-search-screenshot.png)](https://www.youtube.com/watch?v=2Ybg2daCrB0)

▶ **[Watch the demo](https://www.youtube.com/watch?v=2Ybg2daCrB0)**

## Get started

1. Run **Data Lineage: Open Wizard** (`Ctrl+Shift+P`).
2. Click **+ Create New Project**, then **Open .dacpac file…** or **Connect to database…** (see [Database projects](#database-projects)).
3. Select schemas and click **Visualize**.

No data? Click **Try with demo data** or run **Data Lineage: Open Demo** to explore the AdventureWorks sample.

## Database projects

Connect to SQL Server, Azure SQL, Fabric Data Warehouse, or Synapse Dedicated SQL Pool using built-in connections. They support SQL login or Microsoft Entra ID where supported by the platform; Fabric requires Entra ID.

Save, reuse, and manage connections from the wizard. Passwords are kept in VS Code’s secure storage.

Live projects read database metadata for lineage and can optionally profile table data. Use a login with read permissions only. See the [Developer Guide](docs/DEVELOPER_GUIDE.md#two-ingestion-paths-one-model) for the ingestion paths and [Troubleshooting](docs/TROUBLESHOOTING.md#import-and-connection) for setup, permissions, and connection help.

## Explore your lineage

Once your model loads, the visual graph is ready to use — no language model required:

- **Data Lineage: Search Objects** finds any table, view, procedure, or function instantly and focuses it in the graph.
- **Trace dependencies** — follow sources upstream or consumers downstream from any node.
- **See the blast radius** — spot hubs, islands, orphans, and circular dependencies before you change anything.
- **Read the SQL** — right-click an object to open its DDL or table details; full-text search across procedure, view, and function bodies and column names.

![Interactive dependency graph with schema-coloured nodes](images/viz-screenshot.png)

## Optional AI lineage chat

Microsoft has [deprecated chat participants](https://code.visualstudio.com/api/extension-guides/ai/chat), so the AI chat is now the extension's own pane in the graph view (click **Chat** on its right edge), replacing the `@lineage` participant of 1.2.x. It uses your Copilot models through VS Code's [Language Model API](https://code.visualstudio.com/api/extension-guides/ai/language-model): models from your Copilot plan, from the Language Models editor ([**Chat: Manage Language Models**](https://code.visualstudio.com/docs/copilot/customization/language-models), including "Bring your own language model key") or from a provider extension. You can also add your own model with **Add AI Model** (`dataLineageViz.ai.provider` set to `api-key`): **Azure AI Foundry**, **OpenAI**, **Anthropic**, or any other OpenAI-compatible endpoint. Pick a model and select **Thinking** beside the picker when the model offers it. Azure AI Foundry, Anthropic and other OpenAI-compatible endpoints use API keys. OpenAI also offers **Sign in with ChatGPT**, and Copilot signs in through VS Code. API keys stay in VS Code secret storage. The chat accepts text and works on the loaded data model.

```text
trace from Sales.SalesOrderDetail upstream to the source tables
how is sales calculated — show me the lineage in the app
which objects are hubs with the most connections?
```

Use it to ask dependency questions, preview graph scopes, save useful previews as
bookmarks, ask about what is on screen (*"explain this trace"*),
recall what an earlier analysis found from its saved AI bookmark, and — where the
metadata allows — follow column mappings or explain SQL logic.

![AI lineage analysis — annotated graph with column mappings and join paths](images/viz-ai-screenshot.png)

The chat has three paths:

- **Discovery (chat)** — the default. Catalog lookups, DDL search, graph-pattern questions, bounded upstream/downstream scope questions, and explicit source-to-target path questions are answered in chat by the selected model from read tools over the loaded model. `/search` pins this path. An explicit graph/render request is answered here too and drawn as a graph preview.
- **Graph preview** — a bounded transient preview in the graph view, opened when you ask for one. Save it explicitly if you want a bookmark.
- **Structured walkthrough** — `/trace`, a discovery scope that exceeds the configured budget, or the **Start deeper hop-by-hop analysis** follow-up first shows the planned scope and asks for confirmation. Once approved, the assistant walks the graph hop-by-hop and colours source / transform / target nodes in the result.

Only the AI chat needs a language model: a Copilot plan model or any model in VS Code's Language Models editor, or optionally your own Azure AI Foundry, OpenAI, Anthropic or OpenAI-compatible model. The visual graph, search, trace, SQL preview, demo data, profiling, and export features work without one. Models and settings: [`docs/FEATURES.md`](docs/FEATURES.md#ai-chat-panel).

## Features

- **Interactive graph** — search objects, trace upstream or downstream, and find shortest paths between nodes.
- **Graph analysis** — identify islands, hubs, orphans, circular dependencies, and long dependency chains.
- **Schema View** — large graphs auto-summarise at schema level; double-click to drill in.
- **SQL preview** — inspect DDL with syntax highlighting and search across procedure, view, and function bodies and column names.
- **Optional AI chat** — ask lineage questions in the chat pane, preview graph scopes, save previews as bookmarks, and follow column mappings where the metadata allows. The assistant can read what is currently on screen, and a bookmark saved from a completed AI exploration keeps that run's findings so a later question can recall them.
- **Multiple sources** — SSDT and SDK-style `.dacpac` files, live database connections, external tables, and virtual external refs (OPENROWSET, COPY INTO, BULK INSERT, cross-DB).
- **Projects & views** — save connections, schema selections, and named filter states for one-click reopen.
- **Table profiling** — on-demand column statistics for live databases (null %, distinct, min / max, AVG, STDEV).
- **Export** — Draw.io diagram generation.

For the full feature catalogue, settings, and customisation paths see [`docs/FEATURES.md`](docs/FEATURES.md).

## Limitations

The lineage graph is built from database DDL/catalog metadata only. The following are out of scope:

- **External ingestion pipelines** — ADF, SSIS, Spark, Fabric Dataflow, or any ETL/ELT process that writes *into* the database from an external source. Target tables appear as leaves; the upstream pipeline does not.
- **Cross-database / cross-server flow** — fully qualified three- or four-part references can surface as virtual external nodes, but the remote database internals are not introspected.
- **Dynamic SQL** — `EXEC(@sql)` and `sp_executesql` cannot be analysed statically.
- **Unqualified references** — references without a schema prefix are ambiguous; metadata may resolve some known dependencies, but dynamic/default-schema cases may not resolve.
- **Triggers, synonyms and other object kinds** — only tables, views, functions, stored procedures and external objects are loaded. Triggers, synonyms, CLR modules, extended stored procedures, sequences and user-defined types are not: they do not appear as nodes, and references made through them do not become edges.
- **Features that are not database objects** — built-in and function-style features (JSON, XML, vector, `PREDICT`, SQL Graph syntax), types, column methods and variables are ignored. The tables around them are read as usual.
- **Unreadable definitions** — a stored procedure created `WITH ENCRYPTION`, or one whose definition the connected user may not view, is shown as a node without its own dependencies and marked with a warning; its body cannot be read.

Supported platforms are SQL Server, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported. The parse details are in [`docs/PARSE_RULES.md`](docs/PARSE_RULES.md).

## FAQ

**Do I need a `.dacpac` file?**
No — connect directly to a database. If you prefer a `.dacpac`, extract one from Visual Studio, SSMS, Azure Data Studio, or the Fabric portal. See [Microsoft's documentation](https://learn.microsoft.com/sql/relational-databases/data-tier-applications/data-tier-applications).

**Why are some dependencies missing?**
Dynamic SQL cannot be analysed statically. Only dependencies visible in compiled metadata or parseable SQL bodies are detected.

**Why are unqualified references unreliable?**
Unqualified names depend on caller default schema and context. Schema-qualified names are the only reliable source for static lineage.

## Documentation

- [`docs/FEATURES.md`](docs/FEATURES.md) — full feature catalogue, settings, customisation paths.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the lineage graph is built and where the optional AI fits in.
- [`docs/DEVELOPER_GUIDE.md`](docs/DEVELOPER_GUIDE.md) — toolchain, build and run, ingestion and parsing overview.
- [`docs/DMV_QUERIES.md`](docs/DMV_QUERIES.md) — DBA contract for live-database ingestion (no black box).
- [`docs/PROFILING_PATTERNS.md`](docs/PROFILING_PATTERNS.md) — generated SQL for table profiling.
- [`docs/PARSE_RULES.md`](docs/PARSE_RULES.md) — YAML reference for the SQL parser.
- [`docs/AI_PROMPTS.md`](docs/AI_PROMPTS.md) — YAML reference for the AI output templates.
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — common issues.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — bug reports and forking.

## Contributing

Bug reports welcome. For custom features, fork and extend under the MIT license. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

MIT License · [Christian Wagner](https://www.linkedin.com/in/christian-wagner-11aa8614b) · [GitHub](https://github.com/ChrisDevRepo/vscode_data_lineage)
