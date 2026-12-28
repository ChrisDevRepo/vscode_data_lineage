import { describe, expect, it, vi } from 'vitest';
import { TurnEventSink } from '../../../src/ai/runtime/turnEventSink';

const graph = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock('../../../src/ai/agent/graph', () => ({
  buildAgentGraph: (...args: unknown[]) => {
    graph.build(...args);
    return { graph: { invoke: vi.fn() }, settleRunningNodes: vi.fn() };
  },
  turnRecursionLimit: () => 50,
}));

import { AgentRuntime } from '../../../src/ai/host/agentRuntime';
import { createConfiguredModelPort, type ModelPortSources } from '../../../src/ai/providers/modelPortFactory';
import { validateHostRequest } from '../../../src/ai/providers/hostRequest';
import { createNamedModelPort } from '../../../src/ai/providers/namedProviders';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { NO_REDIRECT, ownProviderState } from '../../../src/ai/providers/openAiTransport';
import { parseModelEntries, type NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { noteKey } from '../../../src/ai/tools/toolSchemas';
import type { HostEnvironment } from '../../../src/ports';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * The host states where it runs (`environment`); the core never probes `self`. The test process
 * has no `self`, so a `browser` value that takes effect proves the option, not the global, decides.
 */
const BASE = { id: 'e', name: 'E', requestBody: { model: 'm' } };
const entryOf = (raw: object): NamedModelEntry => parseModelEntries([{ ...BASE, ...raw }]).entries[0] as NamedModelEntry;
const budget = shippedTurnBudget(1000);

describe('agent runtime gate wait', () => {
  const waitFor = (environment: HostEnvironment, segment?: object) => {
    graph.build.mockClear();
    new AgentRuntime({
      threadId: 't', getSession: () => ({}) as never, model: { budget: { exploration: { maxRounds: 3 } } } as never,
      registry: {} as never, sink: new TurnEventSink(() => undefined), environment, segment: segment as never,
    });
    return graph.build.mock.calls[0]![1];
  };

  it.each<[string, HostEnvironment, object | undefined, string]>([
    ['waits in the graph on a browser host', 'browser', undefined, 'function'],
    ['leaves the native interrupt on the node environment', 'node', undefined, 'undefined'],
    ['leaves a segmented turn to the native interrupt even in a browser', 'browser', { threadId: 't', binding: 'b' }, 'undefined'],
  ])('%s', (_title, environment, segment, kind) => {
    expect(typeof waitFor(environment, segment)).toBe(kind);
  });
});

describe('stored credentials by environment', () => {
  const sources = (environment: HostEnvironment) => ({
    provider: 'api-key' as const, environment, models: [{ ...BASE, provider: 'openai' }], secrets: { get: vi.fn(async () => 'sk-test') },
  });

  it('refuses a stored key on a browser host', async () => {
    await expect(createConfiguredModelPort(sources('browser'), { entryId: 'e', budget }))
      .rejects.toMatchObject({ code: 'no_permission', message: 'Browser inference requires a host-authorized transport.' });

    const entry = entryOf({ provider: 'openai', requestBody: { model: 'm', max_output_tokens: 100, temperature: 0.2, metadata: { trace: 'fixture' } } });
    const body = { ...entry.requestBody, input: [{ type: 'message', role: 'user', content: 'go' }] };
    const serialized = { method: 'POST', path: '/v1/responses', body };
    expect(validateHostRequest(entry, serialized)).toEqual(serialized);
    expect(() => validateHostRequest(entry, { ...serialized, body: { ...body, temperature: 0.3 } })).toThrow();
    const metadata = JSON.parse('{"trace":"fixture","__proto__":{}}');
    expect(() => validateHostRequest(entry, { ...serialized, body: { ...body, metadata } })).toThrow();
  });

  it('reads the stored key on the node environment', async () => {
    const configured = sources('node');
    const port = await createConfiguredModelPort(configured, { entryId: 'e', budget });
    expect(port.identity).toMatchObject({ id: 'e' });
    expect(configured.secrets.get).toHaveBeenCalledOnce();
  });

  it('refuses a host that does not state its environment, so a browser host cannot omit it', async () => {
    // @ts-expect-error `environment` is required: an omitted value must not read as `node`.
    const omitted: ModelPortSources = { provider: 'api-key', models: [{ ...BASE, provider: 'openai' }], secrets: { get: vi.fn(async () => 'sk-test') } };
    await expect(createConfiguredModelPort(omitted, { entryId: 'e', budget })).rejects.toMatchObject({ code: 'no_permission' });
  });
});

describe.each(['azure', 'openai', 'anthropic'] as const)('named %s endpoint by environment', (provider) => {
  const entry = entryOf({
    provider,
    ...(provider === 'azure' ? { url: 'https://example.openai.azure.com' } : {}),
  });
  const build = (environment: HostEnvironment) => () => createNamedModelPort(
    entry, { kind: 'api-key', apiKey: 'k' }, { budget }, { environment },
  );

  it(`refuses a keyed ${provider} port on a browser host`, () => {
    expect(build('browser')).toThrow('Browser inference requires a host-authorized transport.');
  });

  it(`builds a keyed ${provider} port on the node environment`, () => {
    expect(build('node')().identity).toMatchObject({ id: 'e' });
  });

  it(`refuses a keyed ${provider} port when the environment is not stated`, () => {
    // @ts-expect-error `environment` is required on a named port's policy.
    expect(() => createNamedModelPort(entry, { kind: 'api-key', apiKey: 'k' }, { budget }, {})).toThrow('Browser inference requires a host-authorized transport.');
  });
});

describe('provider and entry regression guards', () => {
  it('keeps redirect errors enabled, strips foreign reasoning blocks, and preserves text: null', () => {
    expect(NO_REDIRECT).toEqual({ fetchOptions: { redirect: 'error' } });
    const foreign = new AIMessage({
      content: [
        { type: 'thinking', thinking: 'secret' },
        { type: 'reasoning', summary: [] },
        { type: 'redacted_thinking', data: 'x' },
        { type: 'text', text: 'kept' },
      ],
      response_metadata: { entryId: 'other-entry' },
    });
    const own = new AIMessage({
      content: [{ type: 'thinking', thinking: 'mine' }, { type: 'text', text: 'ok' }],
      response_metadata: { entryId: 'this-entry' },
    });
    const out = ownProviderState([new HumanMessage('hi'), foreign, own], 'this-entry');
    expect(out[1]!.content).toEqual([{ type: 'text', text: 'kept' }]);
    expect(out[2]).toBe(own);

    const parsedNull = parseModelEntries([{ ...BASE, provider: 'openai', requestBody: { model: 'm', text: null } }]);
    expect(parsedNull.entries[0]?.requestBody).toHaveProperty('text', null);

    const nestedCred = parseModelEntries([{ ...BASE, provider: 'openai', requestBody: { model: 'm', metadata: { nested: { access_token: 'abc' } } } }]);
    expect(nestedCred.entries).toHaveLength(0);
    expect(nestedCred.invalid[0]?.issues.some((i) => i.includes('requestBody.metadata.nested.access_token'))).toBe(true);
    expect(parseModelEntries([{ ...BASE, provider: 'openai', requestBody: { model: 'm', user_pwd: 'x' } }]).entries).toHaveLength(0);
    expect(parseModelEntries([{ ...BASE, provider: 'openai', requestBody: { model: 'm', metadata: { githubToken: 'x' } } }]).entries).toHaveLength(0);
    expect(parseModelEntries([{ ...BASE, provider: 'openai', requestBody: { model: 'm', metadata: { myAuthToken: 'x' } } }]).entries).toHaveLength(0);

    const entry = entryOf({ provider: 'openai', requestBody: { model: 'm', metadata: { format: 'json' } } });
    const serialized = { method: 'POST', path: '/v1/responses', body: { ...entry.requestBody, input: [{ type: 'message', role: 'user', content: 'go' }] } };
    expect(validateHostRequest(entry, serialized)).toEqual(serialized);

    for (const badMeta of [
      { headers: { x: '1' } },
      { url: 'https://evil.example' },
      { items: [{ api_key: 'sk-123' }] },
      JSON.parse('{"__proto__":{"polluted":true}}'),
    ]) {
      const badEntry = { ...entry, requestBody: { model: 'm', metadata: badMeta } };
      const badReq = { method: 'POST', path: '/v1/responses', body: { ...badEntry.requestBody, input: [{ type: 'message', role: 'user', content: 'go' }] } };
      expect(() => validateHostRequest(badEntry, badReq)).toThrow();
    }
  });

  it('normalizes bracketed note keys via SQL identifier rules', () => {
    expect(noteKey({ node_id: '[dbo].[Orders]' }, false)).toBe('dbo.orders');
    expect(noteKey({ node_id: '[dbo].[a]]b]' }, false)).toBe('dbo.a]b');
    expect(noteKey({ node_id: '[Sales].[Orders]' }, true)).toBe('Sales.Orders');
  });
});
