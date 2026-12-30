# AI Prompting And Templates

The AI writes its answers from instructions stored in a YAML file,
[`assets/aiOutputTemplates.yaml`](../assets/aiOutputTemplates.yaml). This
document explains how to create a copy of that file, what can be changed in it
and what happens to a copy after an upgrade.

The template controls the wording the model is asked to follow. The steps,
the tools the model can call and the structure of the final document are set by
the runtime. The model's reading of the SQL is best-effort and can be
incomplete or wrong.

## Editing the file

Each report key is a block with two editable fields:

| Field | Use |
| --- | --- |
| `instruction` | Text sent to the model for that key. A value replaces the built-in text of the key; it does not add to it. |
| `sections` | Only on `business_capture` and `technical_capture`. The ordered bold labels the recipe writes (see [Section labels](#section-labels)). |

`stages` and `example` are labels and samples for the reader. They are not
read, so editing them changes nothing and raises no warning. A key that is
missing from the file keeps its built-in text, so the file can hold only the
keys being changed. A key with a bare string instead of an `instruction` block
is skipped with a log line and keeps its built-in text; the other keys still load.

Keys by step:

| Step | Keys |
| --- | --- |
| First reply, no exploration | `discovery_chat` |
| Analysis of each object | `business_capture`, `technical_capture`, `shared_capture`, `structural_callouts`, `column_trace_capture` |
| Final document | `summary`, `title`, `intro`, `closing`, `highlights`, `notes`, `general`, `loading_pattern` |

### Reading the preview

Object traces and column traces use the same report format. The headline names the finding, and the opening paragraph answers the question. Named stages take the reader from the source to the result. A business stage explains who or what changes and under which conditions. A technical stage identifies the operation, row grain and deciding predicate. Each stage places a formula or a short SQL excerpt beside the claim it supports. A comparison can use a table, and a material warning appears alongside the step it affects.

At each hop, the app asks the model to capture the finding, its conditions and consequences, and the supporting SQL or formula. The final report groups those findings by stage. It can reuse a captured SQL fence by ID so the app inserts the original excerpt. Captured display formulas are grouped by their originating node and appear in the section linked to that node.

A column trace also has an expandable **Column evidence** table directly after the introduction. The app builds its rows from validated column links. The report's written stages explain how those inputs affect the result. The app supplies section numbers and object links in both kinds of trace.

Edit the built-in report format through `title`, `intro`, `general` and `closing`. The stage grouping, depth and ordering instructions are listed under [Definitions by place](#definitions-by-place). An existing version-4 file continues to supply the keys it overrides. Remove an overridden key from the file to inherit the current default.

### Asking about the origin of a measure

A reader should be able to follow an object trace from each relevant source to the result. In a column trace, the Column Chain supplies the individual mappings. Use the same editorial structure and give the prose a different job in each mode. For example, adapt one of these questions to your database.

**Object trace**

> Where does the invoiced amount come from? Name the sources of quantity and price, explain what each contributes and where they meet, then show how the final amount is calculated. Give each decisive transformation a heading that states the finding. Group supporting views with the transformation they serve.

**Column trace**

> Trace the invoiced amount to its inputs. Explain the calculations and the conditions that change the amount or decide which invoices qualify. Keep the formula and its decisive SQL beside the finding. Use the Column Chain for ordinary copies and renames.

For a Business and Technical report, ask the writer to connect each business effect to its SQL mechanism. One short excerpt can support both. A chain of intermediate values at the same grain can fit in a small table; a change from order-line amounts to invoice totals is usually easier to follow in successive steps.

### When each key is used


- `business_capture` and `technical_capture` apply to each visited view,
  procedure or function, according to whether the question is business,
  technical or both. Tables and external tables are never visited as hops in
  exploration; views, procedures and functions are visited even if their SQL
  body is unreadable.
- `column_trace_capture` applies only to a column trace.
- `loading_pattern` applies only to technical or combined answers.
- The `closing` instruction is not sent when fewer than three detail slots (captured analyses) exist.
- The final document may rephrase or drop a sentence captured per object.
  Wording that must appear in the report belongs in a final-document key.

### What can be changed

The wording of every `instruction`, the `sections` label lists, and a
definition's `text` are editable. The runtime builds the title markup,
section headings, numbering, graph badges, object links and the column chain
of a column trace itself; an instruction that asks for a different structure
does not change them.

| Part | What it holds |
| --- | --- |
| report | The `instruction` keys in this file: what the answer writes at each step. |
| definitions | The descriptions of two column-trace fields and the wording for chat replies, discovery summaries, capture recipes and final reports. Edit a key's `text`. Its `scope` is a label only: `shared` (any answer) or `ct` (column trace). Editing it changes nothing. |
| protocol | Routing, tool choice, the JSON message, rejection and repair. Those stay in code and are not in this file. |

To customize wording under `definitions`, copy the entry from the built-in
file and edit its `text`. For example, `completed_chat_format` controls the
formatting guidance for chat after an exploration. Definitions omitted from
your overlay inherit the built-in text. [Definitions by place](#definitions-by-place) lists what each one is for.

If a report `instruction` or definition `text` is empty or contains only
whitespace, the release writes a log line and keeps the built-in value. Make each
instruction self-contained so it can be used without neighboring templates.

### Definitions by place

Some texts are only part of a sentence or list: the release adds the words before or
after them. The comment above the entry in the file says so.

| Place | Key | Purpose |
| --- | --- | --- |
| Chat replies, analysis steps and final report | `general_system_role` | Who the assistant is. |
| | `general_lineage_format` | How lineage is written. |
| Replies to a message (not object analysis or final report) | `general_data_request_decline` | Refusal of a request for query results; completes a sentence. |
| Before the first reply | `entry_detection_guidance` | How a message is sorted into a route; the routes are fixed. |
| First reply | `discovery_unrelated_question` | A question about no database object. |
| Reply after a finished analysis | `completed_chat_format` | Formatting of the chat text. |
| Follow-up edits | `completed_report_depth` | Detail kept when a finished report is edited. |
| Analysis of each object | `evidence_grounding` | What may be claimed from the SQL, and what the app never provides. |
| | `capture_recipe` | How notes, formulas and warnings are written. |
| | `passthrough_capture` | A question that reaches an object through another one; completes a sentence. |
| | `passthrough_ct_grounding` | The same, in a column trace; follows the text above. |
| Column trace, analysis | `column_trace_procedure_inputs` | How the value written to a column of a procedure is read. |
| | `column_trace_incoming_tasks` | Opening line before `column_trace_narrow_outputs` when the object is not a procedure. |
| | `column_trace_narrow_outputs` | Only the traced columns and written columns that supply them are recorded as outputs. |
| | `column_trace_open_outputs` | Any output an incoming column supplies or has an impact on is recorded. |
| | `column_trace_continuation` | Introduces the open questions of an earlier object; the release adds the list. |
| | `column_transform_classes` | What each of the five column tags means. |
| | `upstream_column_kinds` | Which source columns are listed. |
| Memo of the first answer (shown in the full plan) | `discovery_summary_system` | How the memo is written. |
| | `discovery_summary_shape` | Length and form of the memo. |
| | `discovery_summary_content` | What the memo contains. |
| Final report | `synthesis_section_grouping` | How sections are grouped. |
| | `synthesis_report_depth` | Detail each section keeps. |
| | `synthesis_report_sql_reference` | Which quoted SQL blocks the report keeps. |
| | `synthesis_captured_sql_reuse` | How a captured SQL block is reused. |
| | `synthesis_preserve_warnings` | Captured warnings are kept, none added. |
| | `synthesis_resolve_gaps` | A gap settled by another object is dropped. |
| | `synthesis_keep_distinct_angles` | A fact is stated once for business and technical. |
| | `synthesis_markdown` | Markdown, formulas and SQL fences. |
| | `synthesis_outside_scope_notes` | Notes on objects outside the filter. |
| | `synthesis_evidence_order` | Length and order of the sections. |
| | `synthesis_kept_node_facts` | Introduces the objects without an analysis of their own; the release adds the list. |
| | `calculation_grounding` | When a calculation may be explained. |
| | `presentation_section_headings` | No headings inside a section (also in follow-up edits). |
| Final report, column trace | `column_trace_details` | How calculations are explained instead of a mapping table; completes a sentence. |
| | `synthesis_ct_non_value_nodes` | How briefly an object with only indirect columns is treated. |

### Example

Guidance for a junior DBA. The file keeps the scaffolded `schemaVersion` and
changes only the keys that carry the guidance.

```yaml
schemaVersion: 4
discovery_chat:
  instruction: "Write for a junior DBA: define each technical term the first time it appears."
business_capture:
  instruction: "For each object, add one sentence a junior DBA can act on."
closing:
  instruction: "End with a short list titled 'Tips for junior DBAs' with two practical tips drawn from this lineage."
```

### Section labels

`business_capture` and `technical_capture` take an optional `sections` list:
the ordered bold labels the recipe writes. In the final document the `general`
instruction names the labels of the active angle (business, technical, or both)
through the `{{sections}}` placeholder. A `sections` list replaces the built-in
list of its recipe, so copy the built-in list and insert the new label:

```yaml
technical_capture:
  sections: [Purpose, Rules and branches, Grain, Steps, Loading, Error handling, Operational checks, Gaps]
  instruction: "... 6. Error handling: ... 7. Operational checks: rerun safety and locks."
```

A `general` instruction that lists labels in its own text and has no
`{{sections}}` placeholder is sent as written. A `sections` value that is not a
non-empty list of labels is invalid. The built-in list remains in effect.

## Template version

A custom file is used only when its `schemaVersion` equals the version the
installed release expects (currently 4). With another version or none, or when the
file cannot be read or is not valid YAML, the release shows a warning and uses
the built-in templates; nothing is merged. Generate a new file and adjust it, as
described [below](#in-vs-code).

## What is sent to the model

The [model selected in chat](FEATURES.md#ai-chat-panel) receives the following data for a request.

- the user's prompt, recent user and assistant messages and recent discovery tool results, within the session limits;
- the lineage metadata and SQL definitions returned by the read tools run on
  the loaded model.

The AI runtime does not connect to a database or run SQL. See [Architecture](ARCHITECTURE.md#history-privacy-and-no-egress-boundary) for the data flow.

## In VS Code

1. Run **Data Lineage: Create AI Output Templates** from the Command Palette.
   This copies the built-in file to `aiOutputTemplates.yaml` in the first
   workspace folder. If that file already exists and differs from the built-in one, it is
   first renamed to `aiOutputTemplates.yaml.<YYYYMMDD-HHmmss>.bak`.
2. Set `dataLineageViz.ai.outputTemplateFile` to the file path (absolute, or
   relative to the first workspace folder).
3. Adjust the file, save it and reload the window, also when the setting already
   pointed to this path. The file is read only when the extension starts and when the
   setting changes.

An empty setting uses the built-in templates. In a workspace that is not
trusted, a workspace-level value of the setting is ignored until the workspace
is trusted.

The **Data Lineage Viz** Output channel lists skipped labels and keys.
