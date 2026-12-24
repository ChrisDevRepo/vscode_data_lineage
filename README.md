# Data Lineage Viz

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/vscode-1.101+-blue.svg)](https://marketplace.visualstudio.com/items?itemName=datahelper-chwagner.data-lineage-viz)

Visualise SQL dependencies right inside VS Code. Browse your lineage graph with
search, trace, and Schema View. Optional AI chat can help investigate the SQL behind a calculation.

Import from `.dacpac` files or connect directly to SQL Server, Azure SQL, Fabric Data Warehouse, or Synapse Dedicated SQL Pool.

![Data Lineage Viz — search, trace, and preview DDL](images/viz-search-screenshot.png)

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

- **Data Lineage: Search Objects** searches the loaded model for tables, views, procedures and functions. Select a match to focus it in the graph.
- **Trace dependencies** — follow sources upstream or consumers downstream from any node.
- **See the blast radius** — spot hubs, islands, orphans, and circular dependencies before you change anything.
- **Read the SQL** — right-click an object to open its DDL or table details; full-text search across procedure, view, and function bodies and column names.

![Interactive dependency graph with schema-coloured nodes](images/viz-screenshot.png)

## Optional AI lineage chat

In version 1.3.0, open **Chat** on the right edge of the graph. It replaces the `@lineage` participant in Copilot Chat; `/search` and `/trace` work as before. With no setup, the chat uses the models VS Code offers, such as GitHub Copilot, and starts on your last pick, else the first model in the picker. Select a supported [VS Code language model](https://code.visualstudio.com/api/extension-guides/ai/language-model), including eligible Copilot models. VS Code manages Copilot sign-in and [model selection](https://code.visualstudio.com/docs/copilot/customization/language-models).

To use your own API key, set `dataLineageViz.ai.provider` to `api-key` and use **Add AI Model** for Azure AI Foundry, OpenAI, Anthropic or another OpenAI-compatible endpoint. VS Code keeps API keys in secret storage.

Chat requests can send your question, recent history, SQL definitions and metadata to the selected model, even when the source is a local DACPAC. See [data handling](SECURITY.md#read-run-and-sent).

```text
trace from Sales.SalesOrderDetail upstream to the source tables
How are sales calculated? Show the lineage in the graph.
which objects are hubs with the most connections?
```

Use it to ask dependency questions, preview graph scopes, save useful previews as
bookmarks, ask about what is on screen (*"explain this trace"*),
recall what an earlier analysis found from its saved AI bookmark, and — where the
metadata allows — follow column mappings or explain SQL logic.

Check suggested column mappings against the available SQL. The assistant can miss or misinterpret a dependency.

The chat has three paths:

- **Discovery (chat)** — the default. Catalog lookups, DDL search, graph-pattern questions, bounded upstream/downstream scope questions, and explicit source-to-target path questions are answered in chat by the selected model from read tools over the loaded model. `/search` pins this path. An explicit graph/render request is answered here too and drawn as a graph preview.
- **Graph preview** — a bounded transient preview in the graph view, opened when you ask for one. Save it explicitly if you want a bookmark.
- **Structured walkthrough** — `/trace`, a discovery scope that exceeds the configured budget, or the **Start deeper hop-by-hop analysis** follow-up first shows the planned scope and asks for confirmation. Once approved, the assistant walks the graph hop-by-hop and colours source / transform / target nodes in the result.

Only AI chat needs a language model. The visual graph, search, trace, SQL preview, demo data, profiling, and export features work without one. Models and settings: [`docs/FEATURES.md`](docs/FEATURES.md#ai-chat-panel).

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

The app shows the lineage of **relational objects**: tables, views, functions and stored procedures, read from the DDL and catalog of one SQL database. Graph, vector, JSON and AI features of the database are not modelled. SQL that uses them is loaded; what cannot be read adds no link.

The following are out of scope:

- **External ingestion pipelines** — ADF, SSIS, Spark, Fabric Dataflow, or any ETL/ELT process that writes *into* the database from an external source. Target tables appear as leaves; the upstream pipeline does not. This includes dbt models stored as tables: dbt sends their load statement from outside. dbt models stored as views have their links.
- **Cross-database / cross-server flow** — fully qualified three- or four-part references can surface as virtual external nodes, but the remote database internals are not introspected.
- **Dynamic SQL** — `EXEC(@sql)`, `EXEC @proc` and `sp_executesql` cannot be analysed statically; the object shows a warning.
- **Cursors** — links may be incomplete; the object shows a warning.
- **Temp tables** — `#temp` and `##global` tables are not objects and do not connect procedures.
- **Code and calls outside T-SQL** — scripts and queries in the text of `sp_execute_external_script`, web calls with `sp_invoke_external_rest_endpoint`, SQL Agent jobs and `xp_cmdshell` are not read. The object shows no warning.
- **Other DDL** — apart from `CREATE TABLE AS SELECT` (also external), DDL such as `ALTER TABLE ... SWITCH` or `RENAME OBJECT` is not read as a flow. The catalog can still list both tables of a `SWITCH`; they then appear as read.
- **End of a column trace** — it ends at the column that holds JSON or XML, at a file and at another database.
- **Unqualified references** — references without a schema prefix are ambiguous; metadata may resolve some known dependencies, but dynamic/default-schema cases may not resolve.
- **Triggers, synonyms and other object kinds** — only tables, views, functions, stored procedures and external objects are loaded. Triggers, synonyms, CLR modules, extended stored procedures, sequences and user-defined types are not: they do not appear as nodes, and references made through them do not become edges.
- **Graph, vector, JSON and AI features** — SQL Graph relations (`MATCH`), vector indexes and searches, JSON and XML content, external models, `PREDICT` and AI functions get no objects or links of their own. Node and edge tables appear as ordinary tables, `json` and `vector` columns as ordinary columns, and the tables around these features are read as usual. A table named only inside `VECTOR_SEARCH(TABLE = ...)` or `PREDICT(DATA = ...)` is linked only when the catalog lists it.
- **Unreadable definitions** — a stored procedure created `WITH ENCRYPTION`, or one whose definition the connected user may not view, is shown as a node without its own dependencies and marked with a warning; its body cannot be read.

Supported platforms are SQL Server, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported. What is read for object links and column traces is listed in [`docs/PARSE_RULES.md`](docs/PARSE_RULES.md#what-is-read).

## FAQ

**Do I need a `.dacpac` file?**
No. Connect directly to a database or extract a `.dacpac` with [SqlPackage](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-extract), Visual Studio or SQL Server Management Studio.

**Why are some dependencies missing?**
Only dependencies visible in catalog metadata or in SQL that can be read are detected; see [Limitations](#limitations). The tooltip of an object lists the names it refers to that are not in the loaded model.

**Why are unqualified references unreliable?**
Unqualified names can depend on the caller’s default schema and context. The built-in live dependency query skips references with no schema name. Qualifying names helps the parser resolve them.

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
