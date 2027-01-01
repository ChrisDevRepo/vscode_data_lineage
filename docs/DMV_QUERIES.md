# Custom DMV Queries

Live-database import uses catalog and Dynamic Management View (DMV) queries defined in [`assets/dmvQueries.yaml`](../assets/dmvQueries.yaml). The file defines the SQL for each query; the result columns the import requires are listed below.

## Setup

See how to [run custom queries](#in-vs-code). An import runs SQL with the permissions of its connection.

## Prerequisites

- SQL Server imports require `VIEW DEFINITION` on the database and [`SELECT` on `sys.sql_expression_dependencies`](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-sql-expression-dependencies-transact-sql#permissions). Table statistics require `SELECT` on the table. Custom queries may need additional permissions.
- Platforms listed in the YAML: SQL Server 2016+, Azure SQL, Fabric Data Warehouse, Synapse Dedicated SQL Pool.
- Each import query is limited by `dataLineageViz.dmvQueryTimeout` (default 120 seconds, range 10-600), except `platform-info` during import (see below).

## Query execution

Queries run during an import and when table statistics are requested:

| When | Queries | Notes |
|------|---------|-------|
| Import, Phase 1 (schema list) | `schema-preview`, `platform-info` | `schema-preview` fills the schema-selection wizard. |
| Import, Phase 2 (after schema selection) | `platform-info`, `all-objects`, `data-sources`, then `nodes`, `columns`, `constraints`, `dependencies`, then `unique-indexes` | `unique-indexes` runs after the sweep and is skipped on Synapse Dedicated Pool and Fabric Data Warehouse. |
| Table statistics, on request | `platform-info`, a row-count query, one aggregate `SELECT` on the table | The last two are built into the importer and are not in the YAML. |

- `platform-info` identifies the platform. During import it is limited to 10 seconds (or `dmvQueryTimeout` if lower). If it fails or returns no row, the import continues and the platform is recorded as `Unknown database platform`.
- Every table statistics request runs `platform-info` first (from the cached DMV YAML, including a custom file), under `dataLineageViz.tableStatistics.queryTimeout`; it is not written to the `[DB]` log. Its `engine_edition` selects the sampling clause ([profiling patterns](PROFILING_PATTERNS.md)). If the query fails, table statistics fail with an error.
- `all-objects` lists supported user objects visible across schemas, without DDL or columns, so references into unselected schemas are classified as known cross-schema references with the catalog's schema casing. If it fails, those references stay unresolved and the import continues.
- `unique-indexes` lists the key columns of each enforced unique key of a table (unique index or unique constraint, not the primary key), so the AI sees every uniqueness a table guarantees. It is optional: if it is not sent, fails (the import continues with a warning) or returns malformed rows, the unique keys come from the `UQ` rows of `constraints`. It is unfiltered like `all-objects` (`phase: 1`) and keeps only the tables the import shows.
- A custom query inherits the built-in `phase` when omitted. The importer expands `{{SCHEMAS}}` for `phase: 2` queries only. It rejects unknown or duplicate query names and changes to a query's phase.
- The row-count query reads `sys.partitions` on SQL Server. Fabric Warehouse uses a bounded `COUNT_BIG` over the selected table. The aggregate query reads the table and is sampled when the row count is above `dataLineageViz.tableStatistics.sampleThreshold`. Their SQL shapes are in [`PROFILING_PATTERNS.md`](PROFILING_PATTERNS.md); settings are in [`FEATURES.md`](FEATURES.md#table-statistics). Both use `dataLineageViz.tableStatistics.queryTimeout`.

Connections and sessions:

- The import wizard opens one connection for Phase 1 and a new one for Phase 2. Reopening a saved project runs one phase on one connection: Phase 2 when schemas are stored, otherwise Phase 1. Each statistics request opens its own connection and closes it afterwards.
- When a query times out, the importer cancels it on the server.

The Phase 2 queries use `{{SCHEMAS}}`, which the importer expands to the comma-separated list of selected schemas as N-prefixed string literals (for example `N'dbo', N'Sales'`) before the query is sent. The SQL author decides where the filter is applied.

## YAML structure

```yaml
version: 1
required_permission: "VIEW DEFINITION"
queries:
  - name: schema-preview   # Phase 1 — schema counts for the selection wizard
    phase: 1
    description: "..."
    sql: |
      SELECT ...
  - name: all-objects      # Phase 2, unfiltered — full object catalog (no DDL), optional
    phase: 1
    description: "..."
    sql: |
      SELECT ...
  - name: platform-info    # Platform detection before model construction
    phase: 1
    description: "..."
    sql: |
      SELECT ...
  - name: data-sources     # Phase 2, unfiltered — external storage roots (optional)
    phase: 1
    description: "..."
    sql: |
      SELECT name, location FROM sys.external_data_sources
  - name: nodes            # Phase 2 — DDL for selected schemas
    phase: 2
    description: "..."
    sql: |
      SELECT ... WHERE s.name IN ({{SCHEMAS}})
  - name: columns          # Phase 2 — column metadata
    phase: 2
    description: "..."
    sql: |
      SELECT ... WHERE s.name IN ({{SCHEMAS}})
  - name: constraints      # Phase 2 — FK, UQ, CK metadata (optional)
    phase: 2
    description: "..."
    sql: |
      SELECT ... WHERE s.name IN ({{SCHEMAS}})
  - name: unique-indexes   # after Phase 2 — unique keys of tables (optional)
    phase: 1
    description: "..."
    sql: |
      SELECT ... WHERE i.is_unique = 1 ...
  - name: dependencies     # Phase 2 — object-level references
    phase: 2
    description: "..."
    sql: |
      SELECT ... WHERE s1.name IN ({{SCHEMAS}}) OR d.referenced_schema_name IN ({{SCHEMAS}})
```

### Example: filter imported objects by schema

To exclude Audit objects from the wizard and import queries, apply the filters below. References to Audit can still appear in other objects’ SQL or foreign keys. Use database permissions to restrict access.

| Query | Built-in predicate | Restricted |
|---|---|---|
| `schema-preview`, `all-objects`, `unique-indexes` | `s.name NOT IN ('sys','INFORMATION_SCHEMA')` | `s.name NOT IN ('sys','INFORMATION_SCHEMA', N'Audit')` |
| `nodes`, `columns`, `constraints` (in each of its three CTEs) | `s.name IN ({{SCHEMAS}})` | `s.name IN ({{SCHEMAS}}) AND s.name NOT IN (N'Audit')` |
| `dependencies` | `(s1.name IN ({{SCHEMAS}}) OR d.referenced_schema_name IN ({{SCHEMAS}}))` | add `AND s1.name NOT IN (N'Audit') AND d.referenced_schema_name NOT IN (N'Audit')` |

Keep `{{SCHEMAS}}` in every Phase 2 query: a query without it runs as written and
ignores the wizard's schema selection (a warning is logged).

## Expected columns — the contract

The preview and import match column names case-insensitively and accept extra
columns. A result can contain zero rows as long as it includes the required
column headers. Table statistics also match `engine_edition` case-insensitively.

Missing required columns in `schema-preview`, `nodes`, `columns`, or
`dependencies` stop the preview or import with an error that names the query and
missing columns. An absent optional query is allowed. Malformed `all-objects`, `data-sources`,
`constraints` or `unique-indexes` results are skipped with a warning. A missing or unusable
`platform-info` result leaves the database platform unknown.

### `schema-preview` — schema object counts (Phase 1)

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Schema name |
| `type_code` | string | Object type code (see table below) |
| `object_count` | int | Number of objects of that type in the schema |

### `all-objects` — visible object catalog (Phase 2, optional)

Used to identify dependencies into unselected schemas and preserve schema casing.

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Schema name |
| `object_name` | string | Object name |
| `type_code` | string | Object type code |

### `data-sources` — storage locations (Phase 2, optional)

When external references are enabled, the importer resolves relative BULK paths against visible storage locations. If a location is unavailable, the source name keeps the paths separate. The query reads catalog metadata only.

| Column | Type | Description |
|--------|------|-------------|
| `name` | string | External data source name |
| `location` | string | Root location for files under that name |

### `nodes` — objects and DDL (Phase 2)

The bundled query runs `SET TEXTSIZE 2147483647;` in the same batch as the
`SELECT` from `sys.sql_modules`. A 4,096-byte session limit can otherwise
truncate a definition after 2,048 UTF-16 code units and hide dependencies
later in the body. If you use an older custom query, add the same statement
immediately before its `SELECT`. A separate request may lose the setting.
This does not grant access to encrypted or restricted definitions.

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Schema name (`dbo`, `Sales`, etc.) |
| `object_name` | string | Object name |
| `type_code` | string | Object type code (see table below) |
| `body_script` | string/null | DDL body for SPs, views, functions. NULL for tables. |

**Valid `type_code` values** — the query accepts the following `sys.objects.type` codes. It also maps tables with `is_external = 1` to `ET`.

| Code | Object Type |
|------|-------------|
| `U` | Table |
| `V` | View |
| `P` | Stored Procedure |
| `RF` | Replication filter procedure, read as a stored procedure |
| `FN` | Scalar Function |
| `IF` | Inline Table-Valued Function |
| `TF` | Multi-Statement Table-Valued Function |
| `ET` | External Table (PolyBase, Synapse Dedicated SQL Pool, Fabric) |

### `platform-info` — platform detection

Returns one row identifying the platform stored in the model. If the query is
unusable, the platform is recorded as `Unknown database platform`.

| Column | Type | Description |
|--------|------|-------------|
| `engine_edition` | int | `SERVERPROPERTY('EngineEdition')` — identifies the platform family |
| `major_version` | int | `SERVERPROPERTY('ProductMajorVersion')` — used to resolve on-prem SQL Server year |
| `edition` | string | `SERVERPROPERTY('Edition')` — fallback label when version is unrecognised |
| `identifier_case_sensitive` *(optional)* | int | `1` keeps identifiers that differ only in case separate. `0` treats them as equal. |
| `identifier_collation` *(optional, legacy)* | string | Collation of the names in `sys.schemas`. |
| `identifier_comparison_style` *(optional, legacy)* | int | Comparison style of that collation; an even number means case-sensitive. |

The bundled query compares the built-in `dbo` schema (ID 1) with `N'DBO'`
using the catalog's own comparison rules. Schema preview and model import
both use the flag. If it is missing or differs from `0` and `1`, they fall
back to the legacy column pair from custom queries. Without valid metadata,
identifiers are case-insensitive.

**`engine_edition` mapping:**

| Value | Platform |
|-------|---------|
| 5 | Azure SQL Database |
| 6 | Synapse Dedicated Pool |
| 8 | Azure SQL Managed Instance |
| 9 | Azure SQL Edge |
| 11 | Fabric Data Warehouse |
| 12 | SQL Database in Fabric |
| any other number | Resolved from `major_version` to an on-prem SQL Server year (2000-2025); an unrecognised version falls back to `edition`, then to unknown |
| empty or not a number | Unknown |

### `columns` — table column metadata (Phase 2)

Column metadata for tables, views, table-valued functions and external tables.

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Schema name |
| `table_name` | string | Table name |
| `ordinal` | int | Column position (1-based) |
| `column_name` | string | Column name |
| `type_name` | string | Data type (`int`, `nvarchar`, etc.) |
| `max_length` | int | Max length in bytes (-1 = `max`) |
| `precision` | int | Numeric precision |
| `scale` | int | Numeric scale |
| `is_nullable` | bit/bool | Allows NULL |
| `is_identity` | bit/bool | Identity column |
| `is_computed` | bit/bool | Computed column |
| `default_expression` *(optional)* | string/null | SQL expression from the column's default constraint; `(definition not available)` for a bound default object or an unreadable definition; null when the column has no default. |
| `computed_expression` *(optional)* | string/null | Formula of a computed column; `(definition not available)` for an unreadable definition; null when the column is not computed. Synapse Dedicated Pool, Fabric Data Warehouse and an unidentified platform receive the query without the lines marked `-- not sent to warehouses`. |
| `pk_ordinal` *(optional)* | int/null | Primary key ordinal (1-based). NULL for non-PK columns. Not validated. |
| `is_hidden` *(optional)* | bit/bool | `SELECT *` leaves the column out, as it does the period columns of a temporal table made `HIDDEN`. Not read from Synapse Dedicated Pool, Fabric Data Warehouse and an unidentified platform. |

### `constraints` — table constraints (Phase 2, optional)

Returns FK, UQ, and CK constraint metadata via `UNION ALL`, distinguished by
`constraint_type`. Used to populate foreign keys and unique/check column
indicators for tables and external tables.

CK rows are column-level only (`parent_column_id != 0`); table-level CHECK constraints are not returned.

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Table schema |
| `table_name` | string | Table name |
| `constraint_type` | string | `FK`, `UQ`, or `CK` |
| `constraint_name` | string | Constraint name |
| `column_name` | string | Column name |
| `column_ordinal` | int/null | Key order (FK, UQ only) |
| `ref_schema` | string/null | Referenced schema (FK only) |
| `ref_table` | string/null | Referenced table (FK only) |
| `ref_column` | string/null | Referenced column (FK only) |
| `on_delete` | string/null | Referential action (FK only): `NO_ACTION`, `CASCADE`, `SET_NULL`, `SET_DEFAULT` |

### `unique-indexes` — unique keys of tables (after Phase 2, optional)

One row per key column of an enforced unique key other than the primary key: a unique index
on a table (a unique constraint's own index included), not disabled, not hypothetical, without
included columns. Not sent to Synapse Dedicated Pool or Fabric Data
Warehouse. It feeds only the unique keys of a table, not the per-column unique indicator.

| Column | Type | Description |
|--------|------|-------------|
| `schema_name` | string | Table schema |
| `table_name` | string | Table name |
| `index_name` | string | Index name; rows of one index share it |
| `column_name` | string | Key column name |
| `column_ordinal` | int | Key order (`key_ordinal`) |
| `filter_definition` *(optional)* | string/null | Predicate of a filtered index. Its key holds only for the rows the predicate selects; a custom query without this column must leave filtered indexes out. |

### `dependencies` — object-level references (Phase 2)

| Column | Type | Description |
|--------|------|-------------|
| `referencing_schema` | string | Schema of the object that references |
| `referencing_name` | string | Name of the object that references |
| `referenced_schema` | string | Schema of the referenced object |
| `referenced_name` | string | Name of the referenced object |
| `referenced_database` *(optional)* | string/null | Database name for cross-database references. Used to build `[db].[schema].[object]` identifiers. Not validated — omit if your DB engine doesn't expose it. |
| `referenced_server` *(optional)* | string/null | Server name for a cross-server reference. |
| `referencing_column` *(optional)* | string/null | Catalog column name resolved from `referencing_id` and `referencing_minor_id`; absent for object-level dependencies. |
| `referenced_column` *(optional)* | string/null | Referenced column name resolved from local `referenced_id` and `referenced_minor_id`, when supplied. |
| `referenced_type` *(optional)* | string/null | Local `sys.objects.type` code, such as `FN` for a SQL scalar function or `IF` for an inline table-valued function. External references remain unclassified. |

The built-in query keeps these fields with left joins, so object-level dependency rows are preserved. A supplied `referencing_column` that matches a loaded column is recorded as a dependency of that column. These rows are declared dependencies from the catalog. They do not show which values flow into an output column.

Column-level dependency data differs for schema-bound and non-schema-bound objects; see [Microsoft's documentation](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-sql-expression-dependencies-transact-sql). A custom query that omits the optional columns still works.

## What you can customise

- **WHERE filters** — restrict to specific schemas, object types, or naming patterns.
- **Catalog JOINs** — join additional allowlisted read-only `sys.*` catalog views; extra result columns are ignored.
- **Partial overrides** — include only the catalog queries you want to override; omitted queries keep the bundled definitions.

## What must stay fixed

- **`version`** — must match the shipped YAML. With a missing or different version
  a warning is shown and the built-in queries are used; generate a new file and
  adjust it, as described [below](#in-vs-code).
- **Query names and phases** — only the known catalog query names
  (`schema-preview`, `all-objects`, `platform-info`, `data-sources`, `nodes`,
  `columns`, `constraints`, `dependencies`, `unique-indexes`) are accepted, with
  no duplicates and matching execution phases.
- **Read-only `sys.*` catalog SQL** — every query is validated before a database
  session opens. Only a single `SELECT` or non-recursive `WITH ... SELECT`
  statement (plus an optional leading `SET TEXTSIZE <n>;` on `nodes`) reading
  allowlisted `sys.*` catalog views and declared CTEs is permitted. Writes,
  business-table reads, multi-statement batches, `EXEC`, `OPENROWSET`,
  variables, and cross-database references are rejected with a safe notice that
  omits draft and SQL text, leaving the built-in queries in use.
- **Functions** — only `COALESCE`, `RTRIM`, `COUNT`, `MAX`, `CAST`, `TYPE_NAME`,
  `SERVERPROPERTY`, `OBJECTPROPERTY`, `COL_NAME`, and `OBJECT_NAME` and
  `OBJECT_SCHEMA_NAME` with one argument. Any other function call, user-defined
  ones included, and `TOP` with parentheses is refused.
- **Column names** — the columns listed above need to be in the result set.
- **Column semantics** — `type_code` returns `sys.objects.type` codes (or `ET` for external tables).
- **`{{SCHEMAS}}` placeholder** — use it in Phase 2 SQL to apply the wizard's
  schema selection. Without it the query runs as written and returns what its SQL selects.

A file with the `platform-info` query of 1.2.6 or earlier is refused. Remove that
entry (the built-in query then applies), or create a new file and move your
changes over ([in VS Code](#in-vs-code)).

## Known limitations

| Limitation | Reason |
|------------|--------|
| Dynamic SQL dependencies are not listed | `sys.sql_expression_dependencies` records static references. |
| Other databases are not read | Three- or four-part references can appear as external nodes, but the import reads only the connected database. |
| Unqualified references can be missing | The built-in dependency query returns them with the schema of the object SQL Server binds them to. A reference that SQL Server leaves unbound gives no row. Synapse records references of views, not of procedures. |

## Reference

- Built-in YAML: [`assets/dmvQueries.yaml`](../assets/dmvQueries.yaml)
- Microsoft DMV catalogue: <https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-views/system-dynamic-management-views>

## In VS Code

Use a [saved database connection](../SECURITY.md#connections). Sessions report the application name `Data Lineage Viz` and set `ApplicationIntent=ReadOnly`. This is a routing hint for availability groups and read scale-out. It does not block writes, so use a login with read permissions only.

1. Open the **Command Palette** (`Ctrl+Shift+P`) and run **Data Lineage: Create DMV Queries**. This copies the built-in YAML into your workspace as `dmvQueries.yaml`; an existing file that differs is first renamed to `dmvQueries.yaml.<YYYYMMDD-HHmmss>.bak`.
2. Set `dataLineageViz.dmvQueriesFile` to `dmvQueries.yaml` in VS Code Settings (`Ctrl+,`, search "dataLineageViz").
3. Edit the SQL, for example add WHERE filters or adjust `sys.*` catalog JOINs.
4. The file is read and validated before opening a database session at the start of each import step, so a valid edit applies to the next import. If the file is missing, unreadable, invalid YAML, or contains a disallowed query or non-catalog SQL, the draft is rejected with a safe warning (omitting draft and SQL text) and the built-in queries remain in use.

In a workspace that is not trusted, a workspace value of `dataLineageViz.dmvQueriesFile` is ignored until the workspace is trusted.

### Check the import log

Queries are logged to the **Data Lineage Viz** Output channel under `[DB]` during import.

1. `View → Output → Data Lineage Viz`.
2. Set the channel log level to **Debug** (gear icon → Set Log Level → Debug). Phase milestones are at INFO. The SQL is at DEBUG.
3. Open the wizard and run an import.
4. Each query is logged as `[DB] Executing <name> (step/total) — SQL: <first 300 chars>`.

The log shows the first 300 characters. The full built-in SQL is in [`assets/dmvQueries.yaml`](../assets/dmvQueries.yaml).
