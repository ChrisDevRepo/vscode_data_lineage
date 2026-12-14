/**
 * Optional chat lanes. The core ships the API-key providers (OpenAI, Azure, Anthropic and any
 * OpenAI-compatible endpoint); a host adds the rest by registering lanes in
 * {@link ModelPortSources.lanes}: a lane brings its picker groups and headings, the model commands
 * those groups declare, and either a live model list (VS Code language models) or a sign-in for one
 * named provider (ChatGPT). The core imports no lane, so a host that registers none bundles none of
 * their code, strings or picker groups.
 */
import type { BaseMessage } from '@langchain/core/messages';
import { BASE_MODEL_GROUPS, type ChatGroup } from '../../engine/shared/chatContract';
import type { ProviderChat } from '../model/providerModelPort';
import type { NamedModelEntry, NamedProviderId } from './modelEntries';
import type { NamedProvider } from './namedProviders';

/** One model a live lane lists, as the picker offers it. */
export interface LiveModel {
  /** Id the model is offered under: the reserved prefix, vendor and model id. */
  readonly selectionId: string;
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  /** The input window the model reports. */
  readonly maxInputTokens: number;
}

/**
 * Models the host lists live. While the active `provider` mode equals the lane's id, the picker
 * offers these instead of the `ai.models` entries.
 */
export interface LiveLane {
  /** The models listed now; `undefined` until first loaded. */
  catalog(): readonly LiveModel[] | undefined;
  /** The picker group id of a listed model. */
  group(model: LiveModel): string;
  /** The chat a live selection id resolves to right now; `undefined` when it is gone. */
  chat(id: string): ProviderChat | undefined;
  /** What the pane's footer calls the mode. */
  readonly label: string;
  /** Composer notice when the catalog is empty. */
  readonly emptyNotice: string;
}

/** How a signed-in entry's requests differ from a keyed one's. */
export interface SignInRequest {
  /** Options of the provider's chat class that sign-in requires. */
  readonly chatOptions: { readonly zdrEnabled: boolean; readonly maxTokens: number };
  /** Maps each message of a request to the form the account's endpoint accepts. */
  readonly message: (message: BaseMessage) => BaseMessage;
}

/** A sign-in the host offers for one named provider's `auth: sign-in` entries. */
export interface SignInLane {
  readonly provider: NamedProviderId;
  /** The account the entry signs in to; the add wizard names it. */
  readonly account: string;
  /** Picker group id of a signed-in entry. */
  readonly group: string;
  readonly request: SignInRequest;
  /** The entry account's access token, renewed as the host sees fit; asked on every request. */
  token(entry: NamedModelEntry): Promise<string>;
  /** The models the account lists, for a `token` credential. */
  readonly listModels: NonNullable<NamedProvider['listModels']>;
}

/** One optional lane a host registers. */
export interface ModelLane {
  /** Names the lane; a live lane's id is the `provider` mode that activates it. */
  readonly id: string;
  /** The picker groups the lane adds. */
  readonly groups: readonly ChatGroup[];
  readonly live?: LiveLane;
  readonly signIn?: SignInLane;
}

/** The live lane the `provider` mode activates, if the host registered one. */
export function liveLaneOf(lanes: readonly ModelLane[], mode: string): LiveLane | undefined {
  return lanes.find((lane) => lane.live && lane.id === mode)?.live;
}

/** The sign-in a host registered for the entry's provider; `undefined` when it offers none. */
export function signInLaneOf(lanes: readonly ModelLane[], provider: NamedProviderId): SignInLane | undefined {
  return lanes.find((lane) => lane.signIn?.provider === provider)?.signIn;
}

/** The picker's groups, base and registered, top to bottom. */
export function pickerGroups(lanes: readonly ModelLane[]): readonly ChatGroup[] {
  return [...BASE_MODEL_GROUPS, ...lanes.flatMap((lane) => lane.groups)].sort((a, b) => a.order - b.order);
}

/** The model commands the registered groups declare. */
export function laneCommands(lanes: readonly ModelLane[]): ReadonlySet<string> {
  return new Set(lanes.flatMap((lane) => lane.groups.flatMap((group) => (group.manage ? [group.manage.command] : []))));
}
