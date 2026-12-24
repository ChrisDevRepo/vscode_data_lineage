# Custom Parse Rules

Dependencies in SQL bodies are extracted by regex rules defined in [`assets/defaultParseRules.yaml`](../assets/defaultParseRules.yaml). Stored procedures use them for source, target, execution and `external_ref` direction; for views and functions only `source` and `external_ref` rules are used. Tables have no SQL body. This document is the reference for editing or extending that YAML.

## Setup

The parser uses the bundled rules by default. See the instructions for [local files](#in-vs-code).

## Rule schema

Each entry in `rules:` carries:

| Field | Required | Purpose |
|-------|----------|---------|
| `name` | ✓ | Rule identifier; appears in the debug log. |
| `enabled` |  | Set `false` to skip the rule; defaults to enabled. |
| `priority` | ✓ | Lower runs first. Choose custom priorities after the shipped rules listed in the built-in YAML. |
| `category` | ✓ | One of `preprocessing` \| `source` \| `target` \| `exec` \| `external_ref`. Drives edge direction. |
| `pattern` | ✓ | JavaScript regex that must not match an empty string. Capture group 1 identifies the object or external path. External rules can name group 1 `sqlLiterals` and capture the complete quoted literals, including delimiters, to decode doubled quotes and extract each path in a list. Existing unnamed path captures still split at quote-comma-quote separators. |
| `flags` | ✓ | Regex flags; **must include `g`**. `gi` is the usual choice. |
| `description` |  | Free-text note; the parser does not use it. |
| `replacement` | preprocessing only | Replacement string applied by a custom preprocessing pass. The built-in `clean_sql` entry documents the built-in cleansing pipeline; editing it has no effect. |
| `kind` | ✓ for `external_ref` | Non-empty label (e.g. `openrowset`, `copy_from`, `bulk_from`); a rule without it is skipped. |

Categories drive edge direction:

- `source` — adds an inbound edge (referenced object → focus SP).
- `target` — adds an outbound edge (focus SP → referenced object).
- `exec` — adds an outbound execution edge (`EXEC SomeProc`).
- `external_ref` — captures non-catalog references (file paths, URLs); rendered as virtual external-ref nodes when `dataLineageViz.externalRefs.enabled = true`.
- `preprocessing` — applied after the built-in cleansing passes and before extraction; not an extractor.

## Built-in coverage

The shipped rules cover common `FROM` / `JOIN` / `APPLY` sources, DML and
CTAS-style targets, procedure calls, and file references from `OPENROWSET`,
`COPY INTO` (column list, bracketed names, several source URLs), and `BULK INSERT`, with the T-SQL `N'...'` literal prefix. Read
[`assets/defaultParseRules.yaml`](../assets/defaultParseRules.yaml) for the
current names and regex bodies.

Temp tables (`#local`, `##global`), table variables (`@name`), CTE names,
and unqualified captures are not lineage nodes. Flow through a shared global
temp table therefore does not connect procedures in the graph.

### What is read

An object link says that one object reads, writes or calls another. A column trace follows single
columns through the SQL of the linked objects. `.dacpac` or DMV metadata may add a link that the
SQL body does not give.

| Group | SQL or source | What you see |
|---|---|---|
| Object link and column trace | `SELECT`, `INSERT`, `UPDATE`, `MERGE`, `SELECT INTO`, `OUTPUT INTO`, CTAS, CETAS | read and write links |
| Object link and column trace | `DELETE` | a delete link; it supplies no column value. `DELETE FROM` also reads the table |
| Object link and column trace | Temp tables and table variables | no objects; a calculation through them is followed inside one procedure only |
| Object link and column trace | Cursor | links may be incomplete; the object shows a warning |
| Object link and column trace | `INSERT`, `UPDATE`, `DELETE` or `MERGE` through a CTE that joins several tables or uses `APPLY`, or through the alias of an `APPLY` subquery | the tables are read; the write link can be missing |
| Object link only | `EXEC schema.proc` or `EXEC db.schema.proc` | a call link; a column trace does not follow it |
| Object link only | `TRUNCATE TABLE` | a delete link; a column trace does not follow it |
| Object link only | `OPENROWSET(BULK ...)`, `COPY INTO`, `BULK INSERT` | a file node; a column trace ends there |
| Object link only | Three- and four-part names of another database | an external node; a column trace ends there |
| Not read | Objects of the system databases `master`, `model`, `msdb` and `tempdb`, a staging table in `tempdb` included, and of the schemas `sys` and `INFORMATION_SCHEMA`. A two-part name whose schema has one of these names is taken for a system object, unless the catalog lists it as a dependency or compares names case-sensitively | no node and no link |
| Not read | Other DDL, such as `ALTER TABLE ... SWITCH`, Synapse `RENAME OBJECT` or `DROP` | no link from the SQL |
| Not read | `CHECK` or `DEFAULT` constraint of a table | a function it calls gets no link |
| Not read | Dynamic SQL (`EXEC(@sql)`, `EXEC @proc`, `sp_executesql`, `OPENQUERY` text) | names inside are not read; `EXEC` and `sp_executesql` show a warning |
| Not read | Triggers, synonyms, sequences, user-defined types | not loaded; a synonym or sequence gives no link and can be listed as not in the loaded model |
| Not read | `EXEC uspA`, `FROM T`, `db..T` | no link from the SQL; only schema-qualified names resolve; `.dacpac` metadata can add the link, and both links of a table the body changes and reads; a plain `DELETE FROM T` shows the change only |
| Not read | `FROM T` without schema when a CTE or cursor of the same procedure is named `T` | taken for the CTE or cursor in the whole procedure |
| Not read | Procedure without a readable definition (`WITH ENCRYPTION`, no `VIEW DEFINITION`) | a node with a warning and no links of its own |

## How to verify a rule change

Check both ends of each affected edge against the SQL. A read points from the source to the procedure. A write points from the procedure to the target.

## Customisation guidance

- Add new patterns rather than modifying built-ins. Rules run in `priority`
  order; place custom rules after the shipped priorities unless an earlier pass
  is intentional.
- Capture group 1 must be the object reference; use non-capturing groups (`(?:...)`) for the rest.
- Your file replaces the built-in rules: a rule missing from it does not run. Disabling or narrowing a `target` rule removes its write links; a table the catalog lists as a dependency of the procedure keeps its write link. `INTO` is matched by two rules (`extract_targets_dml`, `extract_select_into`). `DELETE` and `TRUNCATE` are found without a rule. Keep the names of built-in rules; some of them have code behind them.
- Avoid nested repetition such as `(\w+\s*)+=`: it can block the load.
- If a captured identifier does not resolve against the catalog, the parser
  omits the ordinary catalog edge; review unresolved references in the object details. `external_ref` captures are not looked up in the catalog.

## Reference

- Built-in YAML: [`assets/defaultParseRules.yaml`](../assets/defaultParseRules.yaml)
- Microsoft T-SQL reference: <https://learn.microsoft.com/sql/t-sql/language-reference>

## In VS Code

1. Command Palette → **Data Lineage: Create Parse Rules** copies the built-in YAML to `parseRules.yaml` in the workspace root. An existing file that differs is first renamed to `parseRules.yaml.<YYYYMMDD-HHmmss>.bak`.
2. Set `dataLineageViz.parseRulesFile` to that path (search "dataLineageViz" in VS Code Settings). A relative path is resolved against the first workspace folder and saved back as an absolute path.
3. Edit, add, or disable rules. The extension logs skipped invalid rules and shows a warning. It uses the built-in rules if the file is unreadable, structurally invalid or has no usable enabled rules, including when you disable every rule.
4. Reload the window after editing the file. Rules are read at activation and when the setting changes. Then reload the data source and review the resulting dependency edges against the affected SQL.

### Check the parser log

1. Open the VS Code Output panel → select **Data Lineage Viz**.
2. Set the channel log level to **Debug** (gear icon → Set Log Level → Debug).
3. Reload the window after editing the rules, then load the model again.
4. Review the `Parsed <schema.name>` entries for the affected object (logged for stored procedures with readable SQL and for views and functions when parsing adds references beyond catalog metadata) and compare the resolved
   dependencies with the expected SQL direction. `Unrelated:` lines list references that did not resolve to any catalog object.
