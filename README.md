# Data Lineage Viz

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![VS Code](https://img.shields.io/badge/vscode-1.101+-blue.svg)](https://marketplace.visualstudio.com/items?itemName=datahelper-chwagner.data-lineage-viz)

See the dependencies of your SQL objects right inside VS Code. Browse your lineage graph with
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

Once your model loads, the visual graph is ready to use:

- **Data Lineage: Search Objects** searches the loaded model for tables, views, procedures and functions. Select a match to focus it in the graph.
- **Trace dependencies** — follow sources upstream or consumers downstream from any node.
- **Check dependencies** — find hubs, islands, orphans, and circular dependencies before you change an object.
- **Read the SQL** — right-click an object to open its DDL or table details; full-text search across procedure, view, and function bodies and column names.

![Interactive dependency graph with schema-coloured nodes](images/viz-screenshot.png)

## Features

- **Interactive graph** — search objects, trace upstream or downstream, and find shortest paths between nodes.
- **Graph analysis** — identify islands, hubs, orphans, circular dependencies, and long dependency chains.
- **Schema View** — open large graphs at schema level, then double-click to drill into the objects.
- **SQL preview** — inspect DDL with syntax highlighting and search across procedure, view, and function bodies and column names.
- **Optional AI chat** — ask lineage questions, see the analysis in the graph and save it as a bookmark.
- **Multiple sources** — SSDT and SDK-style `.dacpac` files, live database connections, external tables, and virtual external refs (OPENROWSET, COPY INTO, BULK INSERT, cross-DB).
- **Projects & views** — save connections, schema selections, and named filter states for one-click reopen.
- **Data quality statistics** — null %, distinct, min / max, average and standard deviation per column, for live databases.
- **Export** — Draw.io diagram generation.

For the full feature catalogue, settings, and customisation paths see [`docs/FEATURES.md`](docs/FEATURES.md).

## Optional AI lineage chat

Ask about a table, column or calculation and get a detailed analysis from source to target, displayed in the graph.

![Chat explains fiscal-year sales beside the six-object lineage graph](images/viz-ai-screenshot.png)

```text
trace from Sales.SalesOrderDetail upstream to the source tables
How are sales calculated? Show the lineage in the graph.
which objects are hubs with the most connections?
```

In version 1.3.0, open **Chat** on the right edge of the graph. It replaces the `@lineage` participant in Copilot Chat; `/search` and `/trace` work as before. With no setup, the chat uses the models VS Code offers, such as GitHub Copilot, and starts on your last pick, else the first model in the picker. Select a supported [VS Code language model](https://code.visualstudio.com/api/extension-guides/ai/language-model), including eligible Copilot models. VS Code manages Copilot sign-in and [model selection](https://code.visualstudio.com/docs/copilot/customization/language-models).

To use your own API key, set `dataLineageViz.ai.provider` to `api-key` and use **Add AI Model** for Azure AI Foundry, OpenAI, Anthropic or another OpenAI-compatible endpoint. VS Code keeps API keys in secret storage.

Chat requests can send your question, recent history, SQL definitions and metadata to the selected model, even when the source is a local DACPAC. See [data handling](SECURITY.md#read-run-and-sent).

Use it to ask dependency questions, preview graph scopes, save useful previews as
bookmarks, ask about what is on screen (*"explain this trace"*),
recall what an earlier analysis found from its saved AI bookmark, and — where the
metadata allows — follow column mappings or explain SQL logic.

Check suggested column mappings against the available SQL. The assistant can miss or misinterpret a dependency.

Models and settings: [`docs/FEATURES.md`](docs/FEATURES.md#ai-chat-panel).

## Limitations

The lineage graph is built from database DDL/catalog metadata only and covers relational objects: tables, views, functions and stored procedures. The following are out of scope:

- **Dynamic SQL and cursors** — links can be missing; the object shows a warning.
- **Temp tables, triggers and synonyms** — not shown; a temp table is followed only inside one procedure.
- **Names without a schema** — linked only if the name is unique or the database lists the object.
- **Encrypted or hidden procedures** — shown with a warning, without their dependencies.
- **ETL pipelines** (ADF, SSIS, Spark) — not shown; only their target tables appear.
- **Other databases** — tables named as `Db.schema.table` are shown as external nodes, without their content.

Supported platforms are SQL Server, Azure SQL, Fabric Data Warehouse and Synapse Dedicated SQL Pool. Synapse serverless SQL pool is not supported. What is read for object links and column traces is listed in [`docs/PARSE_RULES.md`](docs/PARSE_RULES.md#what-the-extension-reads).

## FAQ

**Do I need a `.dacpac` file?**
No. Connect directly to a database or extract a `.dacpac` with [SqlPackage](https://learn.microsoft.com/en-us/sql/tools/sqlpackage/sqlpackage-extract), Visual Studio or SQL Server Management Studio.

**Why are some dependencies missing?**
Only dependencies visible in catalog metadata or in SQL that can be read are detected; see [Limitations](#limitations). The tooltip of an object lists the names it refers to that are not in the loaded model.

**Why are unqualified references unreliable?**
Unqualified names can depend on the caller’s default schema and context, so a name that several schemas hold is not linked unless the database lists the object. An object your account may not see is not counted. Qualify the names to get every link.

## Documentation

- [`docs/FEATURES.md`](docs/FEATURES.md) — full feature catalogue, settings, customisation paths.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the lineage graph is built and where the optional AI fits in.
- [`docs/DEVELOPER_GUIDE.md`](docs/DEVELOPER_GUIDE.md) — toolchain, build and run, ingestion and parsing overview.
- [`docs/DMV_QUERIES.md`](docs/DMV_QUERIES.md) — DBA contract for live-database ingestion (no black box).
- [`docs/PROFILING_PATTERNS.md`](docs/PROFILING_PATTERNS.md) — generated SQL for table profiling.
- [`docs/PARSE_RULES.md`](docs/PARSE_RULES.md) — YAML reference for the SQL parser.
- [`docs/AI_PROMPTS.md`](docs/AI_PROMPTS.md) — YAML reference for the AI output templates.
- [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) — common issues.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — forking and building.

## Contributing

For custom features, fork and extend under the MIT license. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

MIT License · [Christian Wagner](https://www.linkedin.com/in/christian-wagner-11aa8614b) · [GitHub](https://github.com/ChrisDevRepo/vscode_data_lineage)
