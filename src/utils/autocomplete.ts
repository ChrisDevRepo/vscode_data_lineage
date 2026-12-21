import type { ObjectType } from '../engine/types';
import { searchCatalog } from './modelSearch';

/** Searchable node fields required by autocomplete. */
export interface AutocompleteNode {
  /** Unique identifier of the node. */
  id: string;
  /** Name of the database object. */
  name: string;
  /** Schema name the object belongs to. */
  schema: string;
  /** The type of database object (e.g., Table, View). */
  type: ObjectType;
}

/** Exact selection or free-text graph search. */
export type SearchTarget = { nodeId: string } | { name: string };

/**
 * Ranks suggestions for a term. Terms under 2 characters yield none (noise, cost).
 */
export function filterSuggestions(
  nodes: AutocompleteNode[],
  term: string,
  limit = 10,
): AutocompleteNode[] {
  if (term.length < 2) return [];
  return searchCatalog(nodes, term, limit);
}
