#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { NODE_TEST_ARGS, stepOutcome, UNIT_TEST_ARGS } from './gate-status.mjs';
import { nodeBin, npmCommand } from './npm-launcher.mjs';

/** Where a failing step's captured output is written, so a red gate stays diagnosable. */
const LOG_DIR = join('test-results', 'gate');
// Each unit suite also spawns workers. Keep builds off its CPUs on smaller runners.
const buildAndUnitConcurrency = availableParallelism() <= 4 ? 1 : 3;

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
const npmRun = (name, script, args = []) => ({ name, ...npmCommand(['run', script, ...args]) });

const PHASE_1_STATIC = [
  npmRun('typecheck', 'typecheck'),
  npmRun('typecheck:tests', 'typecheck:tests'),
  npmRun('typecheck:harness', 'typecheck:harness'),
  npmRun('lint', 'lint'),
  npmRun('knip (dead code)', 'knip'),
  { name: 'output template schema version', cmd: nodeBin, args: ['tests/tools/assert-template-schema-version.mjs'] },
  { name: 'test environment profiles', cmd: nodeBin, args: [...NODE_TEST_ARGS, 'tests/tools/load-test-env.test.mjs'] },
  {
    name: 'test tooling contracts',
    cmd: nodeBin,
    args: [...NODE_TEST_ARGS, 'tests/tools/gate-status.test.mjs'],
  },
  { name: 'unit project coverage', cmd: nodeBin, args: ['tests/tools/assert-unit-projects-cover-all.mjs'] },
  { name: 'no tracked scratch files', cmd: nodeBin, args: ['tests/tools/assert-no-tracked-scratch.mjs'] },
  { name: 'no new output truncation', cmd: nodeBin, args: ['tests/tools/assert-no-output-truncation.mjs'] },
];

const PHASE_2_BUILD_AND_UNIT = [
  npmRun('unit: core (+ core coverage floors)', 'coverage:core', ['--', ...UNIT_TEST_ARGS]),
  npmRun('unit: agent runtime', 'test:runtime', ['--', ...UNIT_TEST_ARGS]),
  npmRun('build + integration tsc', 'pretest:integration'),
  npmRun('build: core package', 'build:core-package'),
];

const PHASE_3_ARTIFACT_CHECKS = [
  { name: 'package contents', cmd: nodeBin, args: ['tests/tools/assert-package-contents.mjs'] },
  { name: 'no LangSmith in bundle', cmd: nodeBin, args: ['tests/tools/assert-no-langsmith.mjs'] },
  { name: 'third-party notices current', cmd: nodeBin, args: ['scripts/generate-third-party-notices.mjs', '--check'] },
];

const PHASES = [[PHASE_1_STATIC, 4], [PHASE_2_BUILD_AND_UNIT, buildAndUnitConcurrency], [PHASE_3_ARTIFACT_CHECKS, 2]];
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
  await runPhase(steps, concurrency);
}

const results = STEPS.map((step) => byName.get(step.name));

writeFileSync(process.env.TEST_SUMMARY_PATH ?? join(LOG_DIR, 'summary.json'),
  JSON.stringify({ steps: results.map(({ name, outcome }) => ({ name, outcome })) }));

const width = Math.max(...results.map((r) => r.name.length));
process.stdout.write(`\n${'='.repeat(width + 18)}\nGATE SUMMARY\n${'='.repeat(width + 18)}\n`);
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
