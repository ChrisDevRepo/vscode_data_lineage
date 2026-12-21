#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isCi, SKIP_EXIT_CODE } from './gate-status.mjs';
import { outputDefinitionsJson, structureDiff, templateStructure } from './templateStructure.mjs';

const ASSET = 'assets/aiOutputTemplates.yaml';
const DEFINITIONS = 'src/ai/prompting/outputDefinitions.generated.json';
const TYPES = 'src/ai/session/types.ts';
const VERSION_RE = /AI_TEMPLATE_SCHEMA_VERSION\s*=\s*(\d+)/;
const YAML_VERSION_RE = /^schemaVersion:\s*(\d+)\s*$/m;

/** Line endings differ between the index (LF) and a Windows working copy (CRLF); only content matters. */
const normalize = (text) => text.replace(/\r\n/g, '\n');

const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/**
 * Baseline the gate compares against: the highest release tag, which is what a user actually
 * upgraded from — falling back to `origin/main` in repositories that carry no `v*` tags, so the
 * comparison still runs instead of skipping.
 *
 * Deliberately not `git describe`: releases are squash-merged, so a release tag is usually NOT an
 * ancestor of the feature branch being gated, and `describe` would find nothing and skip the check
 * on precisely the branches that need it. Sorting all `v*` tags by version is reachability-free.
 */
function baselineRef() {
  try {
    const tag = git(['tag', '--list', 'v*', '--sort=-v:refname']).split('\n')[0].trim();
    if (tag) return { ref: tag, label: tag };
  } catch {
    // A failed tag lookup falls through to the origin/main baseline below.
  }
  try {
    git(['rev-parse', '--verify', '--quiet', 'origin/main']);
    return { ref: 'origin/main', label: 'origin/main' };
  } catch {
    return { ref: '', label: '' };
  }
}

function showAtTag(tag, path) {
  try {
    return normalize(git(['show', `${tag}:${path}`]));
  } catch {
    return undefined;
  }
}

const readVersion = (text, re, label) => {
  const match = text.match(re);
  if (!match) {
    console.error(`FAIL  no ${label} found — the gate cannot verify the contract version.`);
    process.exit(1);
  }
  return Number(match[1]);
};

const currentAsset = normalize(readFileSync(ASSET, 'utf8'));
const generatedDefinitions = outputDefinitionsJson(currentAsset);
if (process.argv.includes('--write-definitions')) {
  writeFileSync(DEFINITIONS, generatedDefinitions);
  process.exit(0);
}
if (normalize(readFileSync(DEFINITIONS, 'utf8')) !== generatedDefinitions) {
  console.error(`FAIL  ${DEFINITIONS} differs from ${ASSET}. Run ` +
    'node tests/tools/assert-template-schema-version.mjs --write-definitions.');
  process.exit(1);
}
const currentTypes = normalize(readFileSync(TYPES, 'utf8'));

const constantVersion = readVersion(currentTypes, VERSION_RE, 'AI_TEMPLATE_SCHEMA_VERSION');
const assetVersion = readVersion(currentAsset, YAML_VERSION_RE, `schemaVersion in ${ASSET}`);
if (constantVersion !== assetVersion) {
  console.error(
    `FAIL  version mismatch: AI_TEMPLATE_SCHEMA_VERSION is ${constantVersion} but ${ASSET} declares ` +
    `schemaVersion ${assetVersion}. The built-in templates must satisfy their own gate.`,
  );
  process.exit(1);
}

/** Reports a comparison that cannot run; the gate shows it as SKIP, not PASS. */
const skip = (message) => {
  console.log(`SKIP  ${message}`);
  process.exit(SKIP_EXIT_CODE);
};

const { ref: baseline, label: baselineLabel } = baselineRef();
if (!baseline) {
  if (isCi()) {
    console.error(
      'FAIL  no release tag and no origin/main in this CI checkout — fetch tags or origin/main ' +
      '(actions/checkout `fetch-depth: 0`) so the templates asset is compared against a baseline.',
    );
    process.exit(1);
  }
  skip('no release tag and no origin/main — cannot compare the templates asset against a baseline.');
}

const baselineAsset = showAtTag(baseline, ASSET);
if (baselineAsset === undefined) {
  skip(`${baselineLabel} predates ${ASSET} — no comparable baseline.`);
}

if (baselineAsset === currentAsset) {
  console.log(`PASS  ${ASSET} unchanged since ${baselineLabel}; schemaVersion ${assetVersion} still correct.`);
  process.exit(0);
}

const changes = structureDiff(templateStructure(baselineAsset), templateStructure(currentAsset));
const formattedChanges = changes.map((line) => `      ${line}`).join('\n');

const baselineTypes = showAtTag(baseline, TYPES);
if (baselineTypes === undefined) {
  skip(`${baselineLabel} predates ${TYPES} — no comparable baseline for the constant.`);
}
const baselineVersion = readVersion(baselineTypes, VERSION_RE, `AI_TEMPLATE_SCHEMA_VERSION at ${baselineLabel}`);

if (constantVersion < baselineVersion) {
  console.error(
    `FAIL  AI_TEMPLATE_SCHEMA_VERSION went down since ${baselineLabel}: ${baselineVersion} → ${constantVersion}. ` +
    `A version never goes down.`,
  );
  process.exit(1);
}

if (changes.length > 0 && baselineVersion === constantVersion) {
  console.error(
    `FAIL  ${ASSET} removed a template or removed or retyped a field since ${baselineLabel} but AI_TEMPLATE_SCHEMA_VERSION is still ${constantVersion}:\n` +
    `${formattedChanges}\n` +
    `      Removing, renaming or retyping a template or a template field needs a new version; adding a template or a field does not. A ${baselineLabel} ` +
    `custom overlay would match this version, be accepted, and be read against a shape it\n` +
    `      no longer fits, with no warning and no fallback. Bump the constant in ${TYPES} and\n` +
    `      schemaVersion in ${ASSET}, then record the change in CHANGELOG.md.`,
  );
  process.exit(1);
}

if (baselineVersion !== constantVersion) {
  console.log(
    `PASS  AI_TEMPLATE_SCHEMA_VERSION bumped ${baselineVersion} → ${constantVersion} since ${baselineLabel}; ` +
    `an older custom file is ignored with a warning.` +
    (changes.length > 0 ? `\n${formattedChanges}` : ''),
  );
  process.exit(0);
}

console.log(`PASS  ${ASSET} changed since ${baselineLabel}; no template or field removed or retyped, schemaVersion ${assetVersion} stays.`);
