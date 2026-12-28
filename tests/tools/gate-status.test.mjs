// Covers how gate steps report a skipped comparison, when the template-version step may skip, and which
// template changes it demands a schemaVersion bump for.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isCi, SKIP_EXIT_CODE, stepOutcome, NODE_TEST_ARGS, UNIT_TEST_ARGS } from './gate-status.mjs';
import { structureDiff, templateStructure } from './templateStructure.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(repoRoot, 'tests', 'tools', 'assert-template-schema-version.mjs');
const DEFINITIONS = 'src/ai/prompting/outputDefinitions.generated.json';
const TRACKED = ['assets/aiOutputTemplates.yaml', 'src/ai/session/types.ts', DEFINITIONS];

test('step outcome distinguishes pass, skip and failure', () => {
  assert.equal(stepOutcome(0), 'PASS');
  assert.equal(stepOutcome(SKIP_EXIT_CODE), 'SKIP');
  assert.equal(stepOutcome(1), 'FAIL');
  assert.equal(stepOutcome(null), 'FAIL');
});

/** Runs the given vitest files, written to a throwaway root, with the arguments of the gate's unit steps. */
function runUnitStep(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'dlv-gate-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'scratch.test.js'), source);
  const env = { ...process.env };
  delete env.CI;
  const vitest = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
  const args = [vitest, 'run', '--root', dir, '--globals', '--maxWorkers=1', ...UNIT_TEST_ARGS];
  return spawnSync(process.execPath, args, { cwd: repoRoot, env, encoding: 'utf8' });
}

for (const [name, source, status, named] of [
  ['passes when every test runs', "test('runs', () => {});", 0, []],
  ['fails on a skipped or todo test and names it',
    "test('runs', () => {});\ntest.skip('left out', () => {});\ntest.todo('not written');",
    1, [/left out/, /not written/]],
  ['fails on a focused test and names it', "test.only('focused alone', () => {});", 1, [/focused alone/]],
]) test(`a unit step of the gate ${name}`, (t) => {
  const run = runUnitStep(t, source);
  assert.equal(run.status, status, run.stdout + run.stderr);
  for (const pattern of named) assert.match(run.stdout + run.stderr, pattern);
});

test('a node test step of the gate fails on a skipped or todo test and names it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dlv-gate-node-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'scratch.test.mjs');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (body) => {
    writeFileSync(file, `import test from 'node:test';\n${body}`);
    return spawnSync(process.execPath, [...NODE_TEST_ARGS, file], { env, encoding: 'utf8' });
  };
  assert.equal(run("test('runs', () => {});").status, 0);
  const skipped = run("test.skip('left out', () => {});\ntest.todo('not written');");
  assert.equal(skipped.status, 1, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /left out[\s\S]*not written/);
});

test('the window lanes fail on zero tests or a focused test', async () => {
  const { default: lanes } = await import('../../.vscode-test.mjs');
  assert.ok(lanes.length > 0);
  for (const { label, mocha } of lanes) assert.deepEqual([mocha.failZero, mocha.forbidOnly], [true, true], label);
});

test('the integration build removes compiled tests of an earlier run before it compiles', (t) => {
  const { scripts } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const steps = scripts['pretest:integration'].split(' && ');
  const clean = steps.findIndex((step) => step.startsWith('node -e '));
  assert.ok(clean >= 0 && clean < steps.findIndex((step) => step.startsWith('tsc ')), steps.join(' && '));
  const dir = mkdtempSync(join(tmpdir(), 'dlv-gate-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'out', 'test'), { recursive: true });
  writeFileSync(join(dir, 'out', 'test', 'deleted.test.js'), '');
  assert.equal(spawnSync(steps[clean], { cwd: dir, shell: true }).status, 0);
  assert.equal(existsSync(join(dir, 'out', 'test')), false);
});

test('CI detection follows the conventional CI variable', () => {
  assert.equal(isCi({}), false);
  assert.equal(isCi({ CI: '' }), false);
  assert.equal(isCi({ CI: 'false' }), false);
  assert.equal(isCi({ CI: '0' }), false);
  assert.equal(isCi({ CI: 'true' }), true);
  assert.equal(isCi({ CI: '1' }), true);
});

/** A throwaway repository holding the template-version inputs, with no remote or tags. */
function withRepo(run) {
  const dir = mkdtempSync(join(tmpdir(), 'dlv-gate-'));
  try {
    for (const path of TRACKED) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      copyFileSync(join(repoRoot, path), join(dir, path));
    }
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=gate', '-c', 'user.email=gate@example.invalid', 'commit', '-q', '-m', 'baseline');
    return run(dir, git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCheck(cwd, ci) {
  const env = { ...process.env };
  delete env.CI;
  if (ci !== undefined) env.CI = ci;
  return spawnSync(process.execPath, [SCRIPT], { cwd, env, encoding: 'utf8' });
}

for (const [outcome, ci, status, stream, line] of [
  ['skips locally with a distinct status', undefined, SKIP_EXIT_CODE, 'stdout', /^SKIP /],
  ['fails under CI', 'true', 1, 'stderr', /^FAIL .*fetch/],
]) test(`without a release tag or origin/main the check ${outcome}`, () => withRepo((dir) => {
  const run = runCheck(dir, ci);
  assert.equal(run.status, status, run.stdout + run.stderr);
  assert.match(run[stream], line);
}));

test('a stale generated fallback fails before checking the release baseline', () => withRepo((dir) => {
  writeFileSync(join(dir, DEFINITIONS), '{}\n');
  const run = runCheck(dir);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /--write-definitions/);
}));

test('with origin/main present the comparison runs and passes', () => withRepo((dir, git) => {
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const run = runCheck(dir, 'true');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^PASS .*unchanged since origin\/main/);
}));

/** Runs the check on a repository whose baseline and working asset are the real asset plus these extra templates. */
function runWithTemplates(baselineExtra, currentExtra) {
  return withRepo((dir, git) => {
    const asset = join(dir, TRACKED[0]);
    const original = readFileSync(asset, 'utf8');
    writeFileSync(asset, `${original}\n${baselineExtra}`);
    git('add', '.');
    git('-c', 'user.name=gate', '-c', 'user.email=gate@example.invalid', 'commit', '-q', '-m', 'baseline templates');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(asset, `${original}\n${currentExtra}`);
    return runCheck(dir, 'true');
  });
}

const FIELDS = 'legacy:\n  instruction: text\n  stages: [active]\n';

const HEAD = 'legacy:\n  instruction: text\n';
const BUMP_CASES = [
  ['a removed template demands a schemaVersion bump', FIELDS, '', 1, 'stderr', /- legacy$/m],
  ['an added template needs no schemaVersion bump', '', FIELDS, 0, 'stdout', /^PASS /],
  ['an added field needs no schemaVersion bump', HEAD, FIELDS, 0, 'stdout', /^PASS /],
  ['a removed field demands a schemaVersion bump', FIELDS, HEAD, 1, 'stderr', /- legacy\.stages: array/],
  ['a retyped field demands a schemaVersion bump', FIELDS, `${HEAD}  stages: active\n`, 1, 'stderr', /~ legacy\.stages: array → string/],
];

for (const [name, baseline, current, status, stream, pattern] of BUMP_CASES) {
  test(name, () => {
    const run = runWithTemplates(baseline, current);
    assert.equal(run.status, status, run.stdout + run.stderr);
    assert.match(run[stream], pattern);
  });
}

test('a removed definitions key demands a schemaVersion bump', () => {
  const structure = (text) => templateStructure(`definitions:\n${text}`);
  const before = structure('  a: {text: x}\n  b: {text: y}\n');
  assert.deepEqual(structureDiff(before, structure('  a: {text: x}\n')), ['- definitions.b: object']);
  assert.deepEqual(structureDiff(before, structure('  a: {text: x}\n  b: {text: y}\n  c: {text: z}\n')), []);
});
