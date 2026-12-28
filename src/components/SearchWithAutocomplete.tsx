import { memo, useMemo, useCallback, useId, useState } from 'react';
import { FloatingPortal, useFloating, offset, flip, shift, size, autoUpdate } from '@floating-ui/react';
import type { ObjectType } from '../engine/types';
import { filterSuggestions, type AutocompleteNode, type SearchTarget } from '../utils/autocomplete';
import { partitionByVisibility } from '../utils/partitionByVisibility';
import { useAutocomplete } from '../hooks/useAutocomplete';
import { useAppShortcut } from '../hooks/useKeyboardShortcut';
import { SuggestionList, suggestionOptionId } from './ui/SuggestionList';
import { Tooltip } from './ui/Tooltip';
import { CloseIcon } from './ui/CloseIcon';
import { disabledControl } from './ui/disabledControl';
import { TraceIcon } from './ui/TraceIcon';

interface SearchWithAutocompleteProps {
  /** Callback to focus an exact selection or search free text. */
  onExecuteSearch?: (target: SearchTarget) => void;
  onStartTrace?: (nodeId: string) => void;
  /** When set, Start Trace renders disabled with this reason instead of starting a trace. */
  startTraceDisabledReason?: string;
  /** Flattened list of all nodes in the project for autocomplete suggestions. */
  allNodes?: Array<{ id: string; name: string; schema: string; type: ObjectType }>;
  /** Node IDs rendered in the graph; partitions suggestions into "In View" and "Other". */
  visibleNodeIds: Set<string>;
  /** Working-set node IDs collapsed in a schema cluster; a third suggestion partition when set. */
  collapsedSchemaNodeIds?: Set<string>;
}

/** Searches graph nodes and partitions autocomplete results by their rendered visibility. */
export const SearchWithAutocomplete = memo(function SearchWithAutocomplete({
  onExecuteSearch,
  onStartTrace,
  startTraceDisabledReason,
  allNodes = [],
  visibleNodeIds,
  collapsedSchemaNodeIds,
}: SearchWithAutocompleteProps) {
  const [searchTerm, setSearchTerm] = useState('');

  const allSuggestions = useMemo(
    () => filterSuggestions(allNodes, searchTerm),
    [allNodes, searchTerm],
  );

  const { visible: suggestions, clustered: collapsedSuggestions, other: otherSuggestions } = useMemo(
    () => partitionByVisibility(allSuggestions, n => n.id, visibleNodeIds, collapsedSchemaNodeIds),
    [allSuggestions, visibleNodeIds, collapsedSchemaNodeIds],
  );

  const allVisibleSuggestions = useMemo(
    () => [...suggestions, ...collapsedSuggestions, ...otherSuggestions],
    [suggestions, collapsedSuggestions, otherSuggestions],
  );
  const {
    selectedIndex,
    setSelectedIndex,
    isOpen,
    setIsOpen,
    inputRef,
    dropdownRef,
    handleArrowKeys,
  } = useAutocomplete(allVisibleSuggestions, searchTerm, true);

  const showNoResults = isOpen && allSuggestions.length === 0;
  const isListShown = isOpen && !showNoResults;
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
          Object.assign(elements.floating.style, { minWidth: `${rects.reference.width}px`, width: '360px', maxWidth: '420px' });
        },
      }),
    ],
  });

  const mergedDropdownRef = useCallback((node: HTMLDivElement | null) => {
    dropdownRef.current = node;
    refs.setFloating(node);
  }, [dropdownRef, refs]);

  useAppShortcut('quickJump', () => inputRef.current?.focus(), true);

  const closeSearch = useCallback(() => {
    setSearchTerm('');
    setIsOpen(false);
  }, [setIsOpen]);

  const executeSearch = useCallback((target: SearchTarget) => {
    onExecuteSearch?.(target);
    closeSearch();
  }, [onExecuteSearch, closeSearch]);

  const selectSuggestion = useCallback((node: AutocompleteNode) => {
    executeSearch({ nodeId: node.id });
  }, [executeSearch]);

  return (
    <div className="relative" ref={refs.setReference}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="Quick Jump"
        aria-expanded={isListShown}
        aria-controls={isListShown ? listId : undefined}
        aria-activedescendant={isListShown ? suggestionOptionId(listId, selectedIndex) : undefined}
        aria-autocomplete="list"
        value={searchTerm}
        onChange={(e) => setSearchTerm(e.target.value)}
        onKeyDown={(e) => {
          handleArrowKeys(e);
          if (e.key === 'Enter' && onExecuteSearch) {
            e.preventDefault();
            if (allVisibleSuggestions.length > 0) {
              selectSuggestion(allVisibleSuggestions[Math.max(0, Math.min(selectedIndex, allVisibleSuggestions.length - 1))]);
            } else if (searchTerm.trim()) {
              executeSearch({ name: searchTerm.trim() });
            }
          } else if (e.key === 'Escape') {
            if (searchTerm || isOpen) e.stopPropagation();
            closeSearch();
          }
        }}
        placeholder="Quick Jump..."
        className="h-9 w-full pl-3 pr-9 text-sm rounded-sm transition-colors focus:outline-hidden ln-input"
      />
      {searchTerm ? (
        <button
          onClick={() => { setSearchTerm(''); setIsOpen(false); }}
          className="absolute right-0 top-0 h-9 w-9 flex items-center justify-center ln-text-muted hover:opacity-70"
          aria-label="Clear search"
        >
          <CloseIcon />
        </button>
      ) : (
        <div className="absolute right-0 top-0 h-9 w-9 flex items-center justify-center pointer-events-none ln-text-placeholder">
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth="2" stroke="currentColor" className="w-4 h-4">
            <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
          </svg>
        </div>
      )}

      {isListShown && (
        <FloatingPortal>
          <SuggestionList
            id={listId}
            suggestions={suggestions}
            collapsedSuggestions={collapsedSuggestions}
            otherSuggestions={otherSuggestions}
            selectedIndex={selectedIndex}
            onSelect={selectSuggestion}
            onHover={setSelectedIndex}
            dropdownRef={mergedDropdownRef}
            style={floatingStyles}
            renderAction={onStartTrace ? (node) => {
              const trigger = disabledControl(
                (e: React.MouseEvent) => {
                  e.stopPropagation();
                  onStartTrace(node.id);
                  setSearchTerm('');
                  setIsOpen(false);
                },
                !!startTraceDisabledReason,
                startTraceDisabledReason,
                'Start Trace',
              );
              return (
                <Tooltip content={trigger.tooltip}>
                  <button
                    onClick={trigger.onClick}
                    disabled={trigger.disabled}
                    aria-label={`Start Trace from ${node.name}`}
                    className="shrink-0 w-7 h-7 flex items-center justify-center rounded-sm hover:opacity-70 ln-text-link disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:opacity-40"
                  >
                  <TraceIcon />
                </button>
                </Tooltip>
              );
            } : undefined}
          />
        </FloatingPortal>
      )}

      {showNoResults && (
        <FloatingPortal>
          <div
            ref={mergedDropdownRef}
            role="status"
            style={floatingStyles}
            className="z-50 rounded-md shadow-lg ln-dropdown px-3 py-2 text-xs ln-text-muted"
          >
            No results found.
          </div>
        </FloatingPortal>
      )}
    </div>
  );
});
