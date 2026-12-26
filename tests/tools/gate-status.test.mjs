// Covers how gate steps report a skipped comparison, when the template-version step may skip, and which
// template changes it demands a schemaVersion bump for.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyFastGate, isCi, SKIP_EXIT_CODE, stepOutcome } from './gate-status.mjs';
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

test('without a release tag or origin/main the check skips locally with a distinct status', () => withRepo((dir) => {
  const run = runCheck(dir);
  assert.equal(run.status, SKIP_EXIT_CODE, run.stdout + run.stderr);
  assert.match(run.stdout, /^SKIP /);
}));

test('without a release tag or origin/main the check fails under CI', () => withRepo((dir) => {
  const run = runCheck(dir, 'true');
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /^FAIL .*fetch/);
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

test('classifyFastGate scopes domains and escalates shared contracts and unknown paths', () => {
  assert.deepEqual(classifyFastGate([]), { full: false, domains: [], lintFiles: [], reason: 'no changed files' });
  assert.deepEqual(classifyFastGate(['src/ai/sm/smBase.ts']), { full: false, domains: ['ai'], lintFiles: ['src/ai/sm/smBase.ts'], reason: 'domain-scoped fast gate' });
  assert.deepEqual(classifyFastGate(['src/components/Graph.tsx']).domains, ['webview']);
  assert.deepEqual(classifyFastGate(['src/engine/shared/sqlReader.ts']).domains, ['parser']);
  assert.deepEqual(classifyFastGate(['src/engine/traceScope.ts']).domains, ['bfs']);
  assert.deepEqual(classifyFastGate(['src/host-vscode/adapter.ts']).domains, ['host']);
  assert.deepEqual(classifyFastGate(['docs/README.md', 'CHANGELOG.md']), { full: false, domains: ['docs'], lintFiles: [], reason: 'domain-scoped fast gate' });
  assert.deepEqual(classifyFastGate(['src/ai/sm/smBase.ts', 'src/components/Graph.tsx']).domains, ['ai', 'webview']);
  assert.deepEqual(classifyFastGate(['src/host-vscode/webview/index.tsx']).domains, ['host', 'webview']);
  for (const file of ['src/configCore.ts', 'src/engine/shared/sqlSpans.ts', 'src/engine/shared/lineageTrace.ts', 'src/engine/types.ts', 'src/engine/shared/bridgeContract.ts', 'src/engine/shared/chatContract.ts', 'src/engine/shared/explorationDepthContract.ts', 'src/utils/sql.ts', 'package.json', 'tests/tools/gate.mjs', 'something/new.ts']) {
    assert.equal(classifyFastGate([file]).full, true, file);
  }
});

test('gate.mjs rejects --base without a value or followed by a flag', () => {
  const gateScript = join(repoRoot, 'tests', 'tools', 'gate.mjs');
  for (const args of [['--fast', '--base'], ['--base', '--fast']]) {
    const run = spawnSync(process.execPath, [gateScript, ...args], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stderr, /USAGE: gate\.mjs/);
  }
});
