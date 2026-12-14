import { z } from 'zod';

/**
 * Chat contract: the messages between the extension host and the chat view (the docked pane in
 * the graph webview). The frames join the two main-panel unions in `bridgeContract.ts`.
 */

/** The shape of a model command id; the host accepts only the ones it declared. */
const MODEL_COMMAND = /^[a-z]+(?:-[a-z]+)*$/;

/** What the host's turn error and the composer notice both say when no `ai.models` entry exists. */
export const NO_MODEL_MESSAGE = 'No model is configured. Run Data Lineage: Add AI Model, or use Add model in the chat.';
/** Empty catalog guidance when the viewer cannot configure models. */
export const NO_AVAILABLE_MODELS = 'No models are available.';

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
 * One picker group, the source a model comes from, as the host registers it: the base groups below
 * plus the ones a host lane adds. `order` is the group's place, top to bottom. `manage` adds a row
 * under the group's models that sends one of the host's declared model commands.
 */
const ChatGroupSchema = z.object({
  id: z.string().min(1),
  heading: z.string().min(1),
  order: z.number(),
  manage: z.object({ command: z.string().regex(MODEL_COMMAND), label: z.string().min(1) }).optional(),
});
export type ChatGroup = z.infer<typeof ChatGroupSchema>;

/**
 * The groups every host has: an `ai.models` entry of Azure AI Foundry, OpenAI or Anthropic, or any
 * other OpenAI-compatible endpoint (`api-key`).
 */
export const BASE_MODEL_GROUPS: readonly ChatGroup[] = [
  { id: 'azure', heading: 'Azure AI Foundry', order: 20 },
  { id: 'openai', heading: 'OpenAI', order: 40 },
  { id: 'anthropic', heading: 'Anthropic', order: 50 },
  { id: 'api-key', heading: 'Other endpoints', order: 60 },
];

const ChatModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** A group id of the same frame's `groups`. */
  group: z.string(),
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
  /** The host's active transport mode: `api-key`, or the id of a lane that lists live models. */
  provider: z.string(),
  /** Set while a host lane lists live models in place of the `ai.models` entries. */
  live: z.object({ label: z.string(), emptyNotice: z.string() }).optional(),
  /** The picker's groups; each model names one. */
  groups: z.array(ChatGroupSchema),
  models: z.array(ChatModelSchema),
  selectedModelId: z.string(),
  busy: z.boolean(),
  turnId: z.string().optional(),
  /** User message to display when the host starts a turn for a follow-up action. */
  acceptedFollowup: z.string().optional(),
  /** Follow-up buttons for the session; empty while a turn runs or a gate is pending. */
  followups: z.array(ChatFollowupSchema),
}).refine((state) => state.models.every((model) => state.groups.some((group) => group.id === model.group)), {
  path: ['models'],
  message: 'Every picker model must name a group of the frame.',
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
   * Opens one of the host's guided model commands: `add`, `manage` or a command a host lane
   * declares on its group. The host rejects a command it did not declare.
   */
  z.object({ type: z.literal('chat.modelCommand'), command: z.string().regex(MODEL_COMMAND) }),
  z.object({ type: z.literal('chat.selectModel'), modelId: ChatIdSchema }),
  z.object({ type: z.literal('chat.ready') }),
] as const;

/** Chat frames sent from the chat view to the extension host. */
export type ChatToExtensionMsg = z.infer<(typeof ChatToExtensionMsgSchemas)[number]>;

/** Chat frames sent from the extension host to a chat view. */
export type ChatToWebviewMsg = z.infer<(typeof ChatToWebviewMsgSchemas)[number]>;
