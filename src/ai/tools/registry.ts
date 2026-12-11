/**
 * Shared provider-neutral tool registry and dispatch seam. `IToolRegistry` is the single dispatch
 * surface and authoritative list of the AI tool catalog: the host builds one, binds each entry's
 * `execute` to its handler and serves its tools to the agent loop, so no
 * parallel array can drift. VS Code-free and Map-backed, so it is unit-testable and usable from a
 * model transport or a LangGraph node.
 */
import type { CtStartBinding, StartObjectSpan } from '../interaction/rules/ctStartBinding';
import type { z } from 'zod';
import type { ModelToolDefinition } from '../model/modelPort';
import type { PendingGate } from '../session/sessionPhase';
import { readToolError, type ToolRejection } from '../support/toolErrorEnvelope';

/**
 * The VS Code-free registry shape for a tool. Canonical entries come from the richer `ToolContract`
 * catalog in `toolDefs.ts`; lightweight third-party/test entries may omit presentation metadata.
 * The executable `RegisteredTool` pairs this shape with a handler at registration.
 */
export interface ToolDefinition {
  /** `snake_case` `verb_noun`, `lineage_`-prefixed, ≤64 chars. */
  readonly name: string;
  /** The single Zod source for this tool's model-facing JSON Schema AND runtime validation. */
  readonly inputSchema: z.ZodType;
  /** Detailed model-facing selection guidance. */
  readonly modelDescription?: string;
  /**
   * Whether invoking the tool reads state or commits a lifecycle transition. Anything except
   * `'read'` runs through the write-serializing effect queue; `'scope_store'` exists because the
   * scope-bundle lookup also stores the discovery-scope artifact, so it must serialize with the
   * other session writers though the model perceives a read.
   */
  readonly effect?: 'read' | 'scope_store' | 'session_start' | 'hop_commit' | 'preview_commit' | 'presentation_commit';
  /**
   * Short user-facing label shown while the tool executes (e.g. "Searching database objects…"). A
   * registered tool that omits it emits no status update, leaving the previous status visible; only
   * unregistered tools fall back to a generic running label.
   */
  readonly progressLabel?: string;
  /**
   * The input of the read that returns the tool's whole default view (the screen card); while its
   * observation is visible, Feedback 2 does not name the tool as a fact reader.
   */
  readonly defaultRead?: Readonly<Record<string, unknown>>;
  /**
   * Whether a rejection of the tool carries the draft the session holds for its repair, which the
   * resend rule names.
   */
  readonly holdsRepairDraft?: true;
  /**
   * Whether a reply carries one call of the tool: each call replaces the whole answer of its
   * phase or hop, so a second call in the same reply competes with the first for the held draft
   * instead of adding to it.
   */
  readonly oneCallPerReply?: true;
}

/** What the caller of one dispatch knows about the call, beyond its input. */
export interface ToolCallContext {
  /** The input schema the model was served for this call, when a phase replaced the catalog's. */
  readonly servedSchema?: z.ZodType;
  /** The turn's verified start designation a CT proposal must anchor to. */
  readonly ctStartBinding?: CtStartBinding;
}

/** Where a reroute into `sm_entry` starts: the origin and the goal a follow-up named. */
export interface EntryTask {
  readonly origin: string;
  readonly missionBrief: string;
  readonly startObjectSpans?: readonly StartObjectSpan[];
}

/** What a call decided beyond its text, declared by the tool that owns the decision. */
export type ToolControl =
  | { readonly kind: 'gate'; readonly gate: PendingGate }
  | { readonly kind: 'reroute'; readonly entry?: EntryTask }
  | { readonly kind: 'refusal'; readonly text: string };

/** The result of one dispatch: the text the model is served and what the tool meant by it. */
export interface ToolResult {
  /** The JSON text served to the model. */
  readonly text: string;
  /** The value `text` serializes. */
  readonly data: object;
  /** The rejection `data` is; a gate, reroute and refusal are rejection-shaped too. */
  readonly rejection: ToolRejection | null;
  /**
   * The decision a gate, reroute or refusal result carries; the turn's phase honors it or reads the
   * rejection.
   */
  readonly control?: ToolControl;
}

/** The result serving `data`: its JSON text and the rejection it is, if any. */
export function toolResult(data: object, control?: ToolControl): ToolResult {
  return { text: JSON.stringify(data), data, rejection: readToolError(data), ...(control ? { control } : {}) };
}

/** A registered tool: a {@link ToolDefinition} plus its bound handler. */
export interface RegisteredTool extends ToolDefinition {
  /**
   * Runs the tool with the raw, model-supplied input unchanged, so handler boundary validation and
   * policy guards stay authoritative and the registry adds no second validation path.
   */
  execute(input: unknown, context?: ToolCallContext): ToolResult | Promise<ToolResult>;
}

/** Provider-neutral tool dispatch + lookup surface. */
export interface IToolRegistry {
  /** Registers a tool; throws on a duplicate name (drift/typo guard). */
  register(tool: RegisteredTool): void;
  /** Dispatches `name` with the raw input and returns the handler's result; throws if unknown. */
  invoke(name: string, input: unknown, callId?: string, context?: ToolCallContext): ToolResult | Promise<ToolResult>;
  /** All registered tools, in registration order. */
  getTools(): readonly RegisteredTool[];
  get(name: string): RegisteredTool | undefined;
  has(name: string): boolean;
}

/** Map-backed {@link IToolRegistry}. */
export class ToolRegistry implements IToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  /** {@inheritDoc IToolRegistry.register} */
  public register(tool: RegisteredTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`ToolRegistry: duplicate tool registration for "${tool.name}"`);
    }
    this.tools.set(tool.name, tool);
  }

  /** {@inheritDoc IToolRegistry.invoke} */
  public invoke(name: string, input: unknown, _callId?: string, context?: ToolCallContext): ToolResult | Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`ToolRegistry: no tool registered under "${name}"`);
    return tool.execute(input, context);
  }

  /** {@inheritDoc IToolRegistry.getTools} */
  public getTools(): readonly RegisteredTool[] {
    return [...this.tools.values()];
  }

  /** {@inheritDoc IToolRegistry.get} */
  public get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** {@inheritDoc IToolRegistry.has} */
  public has(name: string): boolean {
    return this.tools.has(name);
  }

}

/**
 * A read-only view of a registry restricted to an allowed tool-name set, so the phase-aware host
 * loop exposes only the current phase's tools without mutating the registry. Lookup and dispatch
 * are filtered, so a phase-disallowed name fails as an unknown tool; the single dispatch surface is
 * preserved and `register` is disabled because the view is immutable.
 */
export function filterRegistry(reg: IToolRegistry, allowed: ReadonlySet<string>): IToolRegistry {
  const ensure = (name: string): void => {
    if (!allowed.has(name)) throw new Error(`ToolRegistry: no tool registered under "${name}"`);
  };
  return {
    register: () => { throw new Error('filterRegistry: view is read-only'); },
    invoke: (name, input, callId, context) => { ensure(name); return reg.invoke(name, input, callId, context); },
    getTools: () => reg.getTools().filter((t) => allowed.has(t.name)),
    get: (name) => (allowed.has(name) ? reg.get(name) : undefined),
    has: (name) => allowed.has(name) && reg.has(name),
  };
}

/** Returns a read-only registry view with provider schemas replaced for selected visible tools. */
export function overrideRegistrySchemas(
  reg: IToolRegistry,
  overrides: ReadonlyMap<string, z.ZodType>,
): IToolRegistry {
  return resolveRegistrySchemas(
    reg,
    new Map([...overrides].map(([name, schema]) => [name, () => schema])),
  );
}

/**
 * Returns a read-only registry view whose selected provider schemas are resolved on every access:
 * the projection seam for runtime facts resolved immediately before one model generation. Dispatch
 * stays delegated to the unchanged backing registry.
 */
export function resolveRegistrySchemas(
  reg: IToolRegistry,
  resolvers: ReadonlyMap<string, () => z.ZodType>,
): IToolRegistry {
  const projected = (tool: RegisteredTool): RegisteredTool => {
    const resolve = resolvers.get(tool.name);
    if (!resolve) return tool;
    return {
      ...tool,
      get inputSchema(): z.ZodType { return resolve(); },
    };
  };
  return {
    register: () => { throw new Error('resolveRegistrySchemas: view is read-only'); },
    invoke: (name, input, callId, context) => reg.invoke(name, input, callId, { ...context, servedSchema: context?.servedSchema ?? resolvers.get(name)?.() }),
    getTools: () => reg.getTools().map(projected),
    get: (name) => {
      const tool = reg.get(name);
      return tool ? projected(tool) : undefined;
    },
    has: (name) => reg.has(name),
  };
}

/**
 * The registry's tools as the model port takes them: name, selection guidance (the name when none)
 * and input schema.
 */
export function modelToolDefinitions(registry: IToolRegistry): ModelToolDefinition[] {
  return registry.getTools().map((tool) => ({
    name: tool.name,
    description: tool.modelDescription || tool.name,
    inputSchema: tool.inputSchema,
  }));
}
