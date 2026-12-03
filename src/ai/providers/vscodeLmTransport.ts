/**
 * The VS Code language-model kind: a model another extension (Copilot Chat, a provider extension)
 * publishes through `vscode.lm`, spoken to as a LangChain chat model beside the OpenAI one. The one
 * file that touches `vscode.lm` and its `LanguageModel*` types. Structured output stays the port's
 * synthetic tool, offered with `toolMode: Auto`; the platform has no system role, so the system
 * prompt goes as the first User message, and no JSON-schema or strict mode exists.
 */
import * as vscode from 'vscode';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage, type MessageContent, type UsageMetadata } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { cancelledError, ModelPortError, type ModelPortErrorCode } from '../model/modelPort';
import { isRecord } from '../../utils/isRecord';
import { toPortError, type ChatTool, type ProviderChat } from '../model/providerModelPort';
import { MIN_OFFERED_WINDOW_TOKENS } from '../support/tokenBudget';
import { LIVE_MODEL_ID_PREFIX } from './modelEntries';
import type { Logger } from '../../utils/log';

/** One language model as the host lists it, free of `vscode` types except the handle. */
export interface LmModelInfo {
  /** Id the model is offered under: the reserved prefix, vendor and model id. */
  readonly selectionId: string;
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly family: string;
  readonly version: string;
  /** The input window the model reports. */
  readonly maxInputTokens: number;
  /** Opaque to every caller but {@link createVscodeLmChat}. */
  readonly model: vscode.LanguageModelChat;
}

function toInfo(model: vscode.LanguageModelChat): LmModelInfo {
  const { id, name, vendor, family, version, maxInputTokens } = model;
  return { selectionId: `${LIVE_MODEL_ID_PREFIX}${vendor}/${id}`, id, name, vendor, family, version, maxInputTokens, model };
}

/**
 * VS Code's internal/core-only utility and dictation models are offered nowhere on this source:
 * utility-small is a tiny internal helper model, and dictation/luna aliases are restricted to
 * VS Code core.
 */
const INTERNAL_COPILOT_ID = /^(?:copilot-utility|copilot-dictation)|-luna$/i;

/**
 * The Copilot CLI agent host lists its models, but VS Code refuses any direct request to them, and
 * a request for them waits on its sign-in, so the unfiltered `selectChatModels()` may never settle.
 */
const AGENT_HOST_VENDOR = 'copilotcli';

/**
 * Why a model the host lists is hidden, or undefined when it is offered. A Copilot subscription
 * model is offered when it is a user-facing chat model (VS Code's internal aliases are not) and its
 * window, when it reports one, is at least {@link MIN_OFFERED_WINDOW_TOKENS}: a mini model cannot
 * run a turn. A window of 0 is unknown and stays offered. A model of any other vendor, such as a
 * user's own BYOK provider, is never hidden.
 */
function hiddenReason(model: vscode.LanguageModelChat): string | undefined {
  if (model.vendor !== 'copilot') return undefined;
  if (model.maxInputTokens > 0 && model.maxInputTokens < MIN_OFFERED_WINDOW_TOKENS) return `window below ${MIN_OFFERED_WINDOW_TOKENS}`;
  return INTERNAL_COPILOT_ID.test(model.id) || INTERNAL_COPILOT_ID.test(model.family) ? 'internal alias' : undefined;
}

/**
 * Copilot "Auto" routes on the text of the last User message and fails a follow-up that ends in
 * tool results ("Auto mode needs a prompt or a command to route a request."):
 * https://github.com/microsoft/vscode/issues/340675. Remove once Auto routes a request whose last
 * message carries only tool results.
 */
const COPILOT_AUTO_ROUTING_TEXT = 'Continue.';

/**
 * The family and version a Copilot Auto request is traced under. The stable `vscode.lm` response names
 * no served model, and the Auto entry's own family is catalog metadata of a model Copilot may not route to.
 */
const COPILOT_AUTO_ROUTING = { family: 'auto', version: 'routed by Copilot' } as const;

function isCopilotAuto(model: { readonly vendor: string; readonly id: string }): boolean {
  return model.vendor === 'copilot' && model.id === 'auto';
}

/**
 * The vendors of the language-model providers the installed extensions declare, in
 * `contributes.languageModelChatProviders`, which VS Code requires of every provider
 * `registerLanguageModelChatProvider` registers. `vscode.lm` has no vendor listing.
 */
function declaredVendors(): string[] {
  const vendors = vscode.extensions.all.flatMap((extension) => {
    const providers: unknown = isRecord(extension.packageJSON) && isRecord(extension.packageJSON.contributes) ? extension.packageJSON.contributes.languageModelChatProviders : undefined;
    return Array.isArray(providers) ? providers.flatMap((provider: unknown) => (isRecord(provider) && typeof provider.vendor === 'string' ? [provider.vendor] : [])) : [];
  });
  return [...new Set(vendors)].filter((vendor) => vendor !== AGENT_HOST_VENDOR);
}

/**
 * The models the host lists to this extension, asked vendor by vendor so the agent host's
 * {@link AGENT_HOST_VENDOR} is never waited on. Models {@link hiddenReason} names are left out.
 * Every listed model, offered or hidden, gets one debug line with the window it reports.
 */
export async function loadLmCatalog(logger?: Logger): Promise<readonly LmModelInfo[]> {
  const byVendor = await Promise.all(declaredVendors().map((vendor) => vscode.lm.selectChatModels({ vendor })));
  return byVendor.flat().filter((model) => {
    const reason = hiddenReason(model);
    logger?.debug(`VS Code language model vendor=${model.vendor} id=${model.id} family=${model.family} maxInputTokens=${model.maxInputTokens} ${reason ? `hidden (${reason})` : 'offered'}`);
    return reason === undefined;
  }).map(toInfo);
}

/** The model a live selection id names, if the catalog has it. */
export function findLmModel(catalog: readonly LmModelInfo[] | undefined, id: string): LmModelInfo | undefined {
  return catalog?.find((info) => info.selectionId === id);
}

/** Calls `listener` whenever the host's model list changes. */
export function onLmModelsChanged(listener: () => void): { dispose(): void } {
  return vscode.lm.onDidChangeChatModels(listener);
}

/**
 * The model the panel starts on with no entry or pick: the first Copilot model other than Auto,
 * which needs the tool-result follow-up above, in the host's order.
 */
export function preferredStartModel(live: readonly LmModelInfo[]): LmModelInfo | undefined {
  return live.find((info) => info.vendor === 'copilot' && !isCopilotAuto(info));
}

function toTextParts(content: MessageContent): vscode.LanguageModelTextPart[] {
  if (typeof content === 'string') return content ? [new vscode.LanguageModelTextPart(content)] : [];
  return content.map((part) => {
    if (typeof part === 'string') return new vscode.LanguageModelTextPart(part);
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string') return new vscode.LanguageModelTextPart(part.text);
    throw new ModelPortError('invalid_request', 'The VS Code language model path supports text message content only.');
  });
}

/**
 * One message as the platform takes it. The system message is a User message (no system role). An
 * assistant turn goes as text and tool calls only: a history from another entry carries no foreign
 * state. A tool message's `status` is not projected (`LanguageModelToolResultPart` has no error
 * flag); a failed call reaches the model through its content.
 */
function toVscodeMessage(message: BaseMessage): vscode.LanguageModelChatMessage {
  if (SystemMessage.isInstance(message) || HumanMessage.isInstance(message)) {
    return vscode.LanguageModelChatMessage.User(toTextParts(message.content), message.name);
  }
  if (AIMessage.isInstance(message)) {
    const calls = (message.tool_calls ?? []).map((call) => {
      if (!call.id) throw new ModelPortError('invalid_request', 'Assistant tool call requires a non-empty call ID.');
      return new vscode.LanguageModelToolCallPart(call.id, call.name, call.args);
    });
    return vscode.LanguageModelChatMessage.Assistant([...toTextParts(message.content), ...calls], message.name);
  }
  if (ToolMessage.isInstance(message)) {
    return vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(message.tool_call_id, toTextParts(message.content))], message.name);
  }
  throw new ModelPortError('invalid_request', `Unsupported LangChain message type: ${message.getType()}.`);
}

/** Token usage from the UTF-8 JSON data part VS Code's built-in providers stream (OpenAI names); undefined if bad. */
function parseUsageData(data: unknown): UsageMetadata | undefined {
  if (!(data instanceof Uint8Array)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(data));
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
  const nested = (key: string, field: string): number | undefined => (isRecord(raw[key]) ? count(raw[key][field]) : undefined);
  const input = count(raw.prompt_tokens);
  const output = count(raw.completion_tokens);
  if (input === undefined || output === undefined) return undefined;
  const reasoning = nested('completion_tokens_details', 'reasoning_tokens');
  const cached = nested('prompt_tokens_details', 'cached_tokens');
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: count(raw.total_tokens) ?? input + output,
    ...(reasoning === undefined ? {} : { output_token_details: { reasoning } }),
    ...(cached === undefined ? {} : { input_token_details: { cache_read: cached } }),
  };
}

const FAILURE_CODES: Readonly<Record<string, ModelPortErrorCode>> = {
  Blocked: 'blocked',
};

const MODEL_UNAVAILABLE_MESSAGE = 'This model is not available to extensions. Pick another model.';

/** VS Code shows this in its language-model access dialog. */
const ACCESS_JUSTIFICATION = 'Data Lineage Viz uses the selected model to analyse your SQL lineage.';

const NO_PERMISSION_MESSAGE = 'Language model access was not allowed. Allow it in the Accounts menu (Manage Language Model Access) or pick another model.';

/**
 * A model the host lists but refuses to serve to an extension: `NotFound`, or the provider's own
 * `model_not_supported` code, which reaches the extension only inside the message of a failed request.
 */
function isModelUnavailable(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === 'NotFound' || (typeof error.message === 'string' && error.message.includes('model_not_supported'));
}

/**
 * A tool as the host takes it. Core `withStructuredOutput` reads the description from the schema root and
 * leaves it there too; the host is served the description once, as the tool's, not inside `inputSchema`.
 */
function toHostTool({ function: { name, description, parameters } }: ChatTool): { name: string; description: string; inputSchema: Record<string, unknown> } {
  const { description: root, ...rest } = parameters;
  return { name, description, inputSchema: root === description ? rest : parameters };
}

/** The call options: the OpenAI-form tools the port binds with {@link VscodeLmChatModel.bindTools}. */
interface VscodeLmCallOptions extends BaseChatModelCallOptions {
  tools?: ChatTool[];
}

/**
 * One `vscode.lm` model as a LangChain chat model. The reply is streamed as chunks: text, whole
 * tool calls, and a last chunk whose `usage_metadata` is the last readable usage data part and
 * which, only once a usage part arrived, names a `finish_reason`. A failure is a
 * {@link ModelPortError}.
 */
export class VscodeLmChatModel extends BaseChatModel<VscodeLmCallOptions> {
  public constructor(private readonly model: vscode.LanguageModelChat) {
    super({});
  }

  public _llmType(): string {
    return 'vscode-lm';
  }

  public override invocationParams(options?: VscodeLmCallOptions): Record<string, unknown> {
    // The trace states the tools as the host is served them.
    return { tools: options?.tools?.map((tool) => { const { inputSchema, ...served } = toHostTool(tool); return { ...served, parameters: inputSchema }; }) };
  }

  public override bindTools(tools: ChatTool[], kwargs?: Partial<VscodeLmCallOptions>) {
    return this.withConfig({ tools, ...kwargs });
  }

  public async _generate(messages: BaseMessage[], options: this['ParsedCallOptions'], runManager?: CallbackManagerForLLMRun): Promise<ChatResult> {
    let reply: ChatGenerationChunk | undefined;
    for await (const chunk of this._streamResponseChunks(messages, options, runManager)) reply = reply ? reply.concat(chunk) : chunk;
    return { generations: reply ? [reply] : [] };
  }

  public override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    _runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    const { signal, tools = [] } = options;
    const cancellation = new vscode.CancellationTokenSource();
    // LangChain drops a stream on abort without closing it; the host's stream is closed here, with its token.
    let host: AsyncIterator<unknown> | undefined;
    const cancel = () => {
      cancellation.cancel();
      host?.return?.().catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const chunk = (message: AIMessageChunk) => new ChatGenerationChunk({ message, text: typeof message.content === 'string' ? message.content : '' });
    try {
      if (signal?.aborted) throw cancelledError();
      // The host's Required mode reaches a provider as a forced form (a named function or `any`) that
      // Anthropic rejects; Auto is the only choice every provider takes, so a forced request goes as Auto.
      const toolMode = vscode.LanguageModelChatToolMode.Auto;
      const response = await this.model.sendRequest(messages.map(toVscodeMessage), {
        justification: ACCESS_JUSTIFICATION,
        ...(tools.length > 0 ? { tools: tools.map(toHostTool), toolMode } : {}),
      }, cancellation.token);
      let calls = 0;
      let usage: UsageMetadata | undefined;
      let ended = false;
      host = response.stream[Symbol.asyncIterator]();
      for (let next = await host.next(); !next.done; next = await host.next()) {
        const part = next.value;
        if (signal?.aborted) throw cancelledError();
        if (part instanceof vscode.LanguageModelTextPart) {
          yield chunk(new AIMessageChunk({ content: part.value }));
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          yield chunk(new AIMessageChunk({
            content: '',
            tool_call_chunks: [{ id: part.callId, name: part.name, args: JSON.stringify(part.input), index: calls, type: 'tool_call_chunk' }],
          }));
          calls += 1;
        } else if (isRecord(part) && part.mimeType === 'usage') {
          ended = true;
          usage = parseUsageData(part.data) ?? usage;
        }
      }
      if (signal?.aborted) throw cancelledError();
      // VS Code passes no provider finish reason, and a stream cut at the output cap ends like a
      // finished one; a usage part is the one sign the provider ended it, so only it names one.
      yield chunk(new AIMessageChunk({
        content: '',
        ...(ended ? { response_metadata: { finish_reason: calls > 0 ? 'tool_calls' : 'stop' } } : {}),
        ...(usage ? { usage_metadata: usage } : {}),
      }));
    } catch (error) {
      if (isModelUnavailable(error)) throw new ModelPortError('model_not_found', MODEL_UNAVAILABLE_MESSAGE, error);
      if (isRecord(error) && error.code === 'NoPermissions') throw new ModelPortError('no_permission', NO_PERMISSION_MESSAGE, error);
      throw toPortError(error, signal, isRecord(error) && typeof error.code === 'string' ? FAILURE_CODES[error.code] : undefined);
    } finally {
      signal?.removeEventListener('abort', cancel);
      cancellation.dispose();
    }
  }
}

/**
 * The live `model` as a provider chat, sent no model options. A Copilot Auto request whose last
 * message is a tool result ends with a User {@link COPILOT_AUTO_ROUTING_TEXT}, sent and traced like
 * any message.
 */
export function createVscodeLmChat(model: vscode.LanguageModelChat): ProviderChat {
  const { selectionId, name, vendor, family, version } = toInfo(model);
  const chat = new VscodeLmChatModel(model);
  return {
    id: `provider:${selectionId}`,
    identity: { id: selectionId, name, vendor, ...(isCopilotAuto(model) ? COPILOT_AUTO_ROUTING : { family, version }) },
    wire: { lane: 'vscode-lm' },
    request: (messages, tools, _toolChoice, { structured }) => ({
      model: structured
        ? chat.withStructuredOutput({ ...structured.schema, description: structured.description }, { name: structured.name, method: 'functionCalling', includeRaw: true })
        : tools.length > 0 ? chat.bindTools([...tools], { tool_choice: 'auto' }) : chat,
      messages: isCopilotAuto(model) && ToolMessage.isInstance(messages.at(-1))
        ? [...messages, new HumanMessage(COPILOT_AUTO_ROUTING_TEXT)]
        : [...messages],
      ...(structured ? { options: { tool_choice: 'auto' } } : {}),
    }),
  };
}
