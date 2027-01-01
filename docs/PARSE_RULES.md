# SQL reading and your own parse rules

The extension reads the SQL of views, functions and stored procedures itself and draws who reads, writes or calls what. No setup is needed. When the SQL alone cannot say it, for example because a table name stands only in a string, you add a rule in a YAML file.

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
| `verify` | `true` | `true`: a name of this database that is not in the model gets no link. `false`: it is drawn as not verified. |

### How an expression matches

- It searches the SQL as written, comments and strings included, ignores case and finds every match.
- Every `schema.name` or `database.schema.name` in group 1 is a name; without a group, in the whole match. A name without a schema gives no link.
- A period stops at the line end; `[\s\S]` goes on. `^` and `$` are the start and the end of the whole SQL.
- An expression with `\p{..}` is read with the flag `u`.
- Use single quotes, so that a backslash stays a backslash. Avoid nested repetition such as `(\w+\s*)+=`: it can block the load.

Several rules on one object add up. A rule with a mistake is left out, and a warning names it and the reason. A rule in the format of earlier releases (`category`, `pattern`, `priority`) is left out the same way: rewrite it with `objects` and `source` or `target`.

### Check the parser log

Set the output channel **Data Lineage Viz** to the log level **Debug** and load the model again. `Applied parse rules` shows how many rules loaded. `Parse rule <name> on <schema.object>` shows the names each rule found, and `found nothing` when it matched none.

## What the extension reads

The extension looks up the names it finds in the SQL and adds the dependencies that the database or the `.dacpac` lists. The SQL decides the direction; a listed object it does not name is taken as read, a procedure as called.

- **Queries and data changes** produce read, write and delete links. Keep each real source in a SELECT, including joins, subqueries, CTEs, derived tables, set operations and PIVOT. A direct UPDATE or DELETE target and its alias count once as a change. A filter or `SET @v = column` adds no read. An independent source such as a self join, a SELECT behind an indirect write or a row transfer through `OUTPUT ... INTO` can add the reverse direction.
- **Temporary names and built-ins** have no nodes. In `INSERT dbo.T SELECT value FROM STRING_SPLIT(@list, ',')`, the procedure only writes T. A real user table or function with that name is a separate object.
- **Procedure calls** with `EXEC`: a call link.
- **Files** in `BULK INSERT`, `COPY INTO` and `OPENROWSET(BULK ...)`: a file node.
- **Names of other databases and servers**, such as `OtherDb.dbo.T`, also behind `OPENDATASOURCE(...)` or in `OPENROWSET('provider', 'connection', name)`: an external node.
- **Names without a schema**: a link when the whole database holds that name once; several objects of that name give a warning instead, unless the listed dependencies name the right one.

A column trace follows single columns through the read and write links; it ends at calls, files and external nodes, and at a column that holds JSON or XML.

### What is not read

- **Dynamic SQL**, such as `EXEC(@sql)`: nothing inside a string gives a link; the object shows a warning. Add the tables with a [rule](#write-a-rule).
- **`OPENQUERY`, `OPENROWSET` with a query text, and `OtherDb..T`**: no link to the remote table. A missing remote schema can appear in the debug log.
- **Cursors**: links may be incomplete; the object shows a warning.
- **Temp tables, triggers, synonyms and other object kinds**, such as sequences, user-defined types and CLR modules: no node. Keep the real sources and targets named in the procedure. A shared temporary name cannot join two procedures.
- **System databases and schemas**: no node.
- **Definitions and maintenance**, such as `ALTER TABLE` (also `SWITCH`, which moves rows), `DROP`, `RENAME OBJECT` and `CREATE INDEX`: no link.
- **Encrypted procedures**, or ones you may not view: a node with a warning.

### Database name of a DACPAC

A name with the own database in front links the local object. For a `.dacpac` that is the `<Name>` in its `DacMetadata.xml`, not the file name. Set `DacApplicationName` in the SQL project when the database has another name.
