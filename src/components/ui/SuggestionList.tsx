import type { CSSProperties, ReactNode, Ref } from 'react';
import type { AutocompleteNode } from '../../utils/autocomplete';
import { TYPE_LABELS } from '../../utils/schemaColors';
import { Tooltip } from './Tooltip';

/** Id of the option at `index`, which the owning input names in `aria-activedescendant`. */
export const suggestionOptionId = (listId: string, index: number): string => `${listId}-${index}`;

interface SuggestionListProps {
  /** The listbox id, which the owning input names in `aria-controls`. */
  id: string;
  suggestions: AutocompleteNode[];
  selectedIndex: number;
  onSelect: (node: AutocompleteNode) => void;
  onHover: (index: number) => void;
  dropdownRef: Ref<HTMLDivElement>;
  className?: string;
  renderAction?: (node: AutocompleteNode) => ReactNode;
  /** Inline styles from Floating UI positioning; the list renders inside a floating portal. */
  style?: CSSProperties;
  /** Nodes that exist in the model but are not visible in the current filtered view. */
  otherSuggestions?: AutocompleteNode[];
  /**
   * Working-set nodes collapsed inside a schema cluster; selecting one uses the same
   * search/navigation callback as other suggestions.
   */
  collapsedSuggestions?: AutocompleteNode[];
}

function SuggestionRow({
  listId,
  node,
  index,
  selectedIndex,
  onSelect,
  onHover,
  renderAction,
  dimmed = false,
}: {
  listId: string;
  node: AutocompleteNode;
  index: number;
  selectedIndex: number;
  onSelect: (node: AutocompleteNode) => void;
  onHover: (index: number) => void;
  renderAction?: (node: AutocompleteNode) => ReactNode;
  dimmed?: boolean;
}) {
  return (
    <div
      key={node.id}
      id={suggestionOptionId(listId, index)}
      role="option"
      aria-selected={index === selectedIndex}
      className={`px-2 py-1.5 cursor-pointer transition-colors ln-list-item flex items-center justify-between gap-2 ${
        index === selectedIndex ? 'ln-list-item-selected' : ''
      }`}
      style={dimmed ? { opacity: 0.5 } : undefined}
      onClick={() => onSelect(node)}
      onMouseEnter={() => onHover(index)}
    >
      <Tooltip content={node.id} asChild>
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium truncate">{node.name}</div>
          <div className="text-[10px] leading-tight ln-text-muted truncate">
            {node.id} &middot; {TYPE_LABELS[node.type]}
          </div>
        </div>
      </Tooltip>
      {dimmed && (
        <Tooltip content="Not in Current Filter">
          <span className="text-[10px] ln-text-dim select-none shrink-0">{'\u2298'}</span>
        </Tooltip>
      )}
      {renderAction?.(node)}
    </div>
  );
}

/** Keyboard-navigable autocomplete suggestion list; `null` when all partitions are empty. */
export function SuggestionList({
  id,
  suggestions,
  selectedIndex,
  onSelect,
  onHover,
  dropdownRef,
  className = 'w-full',
  renderAction,
  style,
  otherSuggestions = [],
  collapsedSuggestions = [],
}: SuggestionListProps) {
  const total = suggestions.length + collapsedSuggestions.length + otherSuggestions.length;
  if (total === 0) return null;
  const showVisibleHeader = suggestions.length > 0 && (collapsedSuggestions.length > 0 || otherSuggestions.length > 0);

  return (
    <div
      ref={dropdownRef}
      id={id}
      role="listbox"
      aria-label="Suggestions"
      className={`z-50 rounded-md shadow-lg overflow-y-auto ln-dropdown ${className}`}
      style={{ ...style, maxHeight: 320 }}
    >
      {showVisibleHeader && (
        <div className="px-2 py-1 text-[10px] uppercase tracking-wide ln-text-muted">
          Visible
        </div>
      )}
      {suggestions.map((node, index) => (
        <SuggestionRow
          key={node.id}
          listId={id}
          node={node}
          index={index}
          selectedIndex={selectedIndex}
          onSelect={onSelect}
          onHover={onHover}
          renderAction={renderAction}
        />
      ))}
      {collapsedSuggestions.length > 0 && (
        <>
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide ln-text-muted border-t ln-border">
            In Schema Cluster {'\u229e'}
          </div>
          {collapsedSuggestions.map((node, i) => (
            <SuggestionRow
              key={node.id}
              listId={id}
              node={node}
              index={suggestions.length + i}
              selectedIndex={selectedIndex}
              onSelect={onSelect}
              onHover={onHover}
              renderAction={() => (
                <Tooltip content={`Expand schema ${node.schema} to view`}>
                  <span className="text-[10px] ln-text-link select-none shrink-0">{'\u229e'}</span>
                </Tooltip>
              )}
            />
          ))}
        </>
      )}
      {otherSuggestions.length > 0 && (
        <>
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide ln-text-muted border-t ln-border">
            Not in Current Filter {'\u2298'}
          </div>
          {otherSuggestions.map((node, i) => (
            <SuggestionRow
              key={node.id}
              listId={id}
              node={node}
              index={suggestions.length + collapsedSuggestions.length + i}
              selectedIndex={selectedIndex}
              onSelect={onSelect}
              onHover={onHover}
              renderAction={renderAction}
              dimmed
            />
          ))}
        </>
      )}
    </div>
  );
}
