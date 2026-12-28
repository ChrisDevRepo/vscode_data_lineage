// Extension Development Host smoke lanes; see the Test section in docs/DEVELOPER_GUIDE.md.
//
// Test files are the tsconfig.integration.json output under `out/test/`, not the TypeScript sources.
import { defineConfig } from '@vscode/test-cli';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shared = {
  version: 'stable',
  launchArgs: ['--disable-extensions'],
  mocha: {
    ui: 'tdd',
    timeout: 60000,
    color: true,
    failZero: true,
    forbidOnly: true,
  },
};

// A fresh user-data-dir per run: Electron writes its caches into it, so only the settings seed
// is tracked and copied in, never the tracked fixture dir itself.
const killSwitchUserData = mkdtempSync(join(tmpdir(), 'dlv-kill-switch-'));
mkdirSync(join(killSwitchUserData, 'User'));
cpSync(
  fileURLToPath(new URL('./tests/fixtures/kill-switch-user-data/User/settings.json', import.meta.url)),
  join(killSwitchUserData, 'User', 'settings.json'),
);
process.on('exit', () => rmSync(killSwitchUserData, { recursive: true, force: true }));

export default defineConfig([
  {
    ...shared,
    label: 'bare-environment',
    files: 'out/test/tests/integration/bare-environment.test.js',
    // No model provider fixture or database extension is installed in this lane.
  },
  {
    ...shared,
    label: 'kill-switch',
    files: 'out/test/tests/integration/kill-switch.test.js',
    // No provider fixture and a seeded user-data-dir: the lane proves the ai.enabled=false branch
    // as a real user reaches it — settings on disk before activation, not flipped at runtime.
    launchArgs: ['--disable-extensions', `--user-data-dir=${killSwitchUserData}`],
  },
]);
