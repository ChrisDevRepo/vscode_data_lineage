CREATE SCHEMA ext;
GO
CREATE MASTER KEY ENCRYPTION BY PASSWORD = '$(Pw)';
GO
CREATE EXTERNAL DATA SOURCE blobds WITH (LOCATION = 'abs://box@acct.blob.core.windows.net/raw');
GO
CREATE EXTERNAL DATA SOURCE lake WITH (LOCATION = 'adls://box@acct.dfs.core.windows.net/');
GO
CREATE EXTERNAL FILE FORMAT pq WITH (FORMAT_TYPE = PARQUET);
GO
CREATE TABLE dbo.T (a int, b varchar(100));
GO
CREATE EXTERNAL TABLE ext.E (a int, b varchar(100)) WITH (LOCATION = '/in/e/', DATA_SOURCE = lake, FILE_FORMAT = pq);
GO
CREATE PROCEDURE dbo.p_bulk AS BULK INSERT dbo.T FROM 'in/T10:00.csv' WITH (DATA_SOURCE = 'blobds', FORMAT = 'CSV');
GO
CREATE PROCEDURE dbo.p_open AS INSERT INTO dbo.T SELECT r.a, r.filepath(1) FROM OPENROWSET(BULK 'in/*.parquet', DATA_SOURCE = 'lake', FORMAT = 'PARQUET') AS r;
GO
CREATE PROCEDURE dbo.p_ext AS INSERT INTO dbo.T SELECT a, b FROM ext.E;
GO
CREATE PROCEDURE dbo.p_out AS UPDATE dbo.T SET a = a + 1 OUTPUT deleted.a, deleted.b INTO dbo.T (a, b);
GO
CREATE PROCEDURE dbo.p_exec AS EXEC sys.sp_executesql N'SELECT 1';
