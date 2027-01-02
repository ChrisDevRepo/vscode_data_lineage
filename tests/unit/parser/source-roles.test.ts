import { describe, expect, it } from 'vitest';
import { LOADS, lineageOf, load } from '../helpers/loadPaths';

describe.each(LOADS)('source occurrences in %s', path => {
  it.each([
    ['SELECT 1 FROM dbo.T', ['t>p']],
    ['DECLARE @v int; UPDATE t SET @v=t.id,id=1 FROM dbo.T t', ['p>t']],
    ['DECLARE @v int; UPDATE t SET @v=(SELECT MAX(tid) FROM dbo.S),id=1 FROM dbo.T t', ['p>t','s>p']],
    ['SELECT * INTO #stage FROM dbo.S; INSERT dbo.T SELECT * FROM #stage', ['p>t','s>p']],
    ['SELECT * INTO ##stage FROM dbo.S; INSERT dbo.T SELECT * FROM ##stage', ['p>t','s>p']],
    ['DECLARE @stage TABLE(tid int); INSERT @stage SELECT * FROM dbo.S; INSERT dbo.T SELECT * FROM @stage', ['p>t','s>p']],
    ['WITH q AS (SELECT * FROM dbo.S) INSERT dbo.T SELECT * FROM q', ['p>t','s>p']],
    ["INSERT dbo.T SELECT value FROM STRING_SPLIT('1,2', ',')", ['p>t']],
    ['UPDATE x SET id=id+1 FROM dbo.T x', ['p>t']],
    ['UPDATE T SET id=2 FROM dbo.T THROW', ['p>t']],
    ['WITH base AS (SELECT id FROM dbo.T), q AS (SELECT 1 n FROM base) UPDATE q SET id=1', ['t>p']],
    ['WITH base AS (SELECT id FROM dbo.T), q AS (SELECT id FROM base) UPDATE q SET id=1', ['p>t','t>p']],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT t.id AS k EXCEPT SELECT t.tid FROM dbo.S t) z) UPDATE q SET k=1', ['p>t','s>p','t>p']],
    ['WITH q AS (SELECT z.k FROM dbo.T t CROSS APPLY (SELECT t.id AS k HAVING 1=1) z) UPDATE q SET k=1', ['p>t','t>p']],
    ['UPDATE x SET id=2 FROM dbo.T x JOIN dbo.S s ON s.tid=x.id', ['p>t','s>p']],
    ['UPDATE x SET id=2 FROM dbo.T x JOIN dbo.T y ON y.id=x.id', ['p>t','t>p']],
    ['UPDATE dbo.T SET id=2 WHERE EXISTS (SELECT 1 FROM dbo.T)', ['p>t','t>p']],
    ['WITH q AS (SELECT * FROM dbo.T) UPDATE q SET id=2', ['p>t','t>p']],
    ['UPDATE x SET id=2 FROM (SELECT id FROM dbo.T) x', ['p>t','t>p']],
  ] as const)('%s', async (sql, roles) => {
    const model = await load(path, { objects: [
      { name: 'dbo.T', columns: ['id'] }, { name: 'dbo.S', columns: ['tid'] },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(roles);
  });

  it.each(['T', 'S'])('keeps both joined sources as reads and marks Write target when only %s has the column', async target => {
    const sql = 'WITH q AS (SELECT t.*,s.* FROM dbo.T t JOIN dbo.S s ON s.tid=t.id) UPDATE q SET flag=1';
    const model = await load(path, { objects: [
      { name: 'dbo.T', columns: target === 'T' ? ['id', 'flag'] : ['id'] },
      { name: 'dbo.S', columns: target === 'S' ? ['tid', 'flag'] : ['tid'] },
      { name: 'dbo.P', type: 'procedure', sql },
    ] });
    expect(lineageOf(model)).toEqual(['s>p', 't>p']);
    expect(model.nodes.find(n => n.id === '[dbo].[p]')?.unsupported).toContain('Write target');
  });
});
