'use client';

import { useEffect } from 'react';

interface KeyboardHandlers {
  onRotate: () => void;
  onDelete: () => void;
  onEscape: () => void;
  onSelectAll: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onPin: () => void;
  onUnpin: () => void;
}

/** Attach global keyboard shortcuts for the layout editor. */
export function useKeyboardShortcuts(handlers: KeyboardHandlers) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target;
      if (
        e.defaultPrevented || e.isComposing || e.altKey ||
        document.querySelector('dialog[open], [aria-modal="true"]') ||
        !(target instanceof HTMLElement || target instanceof SVGElement) ||
        target.closest('input, textarea, select, [contenteditable], [role="textbox"]')
      ) return;

      const key = e.key.toLowerCase();
      if (e.ctrlKey || e.metaKey) {
        if (key === 'z' && e.shiftKey || key === 'y') handlers.onRedo();
        else if (key === 'z') handlers.onUndo();
        else if (key === 'a') handlers.onSelectAll();
        else return; // Keep native browser shortcuts, including Print and Reload.
      } else {
        if (e.repeat) return;
        if (key === 'r') handlers.onRotate();
        else if (key === 'delete' || key === 'backspace') handlers.onDelete();
        else if (key === 'escape') handlers.onEscape();
        else if (key === 'p') {
          if (e.shiftKey) handlers.onUnpin();
          else handlers.onPin();
        } else return;
      }
      e.preventDefault();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handlers]);
}
