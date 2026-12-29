/**
 * The VS Code language-model kind: models another extension publishes through `vscode.lm` (Copilot
 * Chat, a provider extension), spoken to as a LangChain chat model. The only file that touches
 * `vscode.lm`. The platform has no system role, so the system prompt goes as the first User
 * message; structured output uses the port's synthetic tool, as there is no JSON-schema or strict
 * mode.
 */
import * as vscode from 'vscode';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { BaseChatModel, type BaseChatModelCallOptions } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage, type MessageContent, type UsageMetadata } from '@langchain/core/messages';
import { ChatGenerationChunk, type ChatResult } from '@langchain/core/outputs';
import { cancelledError, ModelPortError } from '../ai/model/modelPort';
import { isRecord } from '../utils/isRecord';
import { toPortError, type ChatTool, type ProviderChat } from '../ai/model/providerModelPort';
import { parseJson } from '../ai/support/inputNormalization';
import { LIVE_MODEL_ID_PREFIX } from '../ai/providers/modelEntries';
import type { Logger } from '../utils/log';
import type { LiveModel } from '../ai/providers/modelLanes';

/** One language model as the host lists it, free of `vscode` types except the handle. */
export interface LmModelInfo extends LiveModel {
  readonly family: string;
  readonly version: string;
  /** Opaque to every caller but {@link createVscodeLmChat}. */
  readonly model: vscode.LanguageModelChat;
}

function toInfo(model: vscode.LanguageModelChat): LmModelInfo {
  const { id, name, vendor, family, version, maxInputTokens } = model;
  return { selectionId: `${LIVE_MODEL_ID_PREFIX}${vendor}/${id}`, id, name, vendor, family, version, maxInputTokens, model };
}

/** The vendor in a selection id that {@link toInfo} built. */
export function vendorOfSelection(selectionId: string): string {
  if (!selectionId.startsWith(LIVE_MODEL_ID_PREFIX)) return '';
  const slash = selectionId.indexOf('/', LIVE_MODEL_ID_PREFIX.length);
  return slash < 0 ? '' : selectionId.slice(LIVE_MODEL_ID_PREFIX.length, slash);
}

/**
 * Smallest input window a Copilot subscription model may report and still be offered. Applies
 * only to models with known windows; zero means unknown. A too-large request is not refused here:
 * the provider's error passes through.
 */
const MIN_OFFERED_WINDOW_TOKENS = 32_000;

/** Internal VS Code utility and dictation models (including `-luna` aliases) are never offered. */
const INTERNAL_COPILOT_ID = /^(?:copilot-utility|copilot-dictation)|-luna$/i;

/**
 * The Copilot CLI agent host lists models that refuse direct requests and wait on sign-in, so an
 * unfiltered `selectChatModels()` may never settle.
 */
const AGENT_HOST_VENDOR = 'copilotcli';

/**
 * Why a listed model is hidden, or `undefined` when it is offered. Copilot models are hidden when
 * internal, or when their reported window, if any, is below {@link MIN_OFFERED_WINDOW_TOKENS}; a
 * window of 0 is unknown and stays offered. Other vendors, such as bring-your-own-key providers,
 * are never hidden.
 */
function hiddenReason(model: vscode.LanguageModelChat): string | undefined {
  if (model.vendor !== 'copilot') return undefined;
  if (model.maxInputTokens > 0 && model.maxInputTokens < MIN_OFFERED_WINDOW_TOKENS) return `window below ${MIN_OFFERED_WINDOW_TOKENS}`;
  return INTERNAL_COPILOT_ID.test(model.id) || INTERNAL_COPILOT_ID.test(model.family) ? 'internal alias' : undefined;
}

/**
 * Copilot Auto routes on the text of the last User message and rejects a follow-up that ends in
 * tool results. Workaround for https://github.com/microsoft/vscode/issues/340675; drop it once Auto
 * routes requests whose last message carries only tool results.
 */
const COPILOT_AUTO_ROUTING_TEXT = 'Continue.';

/**
 * Family and version reported for Copilot Auto requests. The `vscode.lm` response names no served
 * model, and the catalog family may not match the routed model.
 */
const COPILOT_AUTO_ROUTING = { family: 'auto', version: 'routed by Copilot' } as const;

function isCopilotAuto(model: { readonly vendor: string; readonly id: string }): boolean {
  return model.vendor === 'copilot' && model.id === 'auto';
}

/**
 * Vendors declared in `contributes.languageModelChatProviders` (`languageModels` before VS Code
 * 1.104) by installed extensions. `vscode.lm` has no vendor listing, and VS Code requires the
 * declaration for every registered provider.
 */
function declaredVendors(): string[] {
  const vendors = vscode.extensions.all.flatMap((extension) => {
    const contributes: unknown = isRecord(extension.packageJSON) ? extension.packageJSON.contributes : undefined;
    const providers: unknown[] = isRecord(contributes) ? [contributes.languageModelChatProviders, contributes.languageModels].flat() : [];
    return providers.flatMap((provider) => (isRecord(provider) && typeof provider.vendor === 'string' ? [provider.vendor] : []));
  });
  return [...new Set(vendors)].filter((vendor) => vendor !== AGENT_HOST_VENDOR);
}

const LM_VENDOR_TIMEOUT_MS = 10_000;

function selectVendorModels(vendor: string, timeoutMs: number): Promise<vscode.LanguageModelChat[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve(vscode.lm.selectChatModels({ vendor })).finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);
}

/**
 * Lists models vendor by vendor, so {@link AGENT_HOST_VENDOR} is never queried. Models that {@link
 * hiddenReason} rejects are left out. Each listed model gets one debug line, offered or hidden;
 * Copilot Auto logs family `auto` because its catalog family can differ from the routed model.
 */
export async function loadLmCatalog(logger?: Logger, timeoutMs = LM_VENDOR_TIMEOUT_MS): Promise<readonly LmModelInfo[]> {
  const vendors = declaredVendors();
  const settled = await Promise.allSettled(vendors.map((vendor) => selectVendorModels(vendor, timeoutMs)));
  const models: vscode.LanguageModelChat[] = [];
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]!;
    if (result.status === 'fulfilled') models.push(...result.value);
    else logger?.warn(`VS Code language model catalog query failed for vendor=${vendors[i]}`);
  }
  return models.filter((model) => {
    const reason = hiddenReason(model);
    const family = isCopilotAuto(model) ? COPILOT_AUTO_ROUTING.family : model.family;
    logger?.debug(`VS Code language model vendor=${model.vendor} id=${model.id} family=${family} maxInputTokens=${model.maxInputTokens} ${reason ? `hidden (${reason})` : 'offered'}`);
    return reason === undefined;
  }).map(toInfo);
}

/** The model a live selection id names, if the catalog has it. */
function findLmModel(catalog: readonly LmModelInfo[] | undefined, id: string): LmModelInfo | undefined {
  return catalog?.find((info) => info.selectionId === id);
}

/** The chat for a catalog model id, or `undefined` when the catalog lacks it. */
export function lmChatFor(catalog: readonly LmModelInfo[] | undefined): (id: string) => ProviderChat | undefined {
  return (id) => {
    const info = findLmModel(catalog, id);
    return info && createVscodeLmChat(info.model);
  };
}

/** Calls `listener` whenever the host's model list changes. */
export function onLmModelsChanged(listener: () => void): { dispose(): void } {
  return vscode.lm.onDidChangeChatModels(listener);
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
 * Converts one message to the platform shape. The platform has no system role, so system messages
 * become User messages. Assistant turns keep text and tool calls only. A tool message's `status` is
 * dropped because `LanguageModelToolResultPart` has no error flag; the failure reaches the model
 * through its content.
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

/**
 * Token usage from the UTF-8 JSON data part some providers stream (OpenAI field names), an
 * undocumented convention, not a VS Code contract; `undefined` when malformed.
 */
function parseUsageData(data: unknown): UsageMetadata | undefined {
  if (!(data instanceof Uint8Array)) return undefined;
  const raw = parseJson(new TextDecoder().decode(data));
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

const MODEL_UNAVAILABLE_MESSAGE = 'This model is not available to extensions. Pick another model.';

/** VS Code shows this in its language-model access dialog. */
const ACCESS_JUSTIFICATION = 'Data Lineage Viz uses the selected model to analyse your SQL lineage.';

const NO_PERMISSION_MESSAGE = 'Language model access was not allowed. Allow it in the Accounts menu (Manage Language Model Access) or pick another model.';

/**
 * A listed model the host refuses to serve: `NotFound`, or a provider `model_not_supported` code,
 * which only appears inside a failed request's message.
 */
function isModelUnavailable(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === 'NotFound' || (typeof error.message === 'string' && error.message.includes('model_not_supported'));
}

/**
 * Converts a tool to the host shape. Core `withStructuredOutput` also leaves the description on the
 * schema root, so it is sent once, as the tool's description, not inside `inputSchema`.
 */
function toHostTool({ function: { name, description, parameters } }: ChatTool): { name: string; description: string; inputSchema: Record<string, unknown> } {
  const { description: root, ...rest } = parameters;
  return { name, description, inputSchema: root === description ? rest : parameters };
}

/** The call options: OpenAI-form tools the port binds with {@link VscodeLmChatModel.bindTools}. */
interface VscodeLmCallOptions extends BaseChatModelCallOptions {
  tools?: ChatTool[];
}

/**
 * A `vscode.lm` model as a LangChain chat model. The reply streams as text chunks and whole tool
 * calls, then one final chunk carrying the last readable usage part, and a `finish_reason` only
 * when a usage part arrived. Failures are {@link ModelPortError}s.
 * @internal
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
    // LangChain drops an aborted stream without closing it, so the host stream is closed here.
    let host: AsyncIterator<unknown> | undefined;
    // A provider may ignore the token, so a stopped turn does not wait for its answer.
    let stop!: (reason: Error) => void;
    const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
    stopped.catch(() => undefined);
    const close = () => {
      const active = host;
      host = undefined;
      void active?.return?.().catch(() => undefined);
    };
    const cancel = () => {
      stop(cancelledError());
      cancellation.cancel();
      close();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const chunk = (message: AIMessageChunk) => new ChatGenerationChunk({ message, text: typeof message.content === 'string' ? message.content : '' });
    try {
      if (signal?.aborted) throw cancelledError();
      // No tool mode: VS Code's default (Auto) applies. A Required mode reaches the provider as a
      // forced tool choice, which Anthropic rejects.
      const opening = this.model.sendRequest(messages.map(toVscodeMessage), {
        justification: ACCESS_JUSTIFICATION,
        ...(tools.length > 0 ? { tools: tools.map(toHostTool) } : {}),
      }, cancellation.token).then((response) => {
        const opened = response.stream[Symbol.asyncIterator]();
        host = opened;
        if (signal?.aborted) close(); // Answered after Stop: nobody reads this stream.
        return opened;
      });
      const iterator = await Promise.race([stopped, opening]);
      let calls = 0;
      let usage: UsageMetadata | undefined;
      let ended = false;
      const read = () => Promise.race([stopped, iterator.next()]);
      for (let next = await read(); !next.done; next = await read()) {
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
      host = undefined; // Finished naturally: nothing left to close.
      // VS Code passes no finish reason, and a stream cut at the output cap looks finished. A usage
      // part is an undocumented convention some providers send: seen, the provider ended the
      // stream and a finish reason is set; absent, it proves nothing (a cap cut can arrive without
      // one, and so can a finished reply), so none is set.
      yield chunk(new AIMessageChunk({
        content: '',
        ...(ended ? { response_metadata: { finish_reason: calls > 0 ? 'tool_calls' : 'stop' } } : {}),
        ...(usage ? { usage_metadata: usage } : {}),
      }));
    } catch (error) {
      if (isModelUnavailable(error)) throw new ModelPortError('model_not_found', MODEL_UNAVAILABLE_MESSAGE, error);
      if (isRecord(error) && error.code === 'NoPermissions') throw new ModelPortError('no_permission', NO_PERMISSION_MESSAGE, error);
      throw toPortError(error, signal, isRecord(error) && error.code === 'Blocked' ? 'blocked' : undefined);
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (host) cancel();
      cancellation.dispose();
    }
  }
}

/**
 * Wraps the live `model` as a provider chat with no model options. A Copilot Auto request ending in
 * a tool result gets a trailing User {@link COPILOT_AUTO_ROUTING_TEXT}, sent and traced like any
 * message.
 *
 * @internal Exported for tests.
 */
export function createVscodeLmChat(model: vscode.LanguageModelChat): ProviderChat {
  const { selectionId, name, vendor, family, version } = toInfo(model);
  const chat = new VscodeLmChatModel(model);
  return {
    id: `provider:${selectionId}`,
    identity: { id: selectionId, name, vendor, ...(isCopilotAuto(model) ? COPILOT_AUTO_ROUTING : { family, version }) },
    wire: { lane: 'vscode-lm' },
    request: (messages) => ({
      model: chat,
      messages: isCopilotAuto(model) && ToolMessage.isInstance(messages.at(-1))
        ? [...messages, new HumanMessage(COPILOT_AUTO_ROUTING_TEXT)]
        : [...messages],
      toolChoice: 'auto',
    }),
  };
}
