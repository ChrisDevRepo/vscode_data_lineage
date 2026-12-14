# Architecture

The extension builds an object-level lineage graph from a DACPAC file or a live
database and draws it in a webview. The optional AI works on the loaded graph
through read-only tools and a model from VS Code or one the user configures: Azure AI Foundry,
OpenAI, Anthropic or another OpenAI-compatible endpoint.

Build, ingestion, and host/webview details: [`DEVELOPER_GUIDE.md`](DEVELOPER_GUIDE.md).
Prompt and template behavior: [`AI_PROMPTS.md`](AI_PROMPTS.md).

## Architectural boundaries

- The AI uses three model lanes, each a LangChain chat model behind one model port: a VS Code language
  model (Language Model API; a live model the chat lists, never an `ai.models` entry), which needs no
  key; a named provider in `dataLineageViz.ai.models` (`azure`, `openai`, `anthropic`), spoken to through
  its own LangChain class (`ChatOpenAI` on the Responses API, for Azure on its v1 route, and `ChatAnthropic`) with
  the entry's thinking level (`effort`); and any other OpenAI-compatible endpoint (Chat Completions or
  Responses) whose entry settings go to the endpoint as written. A key is kept in VS Code secret
  storage under the entry id, never in settings, logs or the webview. Azure AI Foundry also
  accepts a Microsoft Entra credential. The VS Code host binds the account to the entry’s
  resource endpoint and deployment. The shared provider requests a token for each call.
  OpenAI also supports Sign in with ChatGPT and keeps its tokens in secret storage.
  Anthropic requires a key. VS Code owns Copilot sign-in. The core ships the API-key providers; the
  VS Code adapter registers the language-model lane and ChatGPT sign-in.
  Structured output goes through LangChain's `withStructuredOutput`. Named Azure, OpenAI and
  Anthropic use provider-native JSON Schema. VS Code and generic OpenAI-compatible entries use
  function calling. A generic entry can send a forced tool choice (for structured output and
  required tool calls) with `forcedToolChoice`.
- Another application can mount the shared workbench without the VS Code adapter:
  `LoadedWorkbench` (`src/components/App.tsx`) takes a `HostTransport` and a validated model.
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
- **Graph view.** A webview draws the graph. Search, tracing, path finding,
  graph analysis and table statistics work without AI.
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
  The model records findings and the extension decides which objects come
  next. Column mappings are the model's reading of the SQL, best-effort and not
  complete. What the plan shows: [`FEATURES.md`](FEATURES.md#ai-chat-panel).
- **Memory.** Findings are kept per chat session; a bookmark saved from a
  completed AI exploration keeps them for later questions.

## Database connection and data access

Live ingestion opens one connection per operation with the built-in driver.
Sign-in methods, credential storage and connection settings are in
[`SECURITY.md`](../SECURITY.md#connections).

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
  conversation history, object metadata and SQL returned by tools to the selected
  VS Code language model or configured endpoint.
- During [model setup](FEATURES.md), the wizard can request model lists from
  OpenAI or Anthropic. It sends a short, fixed test prompt to the candidate
  endpoint before saving the entry.
- Microsoft Entra sign-in for Azure AI Foundry and database connections goes through VS Code.
  Listing directories for database connections also calls Azure Resource Manager ([`SECURITY.md`](../SECURITY.md#connections)).
  Sign in with ChatGPT contacts `auth.openai.com`.
- The extension has no telemetry and makes no other network calls. LangChain's
  `langsmith` dependency is replaced by an inert local stub and tracing flags
  are rejected.
- AI trace logging writes to the workspace when enabled. State dumps open in an unsaved editor.
  See [`SECURITY.md`](../SECURITY.md).
