# Table Profiling

Table profiling runs on demand against a live database. It does not run for DACPAC
sources and does not start until the user opens table details and requests
statistics. This document describes the SQL a request sends and what it costs.

## Prerequisites and safety

- The active database connection needs `SELECT` permission on profiled tables
  and visibility of the catalog metadata used by its platform.
- A connection is opened for each profiling request and closed when it
  finishes. See [Connections](../SECURITY.md#connections).
- External tables can query remote systems. They are excluded by default and
  should be enabled only when their cost and latency are understood. The
  exclusion hides the statistics section for external tables in the detail
  panel, and a request for one is refused.
- Approximate distinct counts require a database version that supports
  `APPROX_COUNT_DISTINCT`. Disable
  `dataLineageViz.tableStatistics.useApproxDistinct` on older SQL Server
  versions.

Profiling issues read-only row-count and aggregate `SELECT` queries. Before
them, every request runs the `platform-info` query from the DMV queries YAML
(the custom file, if configured). Its `engine_edition` decides between `TOP` and
`TABLESAMPLE` sampling, so `platform-info` is required for table statistics. See
[`DMV_QUERIES.md`](DMV_QUERIES.md). The row-count and aggregate SQL is built
into the extension and is not in the YAML.

## Modes and metrics

Quick mode reports row count, null count, distinct count, completeness, and
uniqueness. Standard mode adds type-appropriate detail such as numeric range,
mean and standard deviation, string length and empty-string counts, and date
range. Completeness and uniqueness are calculated in the extension from the row
count and the per-column aggregates.

Non-profileable types and computed columns are shown as not profiled and do not
count towards the column limit. Profileable columns beyond
`dataLineageViz.tableStatistics.maxColumns` are left out of the SQL and also
shown as not profiled. Empty reads show a row count of zero. For nonempty reads,
missing or invalid required distinct and null counts fail profiling.

## Query shapes

On SQL Server, the row count comes from the catalog (`index_id` 0 is a heap, 1 the clustered index), with
the table's `TableIsMemoryOptimized` flag (1, 0, or NULL where the platform
cannot tell):

```sql
SELECT SUM(p.rows) AS row_count,
  OBJECTPROPERTY(OBJECT_ID(N'[schema].[table]'), 'TableIsMemoryOptimized') AS is_memory_optimized
FROM sys.partitions p
WHERE p.object_id = OBJECT_ID(N'[schema].[table]')
  AND p.index_id IN (0, 1)
```

On this path, for local tables, profiling stops before reading the table if the
catalog count is missing, NULL, invalid or outside the safe integer range. A
catalog count of zero is valid. The aggregate
measures rows read with `COUNT_BIG(*)`. For a full scan this is the reported
total. For a sample, the table total is a catalog estimate and the sample size is
the number of rows actually read.

Fabric Warehouse can return NULL partition counts for populated and empty
tables alike, and ordinary views and external tables have no `sys.partitions`
row count. When running on Fabric Warehouse, or when a view or external table
has no catalog `row_count`, the profiler checks whether the object exceeds the
sampling threshold with a bounded query. For a threshold of 100 it runs

```sql
SELECT COUNT_BIG(*) AS row_count
FROM (SELECT TOP (101) 1 AS n FROM [schema].[table]) AS probe
```

A result of 101 means the table exceeds the threshold. It gives no estimate
of the total. The aggregate reads up to `sampleSize` rows in this case.
For a smaller probe result, the aggregate uses the same 101-row cap. If the
table grows to that cap between queries, the request asks for a refresh.
A read below its cap gives the exact count at aggregation time, including
zero. A sample that reaches its limit shows rows read and the limit, with
the total marked unknown. The cap bounds rows returned by the subquery.
The database determines how much storage it reads.

Aggregates, one row from a single `SELECT` over the table. Each profiled column
adds the fragments for its type:

| Mode | Fragments per column |
|------|----------------------|
| Quick | distinct count (`APPROX_COUNT_DISTINCT` or `COUNT(DISTINCT)`); null count when the column is nullable |
| Standard, numeric | Quick, plus `MIN`, `MAX`, `AVG`, `STDEV`; zero count when nullable |
| Standard, date and time | Quick, plus `MIN`, `MAX` |
| Standard, string | Quick, plus `MIN` and `MAX` of `LEN`; empty-string count |

```sql
SELECT COUNT_BIG(*) AS __rows,
  APPROX_COUNT_DISTINCT([col]) AS c0_d,
  SUM(CASE WHEN [col] IS NULL THEN 1 ELSE 0 END) AS c0_n
  -- more fragments per column
FROM [schema].[table] [TABLESAMPLE(n PERCENT)]
-- or, for a TOP sample:
FROM (SELECT TOP n * FROM [schema].[table]) AS [sample]
```


## Sampling

The VS Code panel offers statistics for tables and eligible external tables.
Views and external tables without a partition row count fall back to the bounded
probe query described above.

Tables above the configured threshold are sampled. The clause depends on the
object type and the `engine_edition`:

- `TABLESAMPLE` is used for a local table unless the memory-optimized flag
  is `1` or the platform is Fabric Warehouse or Synapse dedicated SQL pool.
  A NULL flag is treated like `0`.
- Views, external tables, memory-optimized tables, objects the model does not
  know, Fabric Data Warehouse and Azure Synapse dedicated pools read the first
  `sampleSize` rows with a `TOP` derived table. `TOP` takes the first rows the
  engine returns, not a random sample.
- A failed query is reported as a failure; it is not retried as a full scan.

With `TABLESAMPLE`, the target sample size is converted to a whole percent of
the table: `ceil(sampleSize / rowCount * 100)`, at least 1 and at most 100. The
sample is therefore approximate and can read more rows than `sampleSize`.
NULL %, completeness and uniqueness are computed against the rows read. The
"Sample target" label shows the requested percentage.

## Settings

Defaults and ranges are listed in
[`FEATURES.md`](FEATURES.md#table-statistics). The profiling controls cover:

- enabling the feature and Standard mode;
- excluding external tables;
- per-query timeout;
- sampling threshold and target size;
- approximate or full distinct counts; and
- maximum profiled columns.

## Diagnostics

A failed statistics request closes its connection and leaves the graph open.
The panel shows the original message of the server, and an error line under `[Stats]` holds the
same text with its SQL error number; secrets are removed from both.
During import a failed platform probe logs a `[DB]` warning and the graph
can load with an unknown platform.

Open **View -> Output -> Data Lineage Viz** and set the channel log level to
**Debug**. `[Stats]` entries describe the profiling lifecycle and `[DB]` entries
show the first 300 characters of the row-count and aggregate queries. Object and
column identifiers may appear in the log.

## Reference

- User-facing feature guide: [`FEATURES.md`](FEATURES.md#table-profiling)
