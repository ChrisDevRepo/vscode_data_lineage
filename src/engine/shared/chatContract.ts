import { z } from 'zod';

/**
 * Chat contract: the messages between the extension host and the chat view (the docked pane in
 * the graph webview). The frames join the two main-panel unions in `bridgeContract.ts`.
 */

/** What the host's turn error and the composer notice both say when no `ai.models` entry exists. */
export const NO_MODEL_MESSAGE = 'No model is configured. Run Data Lineage: Add AI Model, or use Add model in the chat.';
/** Empty catalog guidance when the viewer cannot configure models. */
export const NO_AVAILABLE_MODELS = 'No models are available.';

/** Composer notice when `vscode-lm` mode is active and VS Code lists no language model. */
export const NO_VSCODE_LM_MODEL_MESSAGE = 'No VS Code language model is available. Sign in to a provider in VS Code, or switch dataLineageViz.ai.provider to "api-key".';

/**
 * The commands the composer lists when the user types `/`. `trace` and `search` pin the entry
 * route, `clear` and `new` start a new chat; the host recognizes exactly these
 * (`ai/agent/slashCommands.ts`).
 */
export const CHAT_COMMANDS = [
  { id: 'trace', description: 'Trace the lineage of an object or column' },
  { id: 'search', description: 'Search the objects of the project' },
  { id: 'clear', description: 'Start a new chat' },
  { id: 'new', description: 'Start a new chat' },
] as const;

/** The one definition of a turn event: the runtime's sink emits it and the bridge validates it. */
const TurnEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('status'),
    phase: z.enum(['thinking', 'scoping', 'tool', 'synthesizing']),
    label: z.string(),
  }),
  z.object({ type: z.literal('text'), delta: z.string() }),
  z.object({
    type: z.literal('gate'),
    gateId: z.string(),
    gate: z.string(),
    /** The approval card as markdown: depth, scope, schemas, tracing, analysis, objects, skips. */
    summary: z.string(),
    /** The held proposal's full plan as markdown, behind a disclosure; `objects` counts nodes. */
    fullPlan: z.object({ markdown: z.string(), objects: z.number() }).optional(),
  }),
  z.object({ type: z.literal('error'), message: z.string(), recoverable: z.boolean().optional() }),
  z.object({
    type: z.literal('terminal'),
    status: z.enum(['ok', 'error', 'cancelled']),
  }),
]).readonly();

/** One output event of a graph-owned turn. */
export type TurnEvent = z.infer<typeof TurnEventSchema>;

/**
 * Where a picker model comes from: GitHub Copilot (vendor `copilot` on `vscode.lm`), another
 * `vscode.lm` provider VS Code manages (BYOK), an `ai.models` entry of one named provider (Azure AI
 * Foundry; an OpenAI entry that signs in with ChatGPT, else with a key; Anthropic), or any other
 * `ai.models` OpenAI-compatible entry (`api-key`). The array is the picker's group order, top to
 * bottom.
 */
export const CHAT_MODEL_GROUPS = ['copilot', 'vscode-byok', 'azure', 'chatgpt', 'openai', 'anthropic', 'api-key'] as const;
const ChatModelGroupSchema = z.enum(CHAT_MODEL_GROUPS);
export type ChatModelGroup = z.infer<typeof ChatModelGroupSchema>;

const ChatModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  group: ChatModelGroupSchema,
  /** Thinking levels the picker offers for this model; absent: no level switch. */
  efforts: z.array(z.string()).optional(),
  /** The thinking level in use. */
  effort: z.string().optional(),
});

/** One turn event; `turnId` is `<session id>:<request id>` and rides every turn message. */
const ChatEventMsgSchema = z.object({
  type: z.literal('chat.event'),
  turnId: z.string(),
  event: TurnEventSchema,
  /** Set on a gate event while a finished analysis is shown: approving replaces it. */
  replacesAnalysis: z.boolean().optional(),
});

/** An id the chat can send back to select, approve or stop. */
export const ChatIdSchema = z.string().min(1).max(256);

/** One suggested next prompt; a host-owned action carries the identity of its current offer. */
const ChatFollowupSchema = z.object({ label: z.string(), prompt: z.string(), offerId: ChatIdSchema.optional() });
export type ChatFollowup = z.infer<typeof ChatFollowupSchema>;

/** Composer state: the picker lists, the selection, whether a turn runs, and the follow-ups. */
const ChatStateMsgSchema = z.object({
  readOnlyCatalog: z.boolean().optional(),
  type: z.literal('chat.state'),
  provider: z.enum(['vscode-lm', 'api-key']),
  models: z.array(ChatModelSchema),
  selectedModelId: z.string(),
  busy: z.boolean(),
  turnId: z.string().optional(),
  /** User message to display when the host starts a turn for a follow-up action. */
  acceptedFollowup: z.string().optional(),
  /** Follow-up buttons for the session; empty while a turn runs or a gate is pending. */
  followups: z.array(ChatFollowupSchema),
});

/** Finished exchanges of the session transcript, oldest first; replaces the view's list. */
const ChatHistoryMsgSchema = z.object({
  type: z.literal('chat.history'),
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string() })),
});

/** Host→webview chat frames, joined into `ExtensionToWebviewMsgSchema`. */
export const ChatToWebviewMsgSchemas = [ChatEventMsgSchema, ChatStateMsgSchema, ChatHistoryMsgSchema] as const;

/** Webview→host chat frames, joined into `MainPanelToExtensionMsgSchema`; a refine decision
 * carries the change as `text`. */
export const ChatToExtensionMsgSchemas = [
  // The model shown when the user sent the request. Older clients omit it.
  z.object({ type: z.literal('chat.send'), text: z.string().min(1), modelId: ChatIdSchema.optional() }),
  z.object({ type: z.literal('chat.followup'), offerId: ChatIdSchema, modelId: ChatIdSchema.optional() }),
  z.object({ type: z.literal('chat.cancel'), turnId: ChatIdSchema }),
  z.object({
    type: z.literal('chat.gate'),
    turnId: ChatIdSchema,
    gateId: ChatIdSchema,
    decision: z.enum(['approve', 'refine', 'cancel']),
    text: z.string().optional(),
  }).refine((msg) => msg.decision !== 'refine' || (msg.text ?? '').trim().length > 0, {
    path: ['text'],
    message: 'A refine decision needs the requested change as text.',
  }),
  z.object({ type: z.literal('chat.newChat') }),
  /**
   * Opens the host's guided model commands: Add AI Model, the Manage AI Models menu, or VS Code's
   * language models editor.
   */
  z.object({ type: z.literal('chat.modelCommand'), command: z.enum(['add', 'manage', 'manage-vscode']) }),
  z.object({ type: z.literal('chat.selectModel'), modelId: ChatIdSchema }),
  z.object({ type: z.literal('chat.selectEffort'), modelId: ChatIdSchema, effort: ChatIdSchema }),
  z.object({ type: z.literal('chat.ready') }),
] as const;

/** Chat frames sent from the chat view to the extension host. */
export type ChatToExtensionMsg = z.infer<(typeof ChatToExtensionMsgSchemas)[number]>;

/** Chat frames sent from the extension host to a chat view. */
export type ChatToWebviewMsg = z.infer<(typeof ChatToWebviewMsgSchemas)[number]>;
