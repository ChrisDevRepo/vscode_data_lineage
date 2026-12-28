import { useState, useRef, useEffect, useCallback } from 'react';
import type { AutocompleteNode } from '../utils/autocomplete';

/**
 * Manages an autocomplete dropdown: visibility (by input length), arrow-key navigation and
 * click-outside closing. Meant to be composed with the component's own selection logic.
 *
 * @param suggestions - Matching nodes to display.
 * @param inputValue - Raw value of the search input.
 * @returns Indices, open state, refs and key handlers.
 */
export function useAutocomplete(suggestions: AutocompleteNode[], inputValue: string, showEmpty = false) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setIsOpen(inputValue.length >= 2 && (showEmpty || suggestions.length > 0));
    setSelectedIndex(0);
  }, [inputValue, suggestions.length, showEmpty]);

  const close = useCallback(() => setIsOpen(false), []);

  useEffect(() => {
    if (!isOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inside = dropdownRef.current?.contains(target) || inputRef.current?.contains(target);
      if (!inside) close();
    };
    document.addEventListener('mousedown', onMouseDown, { capture: true });
    return () => document.removeEventListener('mousedown', onMouseDown, { capture: true });
  }, [isOpen, close]);

  /** Handles ArrowDown/ArrowUp keys. Consumers compose this with their own Enter/Escape logic. */
  const handleArrowKeys = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.min(prev + 1, Math.max(0, suggestions.length - 1)));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
      }
    },
    [suggestions.length],
  );

  return {
    selectedIndex,
    setSelectedIndex,
    isOpen,
    setIsOpen,
    inputRef,
    dropdownRef,
    handleArrowKeys,
  };
}
