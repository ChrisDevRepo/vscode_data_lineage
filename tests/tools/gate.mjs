#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyFastGate, stepOutcome } from './gate-status.mjs';
import { nodeBin, npmCommand } from './npm-launcher.mjs';

/** Where a failing step's captured output is written, so a red gate stays diagnosable. */
const LOG_DIR = join('test-results', 'gate');

/**
 * Runs one step, buffering its output so parallel steps do not interleave.
 *
 * @param step - Step descriptor.
 * @returns Exit status, spawn error, and the combined output.
 */
function runStep(step) {
  return new Promise((resolve) => {
    const child = spawn(step.cmd, step.args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let output = '';
    const capture = (stream) => stream.on('data', (chunk) => {
      output += chunk;
    });
    capture(child.stdout);
    capture(child.stderr);
    child.on('error', (error) => resolve({ status: null, error, output }));
    child.on('close', (status) => resolve({ status, error: null, output }));
  });
}

/** One gate step that runs an npm script by name. See npm-launcher.mjs for the spawn form. */
const npmRun = (name, script) => ({ name, ...npmCommand(['run', script]) });

const HYGIENE_STEPS = [
  { name: 'output template schema version', cmd: nodeBin, args: ['tests/tools/assert-template-schema-version.mjs'] },
  { name: 'no tracked scratch files', cmd: nodeBin, args: ['tests/tools/assert-no-tracked-scratch.mjs'] },
  { name: 'no new output truncation', cmd: nodeBin, args: ['tests/tools/assert-no-output-truncation.mjs'] },
];

const PHASE_1_STATIC = [
  npmRun('typecheck', 'typecheck'),
  npmRun('typecheck:tests', 'typecheck:tests'),
  npmRun('typecheck:harness', 'typecheck:harness'),
  npmRun('lint', 'lint'),
  npmRun('knip (dead code)', 'knip'),
  HYGIENE_STEPS[0],
  { name: 'test environment profiles', cmd: nodeBin, args: ['--test', 'tests/tools/load-test-env.test.mjs'] },
  {
    name: 'test tooling contracts',
    cmd: nodeBin,
    args: ['--test', 'tests/tools/gate-status.test.mjs'],
  },
  { name: 'unit project coverage', cmd: nodeBin, args: ['tests/tools/assert-unit-projects-cover-all.mjs'] },
  HYGIENE_STEPS[1],
  HYGIENE_STEPS[2],
];

const PHASE_2_BUILD_AND_UNIT = [
  npmRun('unit: core (+ core coverage floors)', 'coverage:core'),
  npmRun('unit: agent runtime', 'test:runtime'),
  npmRun('build + integration tsc', 'pretest:integration'),
];

const PHASE_3_ARTIFACT_CHECKS = [
  { name: 'package contents', cmd: nodeBin, args: ['tests/tools/assert-package-contents.mjs'] },
  { name: 'no LangSmith in bundle', cmd: nodeBin, args: ['tests/tools/assert-no-langsmith.mjs'] },
  { name: 'third-party notices current', cmd: nodeBin, args: ['scripts/generate-third-party-notices.mjs', '--check'] },
];

/** Collects repo-relative changed files against `baseRef` (plus dirty working-tree paths). Returns `null` when either Git read fails. */
function changedFilesSince(baseRef = 'HEAD~1') {
  const tryGit = (...args) => {
    try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return null; }
  };
  const diff = tryGit('diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${baseRef}...HEAD`, '--');
  const status = tryGit('status', '--porcelain', '-z', '--untracked-files=all');
  if (diff === null || status === null) return null;
  const committed = diff.split('\0');
  const statusTokens = status.split('\0');
  const dirty = [];
  for (let i = 0; i < statusTokens.length; i += 1) {
    const entry = statusTokens[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    dirty.push(entry.slice(3));
    if ((code.includes('R') || code.includes('C')) && statusTokens[i + 1]) {
      dirty.push(statusTokens[++i]);
    }
  }
  return [...new Set([...committed, ...dirty].map((s) => s.trim()).filter(Boolean))];
}

function parseArgs(argv) {
  const fast = argv.includes('--fast');
  const baseIdx = argv.indexOf('--base');
  if (baseIdx >= 0) {
    const value = argv[baseIdx + 1];
    if (!value || value.startsWith('-')) {
      process.stderr.write('USAGE: gate.mjs [--fast] [--base REF]\n');
      process.exit(2);
    }
    return { fast, base: value };
  }
  return { fast, base: undefined };
}

function buildFastPlan(base) {
  const changed = changedFilesSince(base);
  if (changed === null) return { full: true, reason: `could not determine changes against ${base ?? 'HEAD~1'}`, phases: [] };
  const plan = classifyFastGate(changed);
  if (plan.full) return { full: true, reason: plan.reason, phases: [] };
  if (plan.domains.length === 0 || plan.domains.every((d) => d === 'docs')) {
    return { full: false, mode: 'docs-only', domains: plan.domains, phases: [[HYGIENE_STEPS, 3]] };
  }
  const has = (d) => plan.domains.includes(d);
  const existingLint = plan.lintFiles.filter((file) => existsSync(file));
  const phase1 = [
    npmRun('typecheck', 'typecheck'),
    ...(changed.some((f) => f.startsWith('tests/unit/')) ? [npmRun('typecheck:tests', 'typecheck:tests')] : []),
    ...(changed.some((f) => f.startsWith('tests/harness/')) ? [npmRun('typecheck:harness', 'typecheck:harness')] : []),
    ...(existingLint.length > 0 ? [{ name: `lint (${existingLint.length} changed file(s))`, cmd: nodeBin, args: ['node_modules/eslint/bin/eslint.js', ...existingLint] }] : []),
    ...HYGIENE_STEPS,
  ];
  const scripts = new Map();
  if (has('parser')) { scripts.set('unit: parser', 'test:parser'); scripts.set('unit: bfs', 'test:bfs'); }
  if (has('bfs')) scripts.set('unit: bfs', 'test:bfs');
  if (has('ai')) { scripts.set('unit: agent runtime', 'test:runtime'); scripts.set('unit: bfs', 'test:bfs'); }
  if (has('webview')) { scripts.set('unit: webview', 'test:webview'); scripts.set('build: webview', 'build:webview'); }
  if (has('host')) { scripts.set('unit: bfs', 'test:bfs'); scripts.set('build + integration tsc', 'pretest:integration'); }
  const phase2 = [...scripts.entries()].map(([name, script]) => npmRun(name, script));
  return { full: false, mode: 'fast', domains: plan.domains, phases: [[phase1, 4], [phase2, 3]] };
}

const { fast, base } = parseArgs(process.argv.slice(2));
const fastPlan = fast ? buildFastPlan(base) : null;
if (fast && fastPlan.full) process.stdout.write(`FAST GATE: escalating to full 17-step gate (${fastPlan.reason})\n`);
const PHASES = fast && !fastPlan.full
  ? fastPlan.phases
  : [[PHASE_1_STATIC, 4], [PHASE_2_BUILD_AND_UNIT, 3], [PHASE_3_ARTIFACT_CHECKS, 2]];
const STEPS = PHASES.flatMap(([steps]) => steps);

mkdirSync(LOG_DIR, { recursive: true });

const byName = new Map();

/** Runs independent steps with bounded concurrency and reports each as it finishes. */
async function runPhase(steps, concurrency) {
  let next = 0;
  const worker = async () => {
    while (next < steps.length) {
      const step = steps[next++];
      const started = Date.now();
      const run = await runStep(step);
      const outcome = run.error ? 'FAIL' : stepOutcome(run.status);
      const ok = outcome !== 'FAIL';
      let logPath = '';
      if (!ok) {
        logPath = join(LOG_DIR, `${step.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.log`);
        writeFileSync(logPath, run.output, 'utf8');
      }
      const result = {
        name: step.name,
        outcome,
        ok,
        logPath,
        note: run.error ? `did not start: ${run.error.message}`
          : run.status === null ? 'killed by signal'
          : !ok && step.viaShim ? 'ran via the PATH npm shim'
          : '',
        seconds: ((Date.now() - started) / 1000).toFixed(1),
      };
      byName.set(step.name, result);
      process.stdout.write(`${result.outcome}  ${result.name}  ${result.seconds}s\n`);
      if (!ok && run.output) process.stdout.write(`${run.output}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, worker));
}

for (const [steps, concurrency] of PHASES) {
  if (steps.length > 0) await runPhase(steps, concurrency);
}

const results = STEPS.map((step) => byName.get(step.name));

writeFileSync(process.env.TEST_SUMMARY_PATH ?? join(LOG_DIR, 'summary.json'),
  JSON.stringify({ steps: results.map(({ name, outcome }) => ({ name, outcome })) }));

const width = Math.max(...results.map((r) => r.name.length));
const heading = fast && !fastPlan.full
  ? `FAST GATE SUMMARY (${fastPlan.mode}: ${fastPlan.domains.join(', ') || 'none'})`
  : 'GATE SUMMARY';
process.stdout.write(`\n${'='.repeat(width + 18)}\n${heading}\n${'='.repeat(width + 18)}\n`);
for (const r of results) {
  const note = r.note ? `  (${r.note})` : '';
  const log = r.logPath ? `  → ${r.logPath}` : '';
  process.stdout.write(`${r.outcome}  ${r.name.padEnd(width)}  ${r.seconds}s${note}${log}\n`);
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.outcome === 'SKIP');
process.stdout.write(`${'='.repeat(width + 18)}\n`);
process.stdout.write(
  `${results.length - failed.length - skipped.length}/${results.length} green`
  + `${skipped.length > 0 ? `, ${skipped.length} skipped (not verified)` : ''}\n`,
);
process.stdout.write('MODEL CALLS: 0 — every step above is deterministic; nothing here infers.\n');
process.stdout.write(
  'Additional checks: npm run test:edh exercises the VS Code host with no model provider; '
  + 'npm run test:ai:headless optionally calls a configured provider. '
  + 'Review model answer correctness against the source SQL and graph. See docs/DEVELOPER_GUIDE.md.\n',
);

process.exit(failed.length === 0 ? 0 : 1);
