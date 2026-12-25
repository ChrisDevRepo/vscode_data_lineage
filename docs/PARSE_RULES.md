# Custom Parse Rules

The extension reads the dependencies of SQL bodies itself; no setup is needed. A parse rule of your own states what the SQL alone cannot say, such as a table that a procedure names in a string, or lineage that your team writes into comments. A rule adds its links to those of the parser, or runs instead of it. Rules run on views, functions and stored procedures; a table has no SQL body.

The shipped file, [`assets/defaultParseRules.yaml`](../assets/defaultParseRules.yaml), holds commented examples and no active rule. This document is the reference for writing your own; see [In VS Code](#in-vs-code) to use it.

## Rule fields

Each entry in `rules:` has these fields. Any other key is a mistake.

| Field | Default | Effect |
|-------|---------|--------|
| `name` | required | Names the rule in the log and in warnings. |
| `objects` | required | List of regular expressions on `schema.object`, without brackets. One of them must match the whole name; upper and lower case count only in a case-sensitive database. The rule runs on the matching objects only. |
| `source` | none | One regular expression: what the object reads. |
| `target` | none | One regular expression: what the object writes. A procedure of the model that it names is called. A rule needs `source`, `target` or both. |
| `replace` | `false` | `false`: the links of the rule are added. `true`: the rule runs instead of the built-in reader for the object, and the dependencies the database reports for the object are dropped. |
| `verify` | `true` | `true`: a name that is not in the model gets no link and is listed on the object as not in the loaded model. `false`: the name is accepted unchecked and drawn. |

`source` and `target` take any valid JavaScript regular expression. An expression with `\p{..}` or `\P{..}`, in `objects` too, is read with the flag `u`: `\p{L}` is a letter of any language (a digit is `\p{Nd}`), and what that flag refuses, such as `\"`, `\@` or `\-` outside `[..]`, makes the rule faulty. No comment word or format is built in: the words in an expression are your own. Write expressions in single quotes, so that a backslash stays a backslash.

- An expression searches the SQL as it is written, comments and strings included. It ignores case and finds all matches.
- A period stops at the line end; use `[\s\S]` for text over several lines. `^` and `$` stand for the start and the end of the whole SQL.
- With a capture group, group 1 is the matched text, else the whole match.
- Every `schema.name` or `database.schema.name` in the matched text is a name, with or without brackets, written without blanks around its periods. Several may stand in one match.
- A word without a schema gives no link. System objects, temp tables and variables give none either.

A name of the own database links the local object, a name of another database an external node.

### Example: add lineage from comments

A team writes the lineage of its loader procedures in comments of its own format, because the procedures build their statements as strings:

```sql
CREATE PROCEDURE etl.LoadOrders AS
-- reads: stage.Orders, stage.OrderLines
-- writes: dbo.Orders
EXEC etl.RunTemplate 'orders';
```

```yaml
rules:
  - name: lineage_comments
    objects: ['etl\.Load.*']
    source: '-- reads:(.*)'
    target: '-- writes:(.*)'
```

`etl.LoadOrders` now reads `stage.Orders` and `stage.OrderLines` and writes `dbo.Orders`. The built-in reader adds its own link, the call of `etl.RunTemplate`.

### Example: a table that is not in the model

A procedure is fed by a table of another system, which the database does not have:

```sql
CREATE PROCEDURE stage.LoadCustomers AS
-- loads from: erp.Customers
INSERT INTO stage.Customers (Id) SELECT Id FROM stage.CustomerFile;
```

```yaml
rules:
  - name: feeding_system
    objects: ['stage\.Load.*']
    source: '-- loads from:(.*)'
    verify: false
```

The graph shows `erp.Customers` as a node of its own kind, **Not verified: from rule, not in the loaded model**, read by `stage.LoadCustomers`.

A node of this kind has no columns and no SQL, a column trace ends there, table statistics skip it, and the switch for external references does not hide it. `verify` decides about unknown names only: a name in the model is a normal link, and a name of another database is an external node of that database. An object in a schema you did not load is not unknown.

### Several rules on one object

Their links are joined, each name under the `verify` of its own rule; a name that one rule accepts unchecked is drawn. When one of them has `replace: true`, the built-in reader does not run for the object.

### A rule that finds nothing

With `replace: false` nothing changes. With `replace: true` the object has no links from its SQL: the built-in reader does not run, so the files and URLs it would read and its warnings for dynamic SQL or a cursor are gone too. The [log](#check-the-parser-log) names the rule and the object.

### A faulty rule

A rule with a missing, unknown or wrong field, or with an expression that does not compile, is left out. One warning names each such rule and the reason; the other rules load. A file that cannot be read, or has no `rules` list, gives a warning and no rule applies.

## What the extension reads

Temp tables (`#local`, `##global`), table variables (`@name`), CTE names,
and unqualified names are not lineage nodes. Flow through a shared global
temp table therefore does not connect procedures in the graph.

An object link says that one object reads, writes or calls another. A column trace follows single
columns through the SQL of the linked objects. `.dacpac` or DMV metadata may add a link that the
SQL body does not give.

| Group | SQL or source | What you see |
|---|---|---|
| Object link and column trace | `SELECT`, `INSERT`, `UPDATE`, `MERGE`, `SELECT INTO`, `OUTPUT INTO`, CTAS, CETAS | read and write links |
| Object link and column trace | `DELETE` | a delete link; it supplies no column value. `DELETE FROM` also reads the table |
| Object link and column trace | Temp tables and table variables | no objects; a calculation through them is followed inside one procedure only |
| Object link and column trace | Cursor | links may be incomplete; the object shows a warning |
| Object link and column trace | `INSERT`, `UPDATE` or `MERGE` through a CTE or subquery that joins tables, when the inner `SELECT` gives the first written column without a table prefix (`SELECT *`, `SELECT a`, and also `t.*`, as in `SELECT t.*, s.v AS nv ... UPDATE c SET col = nv`) or with an alias in quotes (`t.a 'x'`), a column list renames it, the join sits behind a second CTE or subquery, or a table in it takes a hint without `WITH` (`dbo.T1 (NOLOCK) t`) | the tables are read; the write link can be missing |
| Object link only | `EXEC schema.proc` or `EXEC db.schema.proc` | a call link; a column trace does not follow it |
| Object link only | `TRUNCATE TABLE` | a delete link; a column trace does not follow it |
| Object link only | `OPENROWSET(BULK ...)`, `COPY INTO`, `BULK INSERT` | a file node; a column trace ends there |
| Object link only | Three- and four-part names of another database | an external node; a column trace ends there. The own database is the connected one, or the [database name of the `.dacpac`](#database-name-of-a-dacpac); a three-part name with it, or with `[$(DatabaseName)]`, links the local object. A database import that lists such a table with its database name also keeps its read link beside an `UPDATE`, `DELETE` or `MERGE` |
| Not read | A name without its schema, `db..T` | no link from the SQL: the schema would be a guess |
| Not read | Objects of the system databases `master`, `model`, `msdb` and `tempdb` in a three- or four-part name, a staging table in `tempdb` included, and of the schemas `sys` and `INFORMATION_SCHEMA`. A two-part name with the schema `sys` or `INFORMATION_SCHEMA` is taken for a system object, unless a case-sensitive database lists it as a user object. So is one with the schema `master`, `msdb` or `tempdb`, unless the database lists it as a dependency | no node and no link |
| Not read | The table in `OPENXML(...) WITH table` | no link: the table only lends its columns and supplies no rows |
| Not read | Other DDL, such as `ALTER TABLE ... SWITCH`, Synapse `RENAME OBJECT` or `DROP` | no link from the SQL |
| Not read | `CHECK` or `DEFAULT` constraint of a table | a function it calls gets no link |
| Not read | Dynamic SQL (`EXEC(@sql)`, `EXEC @proc`, `sp_executesql`, `OPENQUERY` text) | a name that stands only in a string gives no link; `EXEC` and `sp_executesql` show a warning. An `INSERT`, `UPDATE`, `MERGE`, `DELETE` or `TRUNCATE` that one string states counts like one of the body for a table that the body changes itself or that the database lists, named without a database in the string; a name without a schema counts as `dbo`. A file path in double quotes behind `BULK INSERT`, `COPY INTO` or `OPENROWSET(BULK` in such a string still gives a file node |
| Not read | The table behind `OPENDATASOURCE(...)`, and the target of `WRITETEXT`, `UPDATETEXT` or `CREATE REMOTE TABLE` | no link for that name |
| Not read | Triggers, synonyms, sequences, user-defined types | not loaded; a synonym or sequence gives no link and can be listed as not in the loaded model |
| Not read | `EXEC uspA`, `FROM T` | no link from the SQL; only schema-qualified names resolve; `.dacpac` metadata can add the link, and both links of a table the body changes and reads; a plain `DELETE FROM T` shows the change only |
| Not read | Procedure without a readable definition (`WITH ENCRYPTION`, no `VIEW DEFINITION`) | a node with a warning and no links of its own, except to the objects the database lists for it with a database name |

### Database name of a DACPAC

The database name is the `<Name>` in `DacMetadata.xml` inside the `.dacpac`. The file name is not used.

| SQL in the package of database `Sales` | Link |
|---|---|
| `Sales.dbo.Orders`, `[$(DatabaseName)].dbo.Orders` | the local table |
| `Archive.dbo.Orders` | an external node, also when the package holds a table `dbo.Orders` |
| `Sales.dbo.Gone`, when the package holds no object `dbo.Gone` | an external node, as written |

A live database import knows the connected database: a three-part name with it that is no loaded object gives no node and no link.

SqlPackage writes the database name there when it extracts a database. A SQL project writes its project name unless `DacApplicationName` is set: set it to the database name when the two differ, else a name with the real database name is drawn as another database.

A package without a readable name still loads, with a warning. A three-part name then links the local object of the same schema and name, if there is one.

## How to verify a rule change

Check both ends of each affected edge against the SQL. A read points from the source to the procedure. A write points from the procedure to the target. The [parser log](#check-the-parser-log) names what each rule found.

## Customisation guidance

- Narrow `objects` to the objects that need the rule.
- Avoid nested repetition such as `(\w+\s*)+=`: it can block the load.

## Files from earlier releases

Earlier releases had other fields, such as `category`, `pattern`, `flags` and `priority`, and own rules for file paths and URLs (`external_ref`). That format is no longer read: each such rule is left out, and the warning shows the fields a rule has now. Rewrite a rule of your own with `objects` and `source` or `target`; delete a copy of a former built-in rule. The built-in reader reads file paths and URLs.

## Reference

- Shipped file: [`assets/defaultParseRules.yaml`](../assets/defaultParseRules.yaml)
- Microsoft T-SQL reference: <https://learn.microsoft.com/sql/t-sql/language-reference>

## In VS Code

1. Command Palette → **Data Lineage: Create Parse Rules** copies the shipped file to `parseRules.yaml` in the workspace root. An existing file that differs is first renamed to `parseRules.yaml.<YYYYMMDD-HHmmss>.bak`.
2. Set `dataLineageViz.parseRulesFile` to that path (search "dataLineageViz" in VS Code Settings). A relative path is resolved against the first workspace folder and saved back as an absolute path.
3. Replace `rules: []` with your rules.
4. Reload the window after editing the file. Rules are read at activation and when the setting changes. Then reload the data source and review the resulting dependency edges against the affected SQL.

### Check the parser log

1. Open the VS Code Output panel → select **Data Lineage Viz**.
2. Set the channel log level to **Debug** (gear icon → Set Log Level → Debug).
3. Reload the window after editing the rules, then load the model again.
4. Review these lines:
   - `Applied parse rules` (Info): how many rules loaded, from which file, and how many were left out;
   - `Parse rule <name>` on load (Debug): `replace`, `verify` and the number of `objects` entries;
   - `Parse rule <name> on <schema.object>` for each view, function or procedure the rule runs on (Debug): `replaced` or `added`, the names found as `source` and `target`, those not in the model and those without schema;
   - the same line ending in `found nothing` when the rule matches no name there.
