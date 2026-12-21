# Troubleshooting

## Import and connection

- **Project uses the retired SQL Server (mssql) connection.** Reconnect in **Add Database Connection** using the saved server and database. Selected schemas are preserved.
- **Cannot read database metadata.** Use **Copy GRANT Statement** in the error notification.

## Graph

- **Render limit reached.** Narrow filters or raise `dataLineageViz.renderLimit`.

## AI model endpoints

- **No API key is stored.** Run **Update AI Model Key** and pick the entry.

## Table statistics

- **`APPROX_COUNT_DISTINCT` fails on SQL Server 2016 or 2017.** Set `dataLineageViz.tableStatistics.useApproxDistinct` to `false`.
