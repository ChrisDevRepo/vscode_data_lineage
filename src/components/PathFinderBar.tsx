import { memo, useState, useEffect, useCallback, useId, useMemo } from 'react';
import { FloatingPortal, useFloating, offset, flip, shift, size, autoUpdate } from '@floating-ui/react';
import type { ObjectType } from '../engine/types';
import { filterSuggestions } from '../utils/autocomplete';
import { useAutocomplete } from '../hooks/useAutocomplete';
import { SuggestionList, suggestionOptionId } from './ui/SuggestionList';
import { CloseIcon } from './ui/CloseIcon';
import { Tooltip } from './ui/Tooltip';

interface PathFinderBarProps {
  sourceNodeName: string;
  /** Flattened list of all nodes in the graph for target autocomplete. */
  allNodes: Array<{ id: string; name: string; schema: string; type: ObjectType }>;
  /** The result of the last path-finding operation, if any. */
  pathResult: { found: boolean; nodeCount: number; edgeCount: number } | null;
  /** Callback to execute the path search; returns whether a path was found. */
  onFindPath: (targetNodeId: string) => boolean;
  onClose: () => void;
}

/** Collects a target node and delegates shortest-path traversal to the parent graph. */
export const PathFinderBar = memo(function PathFinderBar({
  sourceNodeName,
  allNodes,
  pathResult,
  onFindPath,
  onClose,
}: PathFinderBarProps) {
  const [input, setInput] = useState('');
  const [noConnection, setNoConnection] = useState(false);

  const suggestions = useMemo(() => filterSuggestions(allNodes, input), [allNodes, input]);

  const {
    selectedIndex,
    setSelectedIndex,
    isOpen,
    setIsOpen,
    inputRef,
    dropdownRef,
    handleArrowKeys,
  } = useAutocomplete(suggestions, input);
  const listId = useId();

  const { refs, floatingStyles } = useFloating({
    open: isOpen,
    placement: 'bottom-start',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(4),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      size({
        apply({ rects, elements }) {
          Object.assign(elements.floating.style, { minWidth: `${rects.reference.width}px`, width: '288px' });
        },
      }),
    ],
  });

  const mergedDropdownRef = useCallback((node: HTMLDivElement | null) => {
    dropdownRef.current = node;
    refs.setFloating(node);
  }, [dropdownRef, refs]);

  useEffect(() => {
    inputRef.current?.focus();
  }, [inputRef]);

  const handleSelect = useCallback((nodeId: string) => {
    const found = onFindPath(nodeId);
    setNoConnection(!found);
    setInput('');
    setIsOpen(false);
  }, [onFindPath, setIsOpen]);

  return (
    <div className="ln-trace-config flex items-center justify-between gap-4 px-4 py-2.5">
      <div className="flex items-center gap-3 flex-1 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-sm font-medium ln-text">From:</span>
          <span className="text-sm font-semibold ln-text-link">{sourceNodeName}</span>
        </div>

        <span className="text-sm ln-text-muted shrink-0">&rarr;</span>

        <div className="relative shrink-0" ref={refs.setReference}>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label="Target node"
            aria-expanded={isOpen}
            aria-controls={isOpen ? listId : undefined}
            aria-activedescendant={isOpen ? suggestionOptionId(listId, selectedIndex) : undefined}
            aria-autocomplete="list"
            value={input}
            onChange={(e) => { setInput(e.target.value); setNoConnection(false); }}
            onKeyDown={(e) => {
              handleArrowKeys(e);
              if (e.key === 'Enter') {
                e.preventDefault();
                if (suggestions.length > 0) {
                  handleSelect(suggestions[Math.max(0, Math.min(selectedIndex, suggestions.length - 1))].id);
                }
              } else if (e.key === 'Escape') {
                if (input) {
                  e.stopPropagation();
                  setInput('');
                  setIsOpen(false);
                } else {
                  setIsOpen(false);
                  (e.target as HTMLInputElement).blur();
                }
              }
            }}
            placeholder="Type target node..."
            className="h-9 w-56 pl-3 pr-3 text-sm rounded-sm transition-colors focus:outline-hidden ln-input"
          />

          {isOpen && (
            <FloatingPortal>
              <SuggestionList
                id={listId}
                suggestions={suggestions}
                selectedIndex={selectedIndex}
                onSelect={(node) => handleSelect(node.id)}
                onHover={setSelectedIndex}
                dropdownRef={mergedDropdownRef}
                style={floatingStyles}
              />
            </FloatingPortal>
          )}
        </div>

        {pathResult?.found && !noConnection && (
          <span className="text-xs ln-text-muted shrink-0">
            <span className="font-bold">{pathResult.nodeCount} nodes · {pathResult.edgeCount} edges</span>
          </span>
        )}
        {noConnection && (
          <span role="status" className="text-xs shrink-0 ln-text-warning">
            No connection found
          </span>
        )}
      </div>

      <Tooltip content="Close Path Finder">
        <button
          aria-label="Close Path Finder"
          onClick={() => onClose()}
          className="h-8 w-8 flex items-center justify-center rounded-sm transition-colors ln-btn-secondary shrink-0"
        >
          <CloseIcon />
        </button>
      </Tooltip>
    </div>
  );
});
