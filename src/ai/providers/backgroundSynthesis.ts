import type { ChatOpenAI, ChatOpenAIResponses } from '@langchain/openai';
import OpenAI from 'openai';
import { EntryResponses } from './entryRequest';
import { cancelledError, ModelPortError } from '../model/modelPort';
import { maskSecretLiteral } from '../support/text';
import { errorMessage } from '../../utils/errorMessage';

/** A host grant bound to the current viewer, deployment, graph and live turn. */
export interface BackgroundAccess {
  /** 'background' also confirms deployment support and permission to store the response. */
  readonly authorize: () => Promise<'background' | 'foreground' | 'denied'>;
  /** Wait for a single-use resume action in the same live turn. */
  readonly pause: (signal?: AbortSignal) => Promise<void>;
}

type Job = OpenAI.Responses.Response;
type Submission = OpenAI.Responses.ResponseCreateParamsNonStreaming;
type Stream = AsyncIterable<OpenAI.Responses.ResponseStreamEvent>;

function transient(error: unknown): boolean {
  return error instanceof OpenAI.APIConnectionError || (error instanceof OpenAI.APIError
    && (error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500));
}

function waitForPoll(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

const denied = () => new ModelPortError('no_permission', 'Summary access is unavailable.');
const uncertain = () => new ModelPortError('provider_error',
  'We could not confirm submission. No new request was sent.');
/**
 * A provider's text about a job: the job ID stays in the live invocation, so it is masked here; the
 * port redacts the text once, with the API key.
 */
const providerFailure = (message: string, jobId: string) => new Error(maskSecretLiteral(message, jobId));

/**
 * LangChain owns the tool schema, messages and result conversion. Only a completed response
 * may leave this operation. The ID stays in the live invocation while the host awaits Resume.
 */
export function createBackgroundSynthesis(
  options: NonNullable<ConstructorParameters<typeof ChatOpenAI>[0]>,
  access: BackgroundAccess,
  statusReadRetries: number,
): ChatOpenAIResponses {
  const { responses } = new OpenAI({
    ...options.configuration, apiKey: options.apiKey, organization: null, project: null, maxRetries: 0,
  });

  class Synthesis extends EntryResponses {
    override completionWithRetry(
      request: OpenAI.Responses.ResponseCreateParamsStreaming, options?: OpenAI.RequestOptions,
    ): Promise<Stream>;
    override completionWithRetry(request: Submission, options?: OpenAI.RequestOptions): Promise<Job>;
    override async completionWithRetry(
      request: OpenAI.Responses.ResponseCreateParams, options?: OpenAI.RequestOptions,
    ): Promise<Job | Stream> {
      if (request.stream) throw new ModelPortError('invalid_request', 'A plain request is required.');
      const signal = options?.signal ?? undefined;
      const authorize = async (needsStorage = false) => {
        signal?.throwIfAborted();
        let grant;
        try {
          grant = await access.authorize();
        } catch {
          throw denied();
        }
        signal?.throwIfAborted();
        if (grant !== 'background' && (needsStorage || grant !== 'foreground')) throw denied();
        return grant;
      };
      let background = false;
      const submit = async (prepare: () => Promise<Submission>): Promise<Job> => {
        try {
          return await this.caller.callWithOptions({ signal }, async () => responses.create(await prepare(), { signal }));
        } catch (error) {
          if (signal?.aborted) throw cancelledError();
          if (error instanceof ModelPortError) throw error;
          // An HTTP reply is the provider's own error; without one, nothing says what arrived.
          if (!(error instanceof OpenAI.APIError) || error.status === undefined) throw uncertain();
          throw error;
        }
      };
      let job: Job;
      try {
        job = await submit(async () => {
          // Background mode stores the response, so a request with `store: false` stays foreground.
          background = await authorize() === 'background' && request.store !== false;
          return background ? { ...request, background: true, store: true } : request;
        });
      } catch (error) {
        if (background && error instanceof OpenAI.BadRequestError && error.code === 'unsupported_parameter'
          && error.param === 'background') {
          background = false;
          job = await submit(async () => {
            await authorize();
            return request;
          });
        } else {
          throw error;
        }
      }
      if (!background) {
        await authorize();
        return job;
      }
      const id = job?.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw uncertain();
      let failures = 0;
      try {
        await authorize(true);
        while (job.status === 'queued' || job.status === 'in_progress') {
          if (failures > statusReadRetries) {
            await access.pause(signal);
            failures = 0;
          } else {
            await waitForPoll(signal);
          }
          await authorize(true);
          try {
            job = await responses.retrieve(id, {}, { signal, timeout: 30_000 });
          } catch (error) {
            await authorize(true);
            // No cause, so a status read never takes the strict-schema fallback.
            if (!transient(error)) throw providerFailure(errorMessage(error), id);
            failures++;
            continue;
          }
          await authorize(true);
          if (job?.id !== id) {
            throw new ModelPortError('unsupported_response', 'Unexpected summary response.');
          }
          failures = 0;
        }
        if (job.status !== 'completed' || job.error || !Array.isArray(job.output)) {
          throw providerFailure(job.error?.message || 'The summary did not complete.', id);
        }
        return job;
      } finally {
        if (signal?.aborted && (job?.status === 'queued' || job?.status === 'in_progress')) {
          void responses.cancel(id, { timeout: 10_000 }).catch(() => undefined);
        }
      }
    }
  }
  return new Synthesis({ ...options, streaming: false, maxRetries: options.maxRetries ?? 0 });
}
