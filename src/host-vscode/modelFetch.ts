/**
 * The host's `fetch` for model requests and listings. A plain model request gets its headers
 * only when the generation ends, and the extension host's own `fetch` gives up after 300 s without
 * them. Node's HTTP client has no such limit, so the reply or the turn's signal ends the call.
 */
// Without the `node:` prefix: VS Code adds its proxy and certificate support to these names only.
import * as http from 'http';
import * as https from 'https';
import { pipeline, Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const KEEP_ALIVE_MS = 60_000;
/** For a gateway that compresses although `identity` was asked for. */
const DECODERS = new Map([['gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress]]);

function toResponse(reply: http.IncomingMessage): Response {
  const status = reply.statusCode ?? 0;
  if (status < 200 || status > 599) throw new RangeError(`Invalid HTTP response status ${status}`);
  if (status >= 300 && status < 400) throw new TypeError('unexpected redirect');
  const headers = new Headers();
  for (let at = 0; at < reply.rawHeaders.length; at += 2) {
    headers.append(reply.rawHeaders[at], reply.rawHeaders[at + 1]);
  }
  const empty = status === 204 || status === 205;
  if (empty) reply.resume();
  const decoder = DECODERS.get(headers.get('content-encoding')?.toLowerCase() ?? '');
  if (decoder) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  // A failure reaches the reader through the decoder, which `pipeline` destroys with it.
  const content: Readable = decoder && !empty ? pipeline(reply, decoder(), () => undefined) : reply;
  const body = empty ? null
    : Readable.toWeb(content) as NodeReadableStream<Uint8Array> as ReadableStream<Uint8Array>;
  return new Response(body, { status, statusText: reply.statusMessage, headers });
}

/** Never follows a redirect, which could resend the request and its key. */
export const modelFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = Buffer.from(await request.arrayBuffer());
  // The caller's own signal: the one of `request` stops following it once `request` is collected.
  const signal = init?.signal ?? request.signal;
  signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const url = new URL(request.url);
    const outgoing = (url.protocol === 'http:' ? http : https).request(url, {
      method: request.method,
      headers: {
        ...Object.fromEntries(request.headers), 'accept-encoding': 'identity',
        ...(request.body && { 'content-length': body.length }),
      },
      signal,
    }, (reply) => {
      try {
        resolve(toResponse(reply));
      } catch (error) {
        reply.destroy();
        reject(error);
      }
    });
    outgoing.setSocketKeepAlive(true, KEEP_ALIVE_MS);
    outgoing.on('error', reject);
    outgoing.end(body);
  });
};
