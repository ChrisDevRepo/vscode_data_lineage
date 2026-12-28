// Finalize the independently installable artifact after Vite and tsc have finished.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const out = resolve('out/core-package');
const modules = ['workbench', 'settings', 'analysis', 'database', 'dacpac', 'chat'];
const entries = Object.fromEntries(modules.map(name => [
  './' + name, { types: './types/core/' + name + '.d.ts', import: './' + name + '.js' },
]));
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(file, resolve(out, file));

// TypeScript's declaration emitter references this JSON type without copying the JSON.
const definitions = 'ai/prompting/outputDefinitions.generated.json';
mkdirSync(resolve(out, 'types/ai/prompting'), { recursive: true });
copyFileSync(resolve('src', definitions), resolve(out, 'types', definitions));
writeFileSync(resolve(out, 'style.d.ts'), 'export {};\n');
writeFileSync(resolve(out, 'package.json'), JSON.stringify({
  name: 'data-lineage-viz-core',
  version: pkg.version,
  license: pkg.license,
  type: 'module',
  exports: { ...entries, './style.css': { types: './style.d.ts', default: './style.css' } },
  dependencies: Object.fromEntries(['@xyflow/react', 'graphology', 'zod'].map(name => [name, pkg.dependencies[name]])),
  peerDependencies: { react: pkg.dependencies.react, 'react-dom': pkg.dependencies['react-dom'] },
}, null, 2) + '\n');
