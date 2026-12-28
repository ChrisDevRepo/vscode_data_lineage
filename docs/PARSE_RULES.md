# SQL reading and your own parse rules

The extension reads the SQL of views, functions and stored procedures itself and draws who reads, writes or calls what. No setup is needed. When the SQL alone cannot say it, for example because a table name stands only in a string, you add a rule in a YAML file.

## How the SQL is read

1. **Remove** comments.
2. **Split** the text into words, names and strings.
3. **Normalize** names: `[dbo] . "Orders"` becomes `dbo.Orders`.
4. **Find statements**: words such as `SELECT`, `INSERT` or `DROP` start one and end the one before.
5. **Collect objects**: a table behind `FROM` or `JOIN` is read, one behind `INSERT INTO` or `UPDATE` is written, a procedure behind `EXEC` is called.
6. **Resolve** aliases and common table expressions to their tables.
7. **Look up** each name in the database. The dependencies that the database or the `.dacpac` lists are added.

## What the extension reads

| SQL | What you see |
|---|---|
| `SELECT`, `INSERT`, `UPDATE`, `MERGE`, `SELECT INTO`, `OUTPUT INTO`, `CREATE TABLE AS SELECT`, `CREATE EXTERNAL TABLE AS SELECT` | read and write links |
| `DELETE`, `TRUNCATE TABLE` | a delete link; `DELETE FROM schema.table` also counts as a read |
| `OUTPUT deleted.v INTO dbo.History` | a read of the changed table as well as the change and the history write. This also applies when an outer `INSERT ... SELECT` takes the old value from nested DML. Client results alone add no read |
| Synapse `EXPLAIN [WITH_RECOMMENDATIONS]` at a statement boundary | source reads only. The plan does not run the change |
| `EXEC schema.procedure` | a call link |
| `BULK INSERT`, `COPY INTO`, `OPENROWSET(BULK ...)` | a file node. Relative BULK paths use the storage location of `DATA_SOURCE` when available, otherwise its name. In Azure `adls://container@account.dfs.core.windows.net/path` and Blob URLs (including `abs://container@account.blob.core.windows.net/path`), the container distinguishes files |
| A name of another database or server | an external node |
| A name without a schema: `FROM T`, `EXEC p`, `FROM .T`, `FROM OwnDb..T` | a link when the whole database holds that name once, schemas you did not load included. Several objects of that name give a warning and no link, unless the `.dacpac` names the one meant |
| Cursor | links, with a warning that they may be incomplete |

A column trace follows single columns through the read and write links; it ends at calls, files and external nodes.

The old-row rule covers explicit `deleted` references sent to a persistent table. It follows
named fields or a wildcard through a nested DML result. In a direct single-assignment
`UPDATE`, `OUTPUT inserted.v INTO dbo.History`, or an outer `INSERT ... SELECT` that
takes `inserted.v` from that `UPDATE`, also counts as a read if the update
leaves `v` unchanged or uses its old value, as in `SET v = v + 1`. Replacing it with
a constant adds no read, and a `SET` that calls a method, such as `v.WRITE(..)`, is not checked. This check covers one output field. It does not trace
assignments through subqueries, temporary tables or table variables.
When the nested output includes a joined table's `alias.*`, its width is unknown.
Only an outer wildcard proves that the old values are included in that case.

### What is not read

| SQL | What you see |
|---|---|
| Dynamic SQL: `EXEC(@sql)`, `sp_executesql`, `EXEC @proc`, the text of `OPENQUERY` | a warning for `EXEC` and `sp_executesql`; nothing inside a string gives a link. Add the tables with a [rule](#write-a-rule) |
| Triggers, synonyms, sequences, user-defined types | not loaded |
| Temp tables, table variables | no node; a calculation is followed through them inside one procedure |
| System databases (`master`, `model`, `msdb`, `tempdb`) and the schemas `sys` and `INFORMATION_SCHEMA` | no node |
| `Other..T`, another database without its schema | no link |
| Statements that define, permit or keep: `ALTER TABLE` (also `SWITCH`, which moves rows), `CREATE INDEX`, `GRANT`, `DROP`, `UPDATE STATISTICS`, constraints | no link |
| `OPENDATASOURCE(...)`, `OPENROWSET('provider', ...)` without `BULK`, `OPENXML(...) WITH table`, `READTEXT`, `WRITETEXT`, `UPDATETEXT`, the target of `CREATE REMOTE TABLE` | no link to that table |
| A procedure `WITH ENCRYPTION`, or one you may not view | a node with a warning |
| A change through a common table expression or subquery that joins tables, when the changed column cannot be tied to one table (`SELECT *`, an unqualified column or a positional column list) | the reads. The write link can be missing. A qualified field such as `a.v AS value` can identify the written table across nested queries |

### Database name of a DACPAC

A name with the own database in front links the local object. For a `.dacpac` the own database is the `<Name>` in its `DacMetadata.xml`, not the file name.

| SQL in the package of database `Sales` | Link |
|---|---|
| `Sales.dbo.Orders`, `[$(DatabaseName)].dbo.Orders` | the local table |
| `Archive.dbo.Orders` | an external node |

A SQL project writes its project name there. Set `DacApplicationName` when the database has another name. Without a readable name the package loads with a warning, and a three-part name links the local object of the same name.

## Write a rule

1. Run **Data Lineage: Create Parse Rules**. It copies [the shipped file](../assets/defaultParseRules.yaml), which has only commented examples, to `parseRules.yaml` in the workspace. A changed file of that name is kept as a `.bak`.
2. Set `dataLineageViz.parseRulesFile` to that path.
3. Replace `rules: []` with your rules.
4. Reload the window, then load the data source again.

### Example: lineage in comments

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

`etl.LoadOrders` now reads `stage.Orders` and `stage.OrderLines` and writes `dbo.Orders`. The call of `etl.RunTemplate` stays.

### Example: a table of another system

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

The graph shows `erp.Customers` as **Not verified: from rule, not in the loaded model**.

### Rule fields

| Field | Default | Effect |
|---|---|---|
| `name` | required | Shown in the log and in warnings. |
| `objects` | required | List of regular expressions on `schema.object`, without brackets. One must match the whole name. |
| `source` | none | One regular expression: what the object reads. |
| `target` | none | One regular expression: what the object writes; a procedure it names is called. Give `source`, `target` or both. |
| `replace` | `false` | `false` adds the links. `true` runs the rule instead of the built-in reading and drops the dependencies the database lists. |
| `verify` | `true` | `true`: a name that is not in the model gets no link. `false`: it is drawn as not verified. |

### How an expression matches

- It searches the SQL as written, comments and strings included, ignores case and finds every match.
- Every `schema.name` or `database.schema.name` in group 1 is a name; without a group, in the whole match. A name without a schema gives no link.
- A period stops at the line end; `[\s\S]` goes on. `^` and `$` are the start and the end of the whole SQL.
- An expression with `\p{..}` is read with the flag `u`.
- Use single quotes, so that a backslash stays a backslash. Avoid nested repetition such as `(\w+\s*)+=`: it can block the load.

Several rules on one object add up. A rule with a mistake is left out, and a warning names it and the reason. A rule in the format of earlier releases (`category`, `pattern`, `priority`) is left out the same way: rewrite it with `objects` and `source` or `target`.

### Check the parser log

Set the output channel **Data Lineage Viz** to the log level **Debug** and load the model again. `Applied parse rules` shows how many rules loaded. `Parse rule <name> on <schema.object>` shows the names each rule found, and `found nothing` when it matched none.
