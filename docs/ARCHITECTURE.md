# Architecture

The importer builds an object-level lineage graph from a DACPAC or a live database. The workbench displays that graph. Optional AI tools read the loaded model.

See the [developer guide](DEVELOPER_GUIDE.md) for build and ingestion details and [AI prompting and templates](AI_PROMPTS.md) for customization.

## Architectural boundaries

- The LangChain model port supports host-managed models and configured endpoints. Named providers (`azure`, `openai`, `anthropic`) use `ChatOpenAI` with the Responses API (Azure v1) or `ChatAnthropic`. Other OpenAI-compatible entries use Chat Completions or Responses. Each entry's `requestBody` is sent as written, except keys the extension fills itself, which are dropped, and names that look like credentials, which are refused.
- Structured output uses LangChain's `withStructuredOutput`. Named providers use native JSON Schema. Generic OpenAI-compatible entries use function calling and can set `forcedToolChoice` for structured output and required tool calls.
- `LoadedWorkbench` (`src/components/LoadedWorkbench.tsx`) takes a `HostTransport` and a validated model.
  Its dock (`src/components/ChatDock.tsx`) shows short tabs on the right edge of the graph: chat, the AI
  report and a pane of the host (`hostPane`: name, content and open state). With `chatEnabled` false
  the chat tab stays and its pane shows `chatUnavailableReason`; without `chatEnabled` there is no
  chat tab. `src/ui/paneLayout.ts` alone decides which panes are open and how large they are.
  A host answers the detail panel's `table-stats-request` with
  `answerTableStats` (`src/bridge/tableStats.ts`), which resolves targets from the loaded model and applies the settings and reply rules
  around the host's own profiling. `HostTransport.actions` advertises detail, external-link,
  settings and reload capabilities.
- AI code works on the loaded lineage model. It can read object and SQL
  definitions. It cannot connect to a database, run SQL, start an import, or
  start table statistics.
- Model tools go through one local registry; the chat panel serves them by stage
  (`toolPolicy.ts`).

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

- **Ingestion and parser.** Reads a DACPAC or runs catalog queries, reads SQL
  bodies with the built-in reader, applies a user's own parse rules, and builds
  one directed object graph.
- **Graph view.** Search, tracing, path finding and graph analysis work independently of AI. Detail Search uses local columns and SQL bodies or an optional host-supplied SQL-body search. Hosts can also provide table statistics.
- **AI.** An optional helper on top of the loaded graph.

## Optional AI

```mermaid
flowchart LR
    Q([User request]) --> D[Discovery]
    D -->|direct answer| END(((End)))
    D -->|over budget, /trace or follow-up| G[/Approval/]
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
| Database import | Built-in read-only catalog (DMV) queries, listed in [`DMV_QUERIES.md`](DMV_QUERIES.md); a custom DMV file is validated as read-only `sys.*` catalog SQL first | When an import starts |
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
- For entries in `dataLineageViz.ai.models`, the adapter stores API keys in VS Code secret storage, bound to each entry's ID, provider and endpoint URL.
- During [model setup](FEATURES.md), the wizard can request model lists from
  OpenAI or Anthropic. It sends a short, fixed test prompt to the candidate
  endpoint before saving the entry.
- Microsoft Entra sign-in for database connections goes through VS Code.
  Listing directories for database connections also calls Azure Resource Manager ([`SECURITY.md`](../SECURITY.md#connections)).
- With AI on, in `vscode-lm` mode and with Copilot models, the extension downloads one public
  Microsoft file at most once per window, after Copilot models first load, `https://main.vscode-cdn.net/extensions/chat.json`, for the
  Copilot models that belong under **Other Models**. The request carries no user data. The last list
  is saved and used until the download is done.
- The extension has no telemetry and makes no other network calls. LangChain's
  `langsmith` dependency is replaced by an inert local stub and tracing flags
  are rejected.
- AI trace logging writes to the workspace when enabled. State dumps open in an unsaved editor.
  See [`SECURITY.md`](../SECURITY.md).
