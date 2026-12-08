/**
 * The reply an OpenAI-compatible endpoint gives a stubbed request: the same frames as a stream when
 * the request asked for one (`stream: true`), and as the one JSON body of a plain request
 * otherwise. Tool and structured calls are plain requests; text the user reads is streamed.
 */
const enc = new TextEncoder();

type Frame = Record<string, any>;

/**
 * The frames as the server-sent events of a streamed reply, `[DONE]` closing a Chat Completions
 * stream.
 */
function streamedReply(frames: readonly (Frame | '[DONE]')[]): Response {
  const body = frames.map((frame) => `${typeof frame === 'object' && typeof frame.type === 'string' ? `event: ${frame.type}\n` : ''}data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`).join('');
  return new Response(enc.encode(body), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/**
 * @internal test seam: a provider stub answers a plain request with it.
 * The one body a plain request receives for the reply `frames` stream: the `response` of a
 * Responses stream, the joined choice of a Chat Completions one.
 */
export function plainBody(frames: readonly (Frame | '[DONE]')[]): Frame {
  const events = frames.filter((frame): frame is Frame => typeof frame === 'object');
  const ended = events.find((frame) => frame.type === 'response.completed' || frame.type === 'response.incomplete');
  if (ended) return ended.response;
  const choices: Frame[] = [];
  let usage: unknown;
  for (const frame of events) {
    if (frame.usage) usage = frame.usage;
    for (const choice of frame.choices ?? []) {
      const joined = (choices[choice.index] ??= { index: choice.index, finish_reason: null, message: { role: 'assistant', content: null } });
      const { content, tool_calls: calls, ...rest } = choice.delta ?? {};
      Object.assign(joined.message, rest);
      if (typeof content === 'string') joined.message.content = `${joined.message.content ?? ''}${content}`;
      for (const call of calls ?? []) {
        const list: Frame[] = (joined.message.tool_calls ??= []);
        const into = (list[call.index] ??= { id: call.id, type: 'function', function: { name: '', arguments: '' } });
        into.id ??= call.id;
        into.function.name += call.function?.name ?? '';
        into.function.arguments += call.function?.arguments ?? '';
      }
      if (choice.finish_reason) joined.finish_reason = choice.finish_reason;
    }
  }
  const first = events[0] ?? {};
  return { id: first.id, object: 'chat.completion', model: first.model, choices, ...(usage ? { usage } : {}) };
}

/**
 * @internal test seam: a provider stub reads it to answer a request the way it asked for.
 * Whether the request an endpoint stub received asked for a stream.
 */
export function asksStream(init: { body?: unknown } | undefined): boolean {
  return typeof init?.body === 'string' && (JSON.parse(init.body) as { stream?: boolean }).stream === true;
}

/**
 * `frames` as the endpoint answers a request: streamed when it asked for a stream, else as the
 * plain body.
 */
export function replyTo(streamed: boolean, frames: readonly (Frame | '[DONE]')[]): Response {
  return streamed
    ? streamedReply(frames)
    : new Response(JSON.stringify(plainBody(frames)), { status: 200, headers: { 'content-type': 'application/json' } });
}
