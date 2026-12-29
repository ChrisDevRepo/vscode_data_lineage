/**
 * Optional chat lanes. The core ships the API-key providers (OpenAI, Azure, Anthropic and any
 * OpenAI-compatible endpoint); a host adds the rest through {@link ModelPortSources.lanes}. Each
 * lane brings picker groups, the model commands those groups declare, and a live model list.
 */
import { BASE_MODEL_GROUPS, type ChatGroup } from '../../engine/shared/chatContract';
import type { ProviderChat } from '../model/providerModelPort';

/** One model a live lane lists, as the picker offers it. */
export interface LiveModel {
  /** Id the model is offered under: the reserved prefix, then a form only the host reads. */
  readonly selectionId: string;
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  /** The input window the model reports. */
  readonly maxInputTokens: number;
  /** Offered only while it is the saved pick, as the host's own picker tucks it away. */
  readonly secondary?: boolean;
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
  /**
   * The vendor of a selection id, listed or not. A saved pick is forgotten only once its vendor
   * lists other models; omit to keep every saved pick.
   */
  vendorOf?(selectionId: string): string;
  /** The chat a live selection id resolves to right now; `undefined` when it is gone. */
  chat(id: string): ProviderChat | undefined;
  /** What the pane's footer calls the mode. */
  readonly label: string;
  /** Composer notice when the catalog is empty. */
  readonly emptyNotice: string;
}

/** One optional lane a host registers. */
export interface ModelLane {
  /** The `provider` mode that activates the lane. */
  readonly id: string;
  /** The picker groups the lane adds. */
  readonly groups: readonly ChatGroup[];
  readonly live: LiveLane;
}

/** The live lane the `provider` mode activates, if the host registered one. */
export function liveLaneOf(lanes: readonly ModelLane[], mode: string | undefined): LiveLane | undefined {
  return lanes.find((lane) => lane.id === mode)?.live;
}

/** The picker's groups, base and registered, top to bottom. */
export function pickerGroups(lanes: readonly ModelLane[]): readonly ChatGroup[] {
  return [...BASE_MODEL_GROUPS, ...lanes.flatMap((lane) => lane.groups)].sort((a, b) => a.order - b.order);
}

/** The model commands the registered groups declare. */
export function laneCommands(lanes: readonly ModelLane[]): ReadonlySet<string> {
  return new Set(lanes.flatMap((lane) => lane.groups.flatMap((group) => (group.manage ? [group.manage.command] : []))));
}
