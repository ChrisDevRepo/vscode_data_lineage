import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

// Emit a module for Node builds that ship a single file. Only bundled source goes into the URL.
// The query and catalog travel separately as workerData at runtime.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/ai/support/regexSearch.worker.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  minify: true,
  write: false,
});
const source = Buffer.from(outputFiles[0].contents).toString('base64');
process.stdout.write(`export default new URL("data:text/javascript;base64,${source}");\n`);
