import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

const ENV_FILE = resolve('.env');

/**
 * Loads optional test environment values from `.env` into `env`.
 *
 * Existing non-empty process values take precedence over `.env`. The AI_TEST_* entry is validated
 * by its owner, `aiTestEntry` in tests/harness/cli.ts. Secrets are never returned or logged.
 */
export function loadTestEnv({ env = process.env, envFile = ENV_FILE } = {}) {
  let source;
  try {
    source = readFileSync(envFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const [key, value] of Object.entries(parseEnv(source))) {
    if (!hasValue(env[key])) env[key] = value;
  }
}

function hasValue(value) {
  return typeof value === 'string' && value.trim().length > 0;
}
