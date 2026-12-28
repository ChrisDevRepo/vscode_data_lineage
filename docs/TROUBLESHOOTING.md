# Troubleshooting

## Import and connection

- **Project uses the retired SQL Server (mssql) connection.** Reconnect in **Add Database Connection** using the saved server and database. Selected schemas are preserved.
- **Cannot read database metadata.** Use **Copy GRANT Statement** in the error notification.

## Graph

- **Render limit reached.** Narrow filters or raise `dataLineageViz.renderLimit`.

## AI chat

- **`@lineage` no longer answers in Copilot Chat.** Version 1.3.0 replaced it with the chat panel: open **Chat** on the right edge of the graph. `/search` and `/trace` work as before.
- **The picker shows no model.** In the default `vscode-lm` mode, sign in to GitHub Copilot or add a model in **Chat: Manage Language Models**. To use your own key instead, set `dataLineageViz.ai.provider` to `api-key` and run **Add AI Model**.
- **"Analysis cannot start" or the scope is over budget.** Narrow the scope, or raise `dataLineageViz.ai.maxRounds`, `dataLineageViz.ai.maxTraceColumns`, `dataLineageViz.ai.discoveryNodeCap` or `dataLineageViz.ai.discoveryTokenBudget`. A new value applies from the next request.

## AI model endpoints

- **No API key is stored.** Run **Update AI Model Key** and pick the entry.
- **An Anthropic entry fails with `thinking.type="disabled" is not supported`.** The endpoint does not report what the model supports. Set `output_config.effort` to `high` or lower.

## Table statistics

- **`APPROX_COUNT_DISTINCT` fails on SQL Server 2016 or 2017.** Set `dataLineageViz.tableStatistics.useApproxDistinct` to `false`.
