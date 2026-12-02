# Troubleshooting

**Output › Data Lineage Viz** is the first place to look. Defaults change between versions; check **Settings → Data Lineage** for current values.

## Import and connection

- **`.dacpac` will not load.** The file must be a valid ZIP archive that contains `model.xml`. If the error mentions a file lock, close the program that holds the file.
- **Database connection fails.** Add or fix the connection with **Data Lineage: Add Database Connection**. The error notification offers buttons that fit the cause, for example **Update Password**, **Choose Database**, **Trust Server Certificate** (self-signed certificate), **Retry** (Azure database busy or resuming) or **Copy GRANT Statement** (login cannot read metadata). A failed login can mean a wrong password, a wrong user or a database the login cannot open. Details are in the Output channel. Credentials are never shown. See [`SECURITY.md`](../SECURITY.md#connections).
- **Permissions.** Lineage needs `VIEW DEFINITION` on the database. Table statistics need `SELECT` on the tables. See [`DMV_QUERIES.md`](DMV_QUERIES.md).
- **Project saved with the retired SQL Server (mssql) extension connection.** A warning appears and **Add Database Connection** opens with the saved server and database. The project keeps its schemas.
- **Cross-database references are missing.** Three- and four-part names can appear as external nodes, but the other database is not imported. Unqualified names may not resolve.
- **DMV query timed out.** Raise `dataLineageViz.dmvQueryTimeout`. The timeout applies to each query, and an import runs several.
- **Custom YAML is rejected.** Its structure must match the built-in file. See [`DMV_QUERIES.md`](DMV_QUERIES.md) and [`PARSE_RULES.md`](PARSE_RULES.md).
- **A notice that saved projects could not be read and were skipped.** A saved project has missing or invalid fields. Recreate it in the wizard.

## Graph

- **Blank or stuck graph.** Reload the window. If it stays blank, run **Developer: Open Webview Developer Tools** and include the console error in a bug report.
- **"Render limit reached".** Narrow the filters, or raise `dataLineageViz.renderLimit` (default 750, maximum 1500). Loaded objects stay searchable. A selection above `dataLineageViz.maxNodes` (default 2,000, maximum 5,000) is refused at import.

## AI model endpoints

- **A model entry is not offered.** An entry with `apiType` `vscode-lm` is invalid: delete it, the chat lists VS Code's models itself. The warning names the entry in `dataLineageViz.ai.models` and what is wrong with it: an `https` URL (or `http` on `127.0.0.1`, `localhost` or `[::1]`), an `apiType` of `chat-completions` or `responses`, and token limits are required. Keys never belong in an entry.
- **No model in the chat on a fresh install.** With `ai.models` empty, the chat lists the models VS Code provides; with none installed it shows **Add model**.
- **A model is missing from the model picker.** Internal VS Code utility/dictation models (`copilot-utility*`, `copilot-dictation*`, `*-luna`) and the Copilot CLI agent host's models are not offered: utility models are restricted to VS Code core, and VS Code refuses direct requests to agent-host models. A Copilot subscription model whose reported input window is below 32,000 tokens is also hidden; your own BYOK models and `ai.models` entries are never hidden. A model that reports a window of 0 stays offered, and the extension assumes 131,072 tokens for it. Pick a named chat model with a larger window.
- **"Message exceeds token limit" (or another provider error about the input size).** The model is too small for this question: the request was over its input window. The extension sends the full request and never shortens it to fit the model's window; the provider's error is passed through (secrets redacted). Pick a model with a larger window.
- **Switching between Copilot (`vscode.lm`) and your own API key.** Set `dataLineageViz.ai.provider` to `"vscode-lm"` (default) to use VS Code language models, or to `"api-key"` to use only your configured OpenAI-compatible endpoints in `dataLineageViz.ai.models` with keys in VS Code secret storage. The footer at the bottom of the chat pane confirms the active mode.
- **"No API key is stored".** Run **Data Lineage: Update AI Model Key** and pick the entry.
- **A Responses API endpoint rejects a forced tool call.** Set `forcedToolChoice` to `false` on that entry; the extension then sends `auto`. Chat Completions entries always send `auto`, so the setting does not apply to them.

## Table statistics

- Statistics need a live database, not a `.dacpac`. See [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md).
- On SQL Server 2016 or 2017, set `dataLineageViz.tableStatistics.useApproxDistinct` to `false`.

## Bug reports

Run **Data Lineage: Copy Debug Info** and add the relevant lines from the Output channel. Remove server, schema and object names you do not want to share. Do not attach customer `.dacpac` files. Open an [issue](https://github.com/ChrisDevRepo/vscode_data_lineage/issues).
