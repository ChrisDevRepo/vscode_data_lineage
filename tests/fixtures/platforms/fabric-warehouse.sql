CREATE SCHEMA stg;
GO
CREATE TABLE dbo.T (a int, b varchar(100));
GO
CREATE TABLE stg.Src (a int, b varchar(100));
GO
CREATE PROCEDURE dbo.p_copy AS COPY INTO dbo.T FROM 'https://acct.blob.core.windows.net/raw/key-customers-2024.csv', 'https://acct.blob.core.windows.net/raw/b/*.csv' WITH (FILE_TYPE = 'CSV');
GO
CREATE PROCEDURE dbo.p_onelake AS COPY INTO dbo.T FROM 'https://onelake.dfs.fabric.microsoft.com/ws1/lh1/Files/x.csv' WITH (FILE_TYPE = 'CSV');
GO
CREATE PROCEDURE dbo.p_openrowset AS INSERT INTO dbo.T SELECT r.a, r.filepath(1) FROM OPENROWSET(BULK 'https://acct.dfs.core.windows.net/raw/Umsätze 2024/*.parquet', FORMAT = 'PARQUET') AS r WHERE r.filename() = 'x';
GO
CREATE PROCEDURE dbo.p_abfss AS INSERT INTO dbo.T SELECT r.a, 'x' FROM OPENROWSET(BULK 'abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Files/Umsätze 2024/a.parquet') AS r;
GO
CREATE PROCEDURE dbo.p_ctas AS CREATE TABLE dbo.C AS SELECT a, b FROM stg.Src;
GO
CREATE PROCEDURE dbo.p_clone AS CREATE TABLE dbo.D AS CLONE OF dbo.T;
GO
CREATE PROCEDURE dbo.p_cross AS INSERT INTO dbo.T SELECT a, b FROM [My Lake].dbo.Orders;
GO
CREATE PROCEDURE dbo.p_two AS BEGIN UPDATE t SET b = s.b FROM dbo.T t JOIN stg.Src s ON s.a = t.a; DELETE FROM dbo.T WHERE a IN (SELECT a FROM stg.Src); TRUNCATE TABLE stg.Src; END;
GO
CREATE PROCEDURE dbo.p_merge AS MERGE dbo.T AS t USING stg.Src AS s ON t.a = s.a WHEN MATCHED THEN UPDATE SET b = s.b WHEN NOT MATCHED THEN INSERT (a, b) VALUES (s.a, s.b);
GO
CREATE VIEW dbo.v AS SELECT a, b FROM OPENROWSET(BULK 'https://acct.blob.core.windows.net/raw/v.parquet') WITH (a int, b varchar(100)) AS r;
GO
CREATE FUNCTION dbo.f () RETURNS TABLE AS RETURN (SELECT a FROM stg.Src);
GO
CREATE PROCEDURE dbo.p_call AS BEGIN EXEC dbo.p_two; INSERT INTO dbo.T (a) SELECT a FROM dbo.f(); END;
