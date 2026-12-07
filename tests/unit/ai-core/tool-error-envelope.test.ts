/** Deterministic production tool-error-envelope contract. */
import { readToolError, isConsentGateRejection, makeRejection, rejectionFromZodError, renderFaults, renderRejection, repairHint, type Resend } from '../../../src/ai/support/toolErrorEnvelope';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

describe("tool-error-envelope", () => {
  it.each([
    ['detail; the reason falls back to the code', { code: 'out_col_not_tracked', detail: { expected: 'a', got: 'b' } }, 'out_col_not_tracked'],
    ['detail with its ids', { code: 'x', detail: { next_action: 'start_exploration', ids: ['a'] } }, 'x'],
    ['structured detail is kept for the bounded retry projection', { code: 'column_self_loop', detail: [{ id: 'vwraworders', path: 'column_flow.0.upstream_columns.0', reason: 'self loop' }] }, 'column_self_loop'],
  ])('readToolError: a makeRejection output round-trips through JSON: %s', (_name, input, reason) => {
    expect(readToolError(JSON.parse(JSON.stringify(makeRejection(input))))).toEqual({ ...input, reason });
  });

  it("readToolError: an object carrying an unrecognized key is not a rejection", () => {
    expect(readToolError({ code: 'x', reason: 'y', extra: 1 })).toBeNull();
  });

  it("typed fields ride the rejection, never a walk over detail", () => {
    const made = makeRejection({
      code: 'validation',
      issuePaths: ['sections.0.body', 'not a path!', 'sections.0.body', 'summary'],
      entryIds: ['[dbo].[a]'],
    });
    expect(made.issuePaths, 'paths: grammar-checked and deduped at the source').toEqual(['sections.0.body', 'summary']);
    const r = readToolError(JSON.parse(JSON.stringify(made)));
    expect(r!.entryIds).toEqual(['[dbo].[a]']);
    expect(makeRejection({ code: 'x', issuePaths: Array.from({ length: 40 }, (_, i) => `p${i}`) }).issuePaths, 'every path is kept').toHaveLength(40);
  });

  it("a payload without a code and reason is not a rejection", () => {
    expect(readToolError({ ok: true, nodes: [] }) === null, 'success payload → null').toBe(true);
    expect(readToolError({}) === null, 'empty object → null').toBe(true);
    expect(readToolError(null) === null, 'null → null').toBe(true);
    expect(readToolError('a string') === null, 'non-object → null').toBe(true);
  });

  it("the consent gate is separable from a real rejection", () => {
    const gate = readToolError(makeRejection({ code: 'action_required' }));
    expect(gate !== null, 'gate envelope parses as a rejection shape').toBe(true);
    expect(isConsentGateRejection(gate!.code), 'action_required is the consent gate').toBe(true);
    const failure = readToolError(makeRejection({ code: 'validation' }));
    expect(!isConsentGateRejection(failure!.code), 'a validation failure is not a gate').toBe(true);
  });


  describe('rejectionFromZodError: invalid_union', () => {
    const levelsSchema = z.union([z.number().int().min(0), z.literal('all')]);
    const sideSchema = z.object({ levels: levelsSchema, exactness: z.enum(['exact', 'approximate']) }).strict();
    const depth = z.object({ upstream: sideSchema, downstream: sideSchema }).strict();
    const union = (...variants: [z.ZodObject, z.ZodObject]) => z.union(variants);
    const reject = (schema: z.ZodType, payload: unknown) => {
      const result = schema.safeParse(payload);
      expect(result.success, 'the payload fails every variant').toBe(false);
      if (result.success) throw new Error('unreachable');
      return rejectionFromZodError(result.error, { code: 'invalid_tool_input', input: payload });
    };

    it('a lone missing field is named by its path once, however many variants share the verdict', () => {
      const provider = union(
        z.object({ analysisMode: z.literal('bb'), depth }).strict(),
        z.object({ analysisMode: z.literal('ct'), depth, targetColumns: z.array(z.string()) }).strict(),
      );
      const rejection = reject(provider, { analysisMode: 'bb', depth: { upstream: { exactness: 'exact' }, downstream: { levels: 2, exactness: 'exact' } } });
      expect(rejection.issuePaths).toEqual(['depth.upstream.levels', 'analysisMode', 'targetColumns']);
      expect(rejection.reason.match(/\/depth\/upstream\/levels/g)).toHaveLength(1);
    });

    it('a branch naming several fields lists their paths comma-joined', () => {
      const provider = union(
        z.object({ origin: z.string(), classification: z.string(), analysisMode: z.literal('bb') }).strict(),
        z.object({ origin: z.string(), classification: z.string(), analysisMode: z.literal('ct'), targetColumns: z.array(z.string()) }).strict(),
      );
      const rejection = reject(provider, {});
      expect(rejection.issuePaths).toEqual(['origin', 'classification', 'analysisMode', 'targetColumns']);
      expect(rejection.reason).toContain('/origin, /classification, /analysisMode');
    });
  });

  describe('rejectionFromZodError: a present value outside its enum', () => {
    const flowSchema = z.object({
      verdict: z.enum(['pass', 'fail']),
      flow: z.array(z.object({ out: z.literal('Qty'), src: z.string() }).strict()).optional(),
      pair: z.array(z.object({ out: z.enum(['a', 'b']) }).strict()).min(2).optional(),
    }).strict();
    const nullablePair = z.object({ pair: z.array(z.object({ out: z.enum(['a', 'b']) }).strict()).min(2).nullable() }).strict();
    const reject = (schema: z.ZodType, payload: unknown, resend?: Resend) => {
      const result = schema.safeParse(payload);
      expect(result.success, 'the payload violates an enum').toBe(false);
      if (result.success) throw new Error('unreachable');
      return rejectionFromZodError(result.error, { code: 'invalid_input', input: payload, schema, resend });
    };
    const pass = { verdict: 'pass' };

    // Each row: the faults the backend states (allowed `values`, the `taken` ones another entry
    // holds), then the allowed values the hint offers (`offers`) and the ones it never offers
    // (`never`).
    it.each([
      ['every allowed value is taken by another entry: no value is offered', flowSchema, { ...pass, flow: [{ out: 'Qty', src: 'x' }, { out: 'Other', src: 'y' }, { out: 'More', src: 'z' }] },
        [{ path: 'flow.1.out', code: 'enum', values: ['Qty'], taken: ['Qty'], listed: 3 }, { path: 'flow.2.out', code: 'enum', values: ['Qty'], taken: ['Qty'], listed: 3 }],
        ['/flow'], ['"Qty"']],
      ['a top-level required field offers every allowed value', flowSchema, { verdict: 'maybe' },
        [{ path: 'verdict', code: 'enum', values: ['pass', 'fail'] }],
        ['/verdict', '"pass"', '"fail"'], []],
      ['an entry the array minimum forbids dropping is offered the free value only', flowSchema, { ...pass, pair: [{ out: 'a' }, { out: 'z' }] },
        [{ path: 'pair.1.out', code: 'enum', values: ['a', 'b'], taken: ['a'], listed: 2 }],
        ['/pair/1/out', '"b"'], ['"a"']],
      ['flagged entries that cannot all be dropped within the minimum are offered the free value only', flowSchema, { ...pass, pair: [{ out: 'a' }, { out: 'y' }, { out: 'z' }] },
        [{ path: 'pair.1.out', code: 'enum', values: ['a', 'b'], taken: ['a'], listed: 3 }, { path: 'pair.2.out', code: 'enum', values: ['a', 'b'], taken: ['a'], listed: 3 }],
        ['/pair/1/out', '/pair/2/out', '"b"'], ['"a"']],
      ['a nullable array at its minimum is offered the free value only', nullablePair, { pair: [{ out: 'a' }, { out: 'z' }] },
        [{ path: 'pair.1.out', code: 'enum', values: ['a', 'b'], taken: ['a'], listed: 2 }],
        ['/pair/1/out', '"b"'], ['"a"']],
      ['entries holding no accepted value offer the allowed value', flowSchema, { ...pass, flow: [{ out: 'Other', src: 'y' }, { out: 'More', src: 'z' }] },
        [{ path: 'flow.0.out', code: 'enum', values: ['Qty'] }, { path: 'flow.1.out', code: 'enum', values: ['Qty'] }],
        ['/flow/0/out', '/flow/1/out', '"Qty"'], []],
    ])('%s', (_name, schema, payload, errors, offers, never) => {
      const rejection = reject(schema, payload);
      expect(rejection.errors?.map(({ example: _example, ...error }) => error)).toEqual(errors);
      // Feedback 3's example is a value the schema accepts there, never one another entry holds.
      for (const error of rejection.errors ?? []) if (error.example) expect(error.values?.filter(value => !error.taken?.includes(value))).toContain(error.example.value);
      expect(rejection.issuePaths).toEqual(errors.map((error) => error.path));
      for (const text of offers) expect(rejection.hint).toContain(text);
      for (const text of never) expect(rejection.hint).not.toContain(text);
      expect(rejection.reason, 'the allowed values are stated once, in the hint').not.toContain(JSON.stringify(errors[0].values![0]));
    });

    it('a held draft\'s resend instruction follows the repair hint and leaves the allowed values in the reason', () => {
      const resend = repairHint('unheld', { at: '/sections/0', count: 1 });
      const rejection = reject(flowSchema, { verdict: 'maybe' }, resend);
      expect(rejection.hint?.endsWith(` ${resend}`), 'the resend closes the hint').toBe(true);
      expect(rejection.hint?.slice(0, -resend.length - 1), 'a repair hint precedes it').toMatch(/\S$/);
      expect(rejection.reason).toContain('"pass"');
      expect(rejection.reason).toContain('"fail"');
    });

    it('an absent enum field lists its allowed values on the reason line, not in a value hint', () => {
      const rejection = reject(flowSchema, {});
      expect(rejection.errors).toEqual([{ path: 'verdict', code: 'missing', values: ['pass', 'fail'], example: { path: 'verdict', value: 'pass' } }]);
      expect(rejection.reason).toContain('"pass"');
      expect(rejection.reason).toContain('"fail"');
      expect(rejection.hint).toBeUndefined();
    });
  });

  describe('rejectionFromZodError: a mistyped value', () => {
    const sized = z.object({ notes: z.array(z.string()).max(8).optional(), title: z.string().max(8).optional() });
    const lists = z.object({ flow: z.array(z.object({ out: z.string() })), title: z.string() });
    const nested = z.object({ sections: z.object({ technical: z.string() }), flow: z.array(z.object({ out: z.string() })) });
    const stated = (path: string, code: string, type: string) => [{ path, code, types: [type], stated: true as const }];

    // The code is the type fault for text that parses and json_text for text that does not; the
    // needed type comes from the schema, never from the text's first character. The reason alone
    // carries each fault.
    it.each([
      ['a string sent for a bounded array states the type fault only, no size fault', sized, { notes: 'Ignore logging-related objects' }, stated('notes', 'type', 'array'), ['notes']],
      ['a list sent as an object', lists, { flow: { out: 'a' }, title: 't' }, stated('flow', 'type', 'array'), ['flow']],
      ['a list sent as text that parses', lists, { flow: '[{"out":"a"}]', title: 't' }, stated('flow', 'type', 'array'), ['flow']],
      ['a mistyped scalar is not stated', lists, { flow: [], title: 5 }, [{ path: 'title', code: 'type', types: ['string'] }], ['title']],
      ['an array text sent for an object needs an object', nested, { sections: '[{"technical":"x"}]', flow: [{ out: 'a' }] }, stated('sections', 'type', 'object'), ['sections']],
      ['an object text sent for an array needs an array', nested, { sections: { technical: 'x' }, flow: '{"out":"a"}' }, stated('flow', 'type', 'array'), ['flow']],
      ['an object text cut off inside a string is json_text', nested, { sections: '{"technical":"cut', flow: [{ out: 'a' }] }, stated('sections', 'json_text', 'object'), ['sections']],
      ['an array text with a raw line break is json_text', nested, { sections: { technical: 'x' }, flow: '[{"out":"a\nb"}]' }, stated('flow', 'json_text', 'array'), ['flow']],
      ['an object text cut off between values is json_text', nested, { sections: '{"technical":"cut"', flow: [{ out: 'a' }] }, stated('sections', 'json_text', 'object'), ['sections']],
    ])('%s', (_name, schema, input, errors, issuePaths) => {
      const rejection = rejectionFromZodError(schema.safeParse(input).error!, { code: 'invalid_input', input, schema });
      expect(rejection.errors).toEqual(errors);
      expect(rejection.issuePaths).toEqual(issuePaths);
      expect(renderFaults(rejection, () => schema), 'the reason line is the only fault line').toEqual([]);
    });

    it('a size violation on a value of the right type is still reported', () => {
      const input = { notes: Array.from({ length: 9 }, () => 'n'), title: 'nine char' };
      const rejection = rejectionFromZodError(sized.safeParse(input).error!, { code: 'invalid_tool_input', input, schema: sized });
      expect(rejection.errors).toEqual([
        { path: 'notes', code: 'size', bound: { keyword: 'maxItems', limit: 8, sent: 9 } },
        { path: 'title', code: 'size', bound: { keyword: 'maxLength', limit: 8, sent: 9 } },
      ]);
    });

    it('a repair for cut-off text names the closer it needs', () => {
      const closer = (technical: string) => rejectionFromZodError(nested.safeParse({ sections: technical, flow: [{ out: 'a' }] }).error!, { code: 'invalid_input', input: { sections: technical, flow: [{ out: 'a' }] }, schema: nested }).reason;
      expect(closer('{"technical":"cut')).toContain('`"}`');
      expect(closer('{"technical":"cut"')).toContain('`}`');
      expect(closer('{"technical":"cut"')).not.toContain('`"}`');
    });
  });

  // The resend rule names the failed fields and the fields with an empty form (null, "" or []) the
  // parse schema rejects; a served-required field that accepts its empty form is never named,
  // whatever the tool (no per-tool list).
  describe('renderRejection: the resend rule names only owed fields', () => {
    const schema = z.object({
      origin: z.string().min(1),
      depth: z.number(),
      mode: z.enum(['a', 'b']),
      mission: z.string().nullable(),
      tags: z.array(z.string()),
      ids: z.array(z.string()).min(1),
      sections: z.array(z.string()).refine(list => list.length > 0, 'at least one'),
      note: z.string().nullable(),
    }).strict();
    const render = (failedPath: string, held: string[] = []) => renderRejection(
      makeRejection({ code: 'validation', issuePaths: [failedPath], held }),
      { toolName: 'lineage_x', schema: () => schema, stepEnding: new Set() },
      1,
    ).split('\n');

    it('nothing held: the failed field and the fields that reject their empty form', () => {
      expect(render('mission')).toContain('Nothing is held: resend the full call with /mission, /origin, /ids, /sections.');
    });

    it('a field with no empty form (number, enum) is named only when it failed', () => {
      expect(render('depth')).toContain('Nothing is held: resend the full call with /depth, /origin, /ids, /sections.');
    });

    it('held: the required clause lists the same fields', () => {
      expect(render('mission', ['/note'])).toContain('Required fields: /mission, /origin, /ids, /sections; held fields may be omitted or resent: /note.');
    });
  });
});
