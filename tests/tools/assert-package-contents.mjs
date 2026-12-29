#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const vsceCli = path.join(repoRoot, 'node_modules', '@vscode', 'vsce', 'vsce');

const result = spawnSync(process.execPath, [vsceCli, 'ls', '--no-dependencies'], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  shell: false,
});
if (result.error) {
  console.error(`FATAL: could not run the local @vscode/vsce CLI: ${result.error.message}`);
  process.exit(2);
}
if (result.status !== 0) {
  console.error('FAIL: `vsce ls --no-dependencies` did not run successfully.');
  console.error((result.stderr || result.stdout || '').trim() || '(no output captured)');
  process.exit(result.status ?? 1);
}

const files = result.stdout
  .split(/\r?\n/u)
  .map((file) => file.trim().replaceAll('\\', '/'))
  .filter(Boolean);

if (files.length === 0) {
  console.error('FAIL: `vsce ls` returned zero files — treating as a tooling failure, not an empty package.');
  process.exit(2);
}

// Every shipped runtime file is derived from disk, so the "files" allowlist cannot silently drop
// a new bundle, webview asset or extension asset.
const listTree = (dir) =>
  readdirSync(path.join(repoRoot, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(repoRoot, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
const bundles = [...readFileSync(path.join(repoRoot, 'esbuild.config.mjs'), 'utf8').matchAll(/outfile: '([^']+)'/gu)]
  .map((match) => match[1].replace(/^\.\//u, ''));
const required = [
  'package.json',
  'package.nls.json',
  'dist/assets/codicon.ttf',
  'images/icon.png',
  'images/icon.svg',
  'images/logo.png',
  'THIRD_PARTY_NOTICES.md',
  ...bundles,
  ...listTree('dist').filter((file) => !/\.map$|KaTeX_[^/]*\.ttf$/iu.test(file)),
  ...listTree('assets'),
];

// Backstop for the package.json "files" allowlist: a widened glob must not admit these.
const forbidden = [
  { pattern: /^(?:src|tests?|test-results|tmp|scripts|patches|stubs|docs)\//u, label: 'source, test or tooling directory' },
  { pattern: /^\.[^/]+\//u, label: 'dot directory' },
  { pattern: /^out\//u, test: (file) => !bundles.some((b) => file === b || file === `${b}.LEGAL.txt`), label: 'unexpected out/ file' },
  { pattern: /^(?:components\.json|knip\.jsonc|\.vscode-test[^/]*\.mjs|tsconfig[^/]*\.json|(?:eslint|esbuild|vite|vitest)\.config\.[mc]?[jt]s)$/u, label: 'development configuration' },
  { pattern: /^(?:\.env(?:\..*)?|[^/]*\.dacpac)$/iu, label: 'environment file or root-level dacpac' },
  { pattern: /(?:^|\/)(?:[^/]*internal[^/]*|debug[^/]*\.txt|evidence)(?:\/|$)/iu, label: 'debug dump, evidence or internal-named path' },
  { pattern: /\.(?:map|tmp|log|vsix)$|KaTeX_[^/]*\.ttf$/iu, label: 'source map, KaTeX TTF font, scratch, log or .vsix file' },
];

const missing = required.filter((file) => !files.includes(file));
const leaked = files
  .map((file) => {
    const hit = forbidden.find((f) => f.pattern.test(file) && (f.test?.(file) ?? true));
    return hit ? { file, label: hit.label } : null;
  })
  .filter(Boolean);

if (missing.length > 0 || leaked.length > 0) {
  if (missing.length > 0) {
    console.error(`Missing required VSIX files (${missing.length}):`);
    for (const f of missing) console.error(`  ${f}`);
  }
  if (leaked.length > 0) {
    console.error(`Forbidden VSIX files (${leaked.length}):`);
    for (const l of leaked) console.error(`  ${l.file}  [${l.label}]`);
  }
  process.exit(1);
}

console.log(
  `PASS: VSIX content OK (${files.length} files; required files present; ` +
    `no source, test, tooling, scratch, or environment paths).`,
);
process.exit(0);
