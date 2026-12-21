import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  isResponsesStrictSchemaRefusal,
  OPENAI_STRICT_SCHEMA_REFUSAL_CODES,
} from '../../../src/ai/providers/responsesProtocol';

const MODULE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../src/ai/providers/responsesProtocol.ts',
);

describe('responsesProtocol', () => {
  it('exports frozen Responses strict-schema refusal codes', () => {
    expect(Object.isFrozen(OPENAI_STRICT_SCHEMA_REFUSAL_CODES)).toBe(true);
    expect(OPENAI_STRICT_SCHEMA_REFUSAL_CODES).toEqual([
      'invalid_json_schema',
      'invalid_function_parameters',
    ]);
  });

  it('matches known Responses strict-schema refusal codes only', () => {
    expect(isResponsesStrictSchemaRefusal('invalid_json_schema')).toBe(true);
    expect(isResponsesStrictSchemaRefusal('invalid_function_parameters')).toBe(true);
    expect(isResponsesStrictSchemaRefusal('invalid_request_error')).toBe(false);
    expect(isResponsesStrictSchemaRefusal('')).toBe(false);
    expect(isResponsesStrictSchemaRefusal(null)).toBe(false);
    expect(isResponsesStrictSchemaRefusal(undefined)).toBe(false);
  });

  it('has zero import or require statements in source', () => {
    const source = readFileSync(MODULE_PATH, 'utf8');
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s+['"]/);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it.each(['browser', 'node'] as const)(
    'bundles cleanly for %s with no external dependencies',
    async (platform) => {
      const result = await esbuild.build({
        entryPoints: [MODULE_PATH],
        bundle: true,
        write: false,
        metafile: true,
        platform,
        format: 'esm',
      });
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(Object.keys(result.metafile.inputs)).toHaveLength(1);
      const outputs = Object.values(result.metafile.outputs);
      expect(outputs).toHaveLength(1);
      expect(outputs[0].imports).toEqual([]);
      expect(result.outputFiles[0].contents.byteLength).toBeGreaterThan(0);
    },
  );
});
