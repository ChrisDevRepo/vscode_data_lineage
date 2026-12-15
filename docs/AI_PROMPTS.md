# AI Prompting And Templates

The AI writes its answers from instructions stored in a YAML file,
[`assets/aiOutputTemplates.yaml`](../assets/aiOutputTemplates.yaml). This
document explains how to create a copy of that file, what can be changed in it
and how to keep a copy working after an upgrade.

The template controls the wording the model is asked to follow. The steps,
the tools the model can call and the structure of the final document are set by
the runtime. The model's reading of the SQL is best-effort and can be
incomplete or wrong.

## Creating the template file

Start from the bundled YAML. You can [create a local file](#in-vs-code) or [save a personal draft](#in-microsoft-fabric).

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
makes the overlay fail to load, and the built-in templates are used.

Keys by step:

| Step | Keys |
| --- | --- |
| First reply, no exploration | `discovery_chat` |
| Analysis of each object | `business_capture`, `technical_capture`, `shared_capture`, `structural_callouts`, `column_trace_capture` |
| Final document | `summary`, `title`, `intro`, `closing`, `highlights`, `notes`, `general`, `loading_pattern` |

Each key is used only at its own step:

- `business_capture` and `technical_capture` apply to each visited view,
  procedure or function, according to whether the question is business,
  technical or both. Tables and external tables are never visited as hops in
  exploration; views, procedures and functions are visited even if their SQL
  body is unreadable.
- `column_trace_capture` applies only to a column trace.
- `loading_pattern` applies only to technical or combined answers.
- `closing` is omitted for small results.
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
| definitions | Tool field descriptions and wording for chat replies, discovery summaries, capture recipes and final reports. Each key has a `scope` of `shared`, `bb`, or `ct`. `sides` is accepted as legacy metadata. The runtime fixes each class's direction. |
| protocol | Routing, tool choice, the JSON message, rejection and repair. Those stay in code and are not in this file. |

To customize wording under `definitions`, copy the entry from the built-in
file and edit its `text`. For example, `completed_chat_format` controls the
formatting guidance for chat after an exploration. Definitions omitted from
your overlay inherit the built-in text, including version 3 entries.

If a report `instruction` or definition `text` is empty or contains only
whitespace, the loader warns and keeps the built-in value. Make each
instruction self-contained so it can be used without neighboring templates.

### Example

Guidance for a junior DBA. The file keeps the scaffolded `schemaVersion` and
changes only the keys that carry the guidance.

```yaml
schemaVersion: 3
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

## Upgrading a custom overlay

A custom file is applied only when its `schemaVersion` equals the version the
installed release expects. The version changes only when a key or field is
retyped or a field is removed; adding or removing a key, or changing wording,
does not. A key the release no longer reads is skipped with a log line.
Use `schemaVersion: 3` and put shared grain guidance in `shared_capture`.

Keeping only the changed keys in the file lets the other keys follow the
built-in text of each release.

## What is sent to the model

The [model selected in chat](FEATURES.md#ai-chat-panel) receives the following data for a request.

- the user's prompt, recent user and assistant messages and recent discovery tool results, within the session limits;
- the lineage metadata and SQL definitions returned by the read tools run on
  the loaded model.

The AI runtime does not connect to a database or run SQL. See [Architecture](ARCHITECTURE.md#history-privacy-and-no-egress-boundary) for the data flow.

## In VS Code

1. Run **Data Lineage: Create AI Output Templates** from the Command Palette.
   This copies the built-in file to `aiOutputTemplates.yaml` in the first
   workspace folder. If the file already exists, it is opened instead.
2. Set `dataLineageViz.ai.outputTemplateFile` to the file path (absolute, or
   relative to the first workspace folder).
3. Reload the window after editing the file. The file is read when the
   extension starts and when the setting changes, not on each chat turn.

An empty setting uses the built-in templates. In a workspace that is not
trusted, a workspace-level value of the setting is ignored until the workspace
is trusted.

### Update a file after an upgrade

On a mismatch the extension shows a warning that names the expected version
and uses the built-in templates until the file is updated.

1. Run **Data Lineage: Create AI Output Templates** to get a fresh copy. If
   `aiOutputTemplates.yaml` already exists in the workspace folder, rename or
   move it first.
2. Re-apply your edits to the new file, comparing against the previous copy.
   The built-in wording may already cover what the edit was for.
3. Point `dataLineageViz.ai.outputTemplateFile` at the new file, reload the
   window and check that the warning no longer appears.

Check the **Data Lineage Viz** Output channel for warnings about skipped labels or keys.

## In Microsoft Fabric

1. Open **Settings → App files** and choose **Edit** beside **AI response template** (`aiOutputTemplates.yaml`).
2. Edit the YAML and select **Save draft**. The app checks the version and structure. An accepted draft applies to your next chat turn and persists for your account.
3. To restore the bundled template, reopen the editor and select **Reset to default**. Use **Download** first if you want to keep a copy.

If a saved draft is incompatible after an upgrade, chat uses the built-in template. Download your edits, reset the template and reapply the changes to the current file.
