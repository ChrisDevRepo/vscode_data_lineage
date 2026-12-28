/**
 * The OpenAI classes for an entry whose `requestBody` goes as `modelKwargs`: where the class writes
 * a parameter of its own over the entry's, the entry's stands as written.
 */
import { ChatOpenAICompletions, ChatOpenAIResponses, type ChatOpenAI } from '@langchain/openai';
import { isRecord } from '../../utils/isRecord';

type Fields = NonNullable<ConstructorParameters<typeof ChatOpenAI>[0]>;

/** Chat Completions: the class writes `verbosity` and its cap after `modelKwargs`, empty too. */
export class EntryCompletions extends ChatOpenAICompletions {
  override invocationParams(
    ...args: Parameters<ChatOpenAICompletions['invocationParams']>
  ): ReturnType<ChatOpenAICompletions['invocationParams']> {
    const { verbosity: _verbosity, max_tokens: _tokens, max_completion_tokens: _completion, ...params } = super.invocationParams(...args);
    const { verbosity, max_tokens, max_completion_tokens } = this.modelKwargs ?? {};
    return { ...params, verbosity, max_tokens, max_completion_tokens };
  }
}

/** Responses: `text` holds the app's answer format beside the entry's own fields. */
export class EntryResponses extends ChatOpenAIResponses {
  private readonly entryText: unknown;

  constructor(fields: Fields) {
    const { text, ...modelKwargs } = fields.modelKwargs ?? {};
    super({ ...fields, modelKwargs });
    this.entryText = text;
  }

  override invocationParams(
    ...args: Parameters<ChatOpenAIResponses['invocationParams']>
  ): ReturnType<ChatOpenAIResponses['invocationParams']> {
    const params = super.invocationParams(...args);
    return isRecord(this.entryText) ? { ...params, text: { ...params.text, ...this.entryText } } : params;
  }
}
