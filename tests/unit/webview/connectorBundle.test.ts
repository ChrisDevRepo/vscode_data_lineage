import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { expect, it } from 'vitest';

const extensionRoot = fileURLToPath(new URL('../../..', import.meta.url));

/** The core files and packages a host bundles when it composes one connector itself. */
async function bundled(connector: string): Promise<string> {
  const { metafile } = await esbuild.build({
    stdin: {
      contents: `export * from './src/bridge/connectors/lifecycle'; export * from './src/bridge/connectors/${connector}';`,
      resolveDir: extensionRoot,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', packages: 'external', metafile: true, write: false,
  });
  const packages = Object.values(metafile.outputs).flatMap(({ imports }) => imports.map(({ path }) => path));
  return [...Object.keys(metafile.inputs), ...packages].join('\n');
}

const SHARED = 'src/engine/modelBuilder.ts';

it('a database-only host shares the parser and bundles nothing of the DACPAC connector', async () => {
  const files = await bundled('database');
  expect(files).toContain('src/engine/databaseImport.ts');
  expect(files).toContain(SHARED);
  expect(files).not.toMatch(/dacpac|jszip/i);
});

it('a DACPAC-only host shares the parser and bundles nothing of the database connector', async () => {
  const files = await bundled('dacpac');
  expect(files).toContain('src/engine/dacpacExtractor.ts');
  expect(files).toContain(SHARED);
  expect(files).not.toMatch(/databaseImport|dmvExtractor|tedious|connectors\/database/);
});
