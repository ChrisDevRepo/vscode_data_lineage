import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractDacpac } from '../../../src/engine/dacpacExtractor';
import { PARSE_RULES } from '../helpers/testUtils';

/**
 * Packages MSBuild made of the `.sql` beside them: `Microsoft.Build.Sql` 2.0.0 with the schema
 * provider of the platform, which checks the SQL against it.
 */
const linksOf = async (platform: string) => {
  const file = readFileSync(resolve(__dirname, `../../fixtures/platforms/${platform}.dacpac`));
  const model = await extractDacpac(PARSE_RULES, file);
  const name = new Map(model.nodes.map(node => [node.id, node.externalUrl ?? node.id.replace(/[[\]]/g, '')]));
  return model.edges.map(({ source, target }) => `${name.get(source)} > ${name.get(target)}`).sort();
};
const BLOB = 'https://acct.blob.core.windows.net/raw';

const AZURE = [
  'abs://box@acct.blob.core.windows.net/raw/in/T10:00.csv > dbo.p_bulk', 'dbo.p_bulk > dbo.t',
  'adls://box@acct.dfs.core.windows.net/in/*.parquet > dbo.p_open', 'dbo.p_open > dbo.t',
  'ext.e > dbo.p_ext', 'dbo.p_ext > dbo.t', 'dbo.t > dbo.p_out', 'dbo.p_out > dbo.t',
];

describe('a package built for its platform', () => {
  it.each([
    ['azure-sql', AZURE],
    ['fabric-sql-database', AZURE],
    ['fabric-warehouse', [
      `${BLOB}/key-customers-2024.csv > dbo.p_copy`, `${BLOB}/b/*.csv > dbo.p_copy`, 'dbo.p_copy > dbo.t',
      'https://onelake.dfs.fabric.microsoft.com/ws1/lh1/Files/x.csv > dbo.p_onelake', 'dbo.p_onelake > dbo.t',
      'https://acct.dfs.core.windows.net/raw/Umsätze 2024/*.parquet > dbo.p_openrowset', 'dbo.p_openrowset > dbo.t',
      'abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Files/Umsätze 2024/a.parquet > dbo.p_abfss',
      'dbo.p_abfss > dbo.t', 'stg.src > dbo.p_ctas', 'dbo.t > dbo.p_clone', 'my lake.dbo.orders > dbo.p_cross',
      'dbo.p_cross > dbo.t', 'dbo.t > dbo.p_two', 'stg.src > dbo.p_two', 'dbo.p_two > dbo.t', 'dbo.p_two > stg.src',
      'stg.src > dbo.p_merge', 'dbo.p_merge > dbo.t', `${BLOB}/v.parquet > dbo.v`, 'stg.src > dbo.f',
      'dbo.p_call > dbo.p_two', 'dbo.f > dbo.p_call', 'dbo.p_call > dbo.t',
    ]],
    ['synapse-dedicated', [
      `${BLOB}/key-customers-2024.csv > dbo.p_copy`, `${BLOB}/Umsätze 2024/ > dbo.p_copy`, 'dbo.p_copy > dbo.t',
      'stg.e > dbo.p_ctas', 'dbo.t > dbo.p_cetas', 'stg.e > dbo.p_load', 'dbo.p_load > dbo.t',
    ]],
  ])('%s', async (platform, links) => {
    expect(await linksOf(platform)).toEqual([...links].sort());
  });
});
