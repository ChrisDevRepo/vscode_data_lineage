import { HumanMessage } from '@langchain/core/messages';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConfiguredModelPort } from '../../../src/ai/providers/modelPortFactory';
import { hostedFetch } from '../../../src/ai/providers/namedProviders';
import type { NamedModelEntry } from '../../../src/ai/providers/modelEntries';
import { replyTo } from '../../harness/providerReply';
import { shippedTurnBudget } from '../../harness/turnBudget';

/**
 * A host that supplies `hostFetch` sends every request of a named entry: the core builds the
 * provider's own request, passes it only on a route the provider's row allows, holds no key and
 * sends no credential header. The host here answers as a buffered server function does: the whole
 * stream in one body, no provider headers, a refusal as a bare status.
 */
const SIZES = { maxInputTokens: 1000, maxOutputTokens: 100 };
const ENTRIES = {
  openai: { id: 'e', name: 'E', provider: 'openai', model: 'gpt-5.2', ...SIZES },
  azure: { id: 'e', name: 'E', provider: 'azure', model: 'gpt-5', url: 'https://res.openai.azure.com', ...SIZES },
  anthropic: { id: 'e', name: 'E', provider: 'anthropic', model: 'claude-host-chat', ...SIZES },
};
type Name = keyof typeof ENTRIES;

const message = { id: 'm1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello', annotations: [] }] };
const responsesFrames = [
  { type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } },
  { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
  { type: 'response.content_part.added', output_index: 0, item_id: 'm1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', content_index: 0, delta: 'hello' },
  { type: 'response.output_item.done', output_index: 0, item: message },
  { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];
const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const anthropicMessage = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-host-chat', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
const anthropicReply = (streamed: boolean) => (streamed
  ? new Response([
    sse('message_start', { message: { ...anthropicMessage, content: [], stop_reason: null } }),
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hello' } }),
    sse('content_block_stop', { index: 0 }),
    sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    sse('message_stop', {}),
  ].join(''), { headers: { 'content-type': 'text/event-stream' } })
  : Response.json(anthropicMessage));
const noModelInfo = () => new Response(null, { status: 404 });

/** One turn through a host that answers each request with `answer`; the requests it was sent. */
async function turn(name: Name, answer: (streamed: boolean) => Response, streamed = false) {
  const direct = vi.fn(async () => { throw new Error('direct fetch'); });
  vi.stubGlobal('fetch', direct);
  const sent: Request[] = [];
  const hostFetch = vi.fn(async (_entry: NamedModelEntry, request: Request) => {
    sent.push(request.clone());
    if (request.method === 'GET') return noModelInfo();
    return answer(((await request.json()) as { stream?: boolean }).stream === true);
  });
  const port = await createConfiguredModelPort(
    { provider: 'api-key', environment: 'browser', models: [ENTRIES[name]], hostFetch },
    { entryId: 'e', budget: shippedTurnBudget(1000) },
  );
  const chunks: string[] = [];
  const result = await port.generateToolTurn({
    messages: [new HumanMessage('go')], tools: [], phase: 'test', ...(streamed ? { onTextDelta: (text: string) => chunks.push(text) } : {}),
  });
  expect(direct).not.toHaveBeenCalled();
  return { result, sent, chunks };
}

const replies: Record<Name, (streamed: boolean) => Response> = {
  openai: (streamed) => replyTo(streamed, responsesFrames),
  azure: (streamed) => replyTo(streamed, responsesFrames),
  anthropic: anthropicReply,
};
const paths: Record<Name, string> = { openai: '/v1/responses', azure: '/openai/v1/responses', anthropic: '/v1/messages' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(Object.keys(ENTRIES) as Name[])('a named %s entry through hostFetch', (name) => {
  it.each([false, true])('sends its request with no key and parses the buffered reply (streamed: %s)', async (streamed) => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient-value');
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-value');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-value');
    const { result, sent, chunks } = await turn(name, replies[name], streamed);
    expect(result).toMatchObject({ status: 'completed', text: 'hello' });
    if (streamed) expect(chunks.join('')).toBe('hello');
    const [request] = sent.filter((candidate) => candidate.method === 'POST');
    expect(new URL(request.url).pathname).toBe(paths[name]);
    expect([...request.headers.keys()].filter((header) => /authorization|api-key/.test(header))).toEqual([]);
    expect(sent.flatMap((candidate) => [...candidate.headers.values()]).join()).not.toMatch(/ambient-value|host-routed/);
  });

  it('surfaces a bare status refusal as a provider error', async () => {
    const { result } = await turn(name, () => new Response(null, { status: 401 }));
    expect(result).toMatchObject({ status: 'error' });
  });

  it.each([
    ['POST', '/chat/completions'], ['GET', '/responses'], ['POST', '/responses/resp_1/cancel'], ['GET', '/files'],
  ])('refuses %s %s before the host', async (method, path) => {
    const host = vi.fn(async () => Response.json({}));
    const fetchTo = hostedFetch(ENTRIES[name] as NamedModelEntry, host, new URL(paths[name], 'https://res.openai.azure.com').href.replace(/\/(v1\/)?(responses|messages)$/, ''));
    await expect(fetchTo(`https://res.openai.azure.com${path}`, { method })).rejects.toThrow('Unexpected request');
    expect(host).not.toHaveBeenCalled();
  });
});

describe('a custom endpoint through hostFetch', () => {
  it.each(['openai', 'anthropic'] as const)('is refused for a named %s entry before the host is called', async (name) => {
    const host = vi.fn(async () => Response.json({}));
    await expect(createConfiguredModelPort(
      { provider: 'api-key', environment: 'browser', models: [{ ...ENTRIES[name], url: 'https://other.example.test/v1' }], hostFetch: host },
      { entryId: 'e', budget: shippedTurnBudget(1000) },
    ).then((port) => port.generateToolTurn({ messages: [new HumanMessage('go')], tools: [], phase: 'test' })))
      .rejects.toMatchObject({ code: 'no_permission' });
    expect(host).not.toHaveBeenCalled();
  });

  it('is refused for an Anthropic model whose capabilities are already known', async () => {
    const host = vi.fn(async () => Response.json({ id: 'm', type: 'model', display_name: 'm', created_at: '2026-01-01T00:00:00Z', capabilities: null }));
    const create = (url?: string) => createConfiguredModelPort(
      { provider: 'api-key', environment: 'browser', models: [{ ...ENTRIES.anthropic, model: 'claude-host-known', ...(url ? { url } : {}) }], hostFetch: host },
      { entryId: 'e', budget: shippedTurnBudget(1000) },
    );
    await create();
    await expect(create('https://other.example.test')).rejects.toMatchObject({ code: 'no_permission' });
    expect(host).toHaveBeenCalledTimes(1);
  });
});
