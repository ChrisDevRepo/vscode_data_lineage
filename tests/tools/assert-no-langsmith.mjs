#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const EXT_BUNDLES = ['out/extension.js', 'out/extensionRuntime.js'];
const WORKER_BUNDLE = 'out/regexSearch.worker.js';
const WEBVIEW_ASSETS_DIR = 'dist/assets';
const STUB_MARKER = 'LangSmith is excluded from this build';
const FORBIDDEN = ['smith.langchain.com', 'langsmith-js', 'LangSmithFormBoundary'];

/** Fails closed: a missing bundle means the build did not run, never a clean result. */
const fail = (message) => {
  console.error(`FAIL  ${message} — run the build first (npm run build).`);
  process.exit(1);
};

for (const path of [...EXT_BUNDLES, WORKER_BUNDLE, WEBVIEW_ASSETS_DIR]) {
  if (!existsSync(path)) fail(`${path} not found`);
}
const webviewAssets = readdirSync(WEBVIEW_ASSETS_DIR)
  .filter((name) => name.endsWith('.js'))
  .map((name) => join(WEBVIEW_ASSETS_DIR, name));
if (webviewAssets.length === 0) fail(`no webview JS bundles found under ${WEBVIEW_ASSETS_DIR}`);

const problems = [];
if (!EXT_BUNDLES.map((path) => readFileSync(path, 'utf8')).join('\n').includes(STUB_MARKER)) {
  problems.push(`stub marker missing — the exclude-langsmith esbuild plugin did not apply`);
}
for (const path of [...EXT_BUNDLES, WORKER_BUNDLE, ...webviewAssets]) {
  const contents = readFileSync(path, 'utf8');
  for (const signature of FORBIDDEN) {
    if (contents.includes(signature)) {
      problems.push(`forbidden LangSmith client signature present in ${path}: "${signature}"`);
    }
  }
}

if (problems.length > 0) {
  for (const p of problems) console.error(`FAIL  ${p}`);
  process.exit(1);
}
console.log(`PASS  extension, worker, and webview bundles carry no LangSmith client signatures (stub marker verified).`);
