# Architecture

The importer builds an object-level lineage graph from a DACPAC or a live database. The workbench displays that graph. Optional AI tools read the loaded model.

See the [developer guide](DEVELOPER_GUIDE.md) for build and ingestion details and [AI prompting and templates](AI_PROMPTS.md) for customization.

## Architectural boundaries

- The LangChain model port supports host-managed models and configured endpoints. Named providers (`azure`, `openai`, `anthropic`) use `ChatOpenAI` with the Responses API (Azure v1) or `ChatAnthropic` with the configured thinking level (`effort`). Other OpenAI-compatible entries use Chat Completions or Responses.
- Structured output uses LangChain's `withStructuredOutput`. Named providers use native JSON Schema. Generic OpenAI-compatible entries use function calling and can set `forcedToolChoice` for structured output and required tool calls.
- `LoadedWorkbench` (`src/components/App.tsx`) takes a `HostTransport` and a validated model.
  Its chat dock keeps a collapsed tab when the host supplies no chat (`chatEnabled` false,
  with `chatUnavailableReason` as the text its pane shows) and keeps the pane's open state while
  that workbench stays mounted. A host answers the detail panel's `table-stats-request` with
  `answerTableStats` (`src/bridge/tableStats.ts`), which applies the settings and reply rules
  around the host's own profiling.
- AI code works on the loaded lineage model. It can read object and SQL
  definitions. It cannot connect to a database, run SQL, start an import, or
  start table statistics.
- Model tools go through one local registry; the chat panel serves them by stage
  (`toolPolicy.ts`).
- The model reads the SQL and writes the column mappings, so results are its
  reading of the SQL, best-effort and not complete.

## Overview

```mermaid
flowchart LR
    DAC[DACPAC file] --> ING[Ingestion and SQL parsing]
    DB[(SQL database)] -->|catalog queries| ING
    ING --> MODEL[(Lineage graph)]
    MODEL --> VIEW[Graph view]
    MODEL -.->|read-only tools| AGENT["AI (optional)"]
    AGENT -.->|result graph| VIEW
```

- **Ingestion and parser.** Reads a DACPAC or runs catalog queries, parses SQL
  bodies with the YAML parse rules, and builds one directed object graph.
- **Graph view.** Search, tracing, path finding and graph analysis work without AI. Hosts can also provide table statistics.
- **AI.** An optional helper on top of the loaded graph.

## Optional AI

```mermaid
flowchart LR
    Q([User request]) --> D[Discovery]
    D -->|direct answer| END(((End)))
    D -->|over budget or deeper-analysis follow-up| G[/Approval/]
    G -->|refine| G
    G -->|cancel| END
    G -->|approve| A[Hop-by-hop exploration]
    A --> S[Written result] --> C[Completed result]
```

- **Discovery.** A question is first answered in chat from read tools over the
  loaded model; `/search` pins this path. A request above
  `dataLineageViz.ai.discoveryNodeCap` or `dataLineageViz.ai.discoveryTokenBudget`
  is offered as a deep analysis instead.
- **Approval.** `/trace`, the **Start deeper hop-by-hop
  analysis** follow-up or an over-budget request first shows the plan; no hop
  runs before approval. The plan must fit `dataLineageViz.ai.maxRounds` and
  `dataLineageViz.ai.maxTraceColumns`.
- **Hop-by-hop exploration.** One procedure, view or function is read per step.
  The model records findings and the engine decides which objects come
  next. Column mappings are the model's reading of the SQL, best-effort and not
  complete. What the plan shows: [`FEATURES.md`](FEATURES.md#ai-chat-panel).
- **Memory.** Findings are kept per chat session; a bookmark saved from a
  completed AI exploration keeps them for later questions.

## Database connection and data access

The host supplies the available sources and connection methods.

| Source | What runs | When |
|---|---|---|
| DACPAC | Local unzip and parse of `model.xml` | Opening the file; no connection |
| Database import | Built-in read-only catalog (DMV) queries, listed in [`DMV_QUERIES.md`](DMV_QUERIES.md); a custom DMV file runs as written | When an import starts |
| Table statistics | Row-count and aggregate `SELECT` queries ([`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md)) | When requested for one table, on its own connection |
| AI | Nothing against a database; its tools read the loaded model | Optional, per request |

## History, privacy, and no-egress boundary

- Conversation history is ordered user and assistant text, bounded by turn
  count, plus the latest accepted discovery tool results, bounded by count.
- Database operations use the connections the user selects. Chat sends the prompt,
  conversation history, object metadata and SQL returned by tools to the selected model through the host or a configured endpoint.

## In VS Code

The extension renders the graph in a webview. The built-in database driver opens one connection per operation. See [Connections](../SECURITY.md#connections) for sign-in and credential storage.

- The adapter lists models through the Language Model API. These models use function calling, have no `ai.models` entry and use credentials managed by VS Code or the provider extension. VS Code handles Copilot sign-in.
- For entries in `dataLineageViz.ai.models`, the adapter stores API keys in VS Code secret storage under each entry ID.
- During [model setup](FEATURES.md), the wizard can request model lists from
  OpenAI or Anthropic. It sends a short, fixed test prompt to the candidate
  endpoint before saving the entry.
- Microsoft Entra sign-in for database connections goes through VS Code.
  Listing directories for database connections also calls Azure Resource Manager ([`SECURITY.md`](../SECURITY.md#connections)).
- The extension has no telemetry and makes no other network calls. LangChain's
  `langsmith` dependency is replaced by an inert local stub and tracing flags
  are rejected.
- AI trace logging writes to the workspace when enabled. State dumps open in an unsaved editor.
  See [`SECURITY.md`](../SECURITY.md).

## In Microsoft Fabric

Choose a Workspace, Warehouse and schemas in the Warehouse wizard. A Function reads catalog metadata with the configured connection and uses the bundled importer and parser. The browser loads the saved graph. **Refresh metadata** imports the selected sources again, while **Refresh View** redraws the loaded graph.

The browser runs the chat tools against the loaded graph. Model requests go through a Function that holds the provider keys. The browser receives the model response without receiving the keys. See [AI settings and model access](FEATURES.md#in-microsoft-fabric).
