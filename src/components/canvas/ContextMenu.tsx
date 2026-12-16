'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

interface ContextMenuProps {
  clientX: number;
  clientY: number;
  isPinned: boolean;
  sheetCount: number;
  currentSheetIndex: number;
  onClose: () => void;
  onRotate: () => void;
  onPin: () => void;
  onUnpin: () => void;
  onMoveToSheet: (sheetIndex: number) => void;
  onAssignToSheet: (sheetIndex: number) => void;
  onRemoveFromSheet: () => void;
  onExcludeFromOptimization: () => void;
}

export default function ContextMenu({
  clientX,
  clientY,
  isPinned,
  sheetCount,
  currentSheetIndex,
  onClose,
  onRotate,
  onPin,
  onUnpin,
  onMoveToSheet,
  onAssignToSheet,
  onRemoveFromSheet,
  onExcludeFromOptimization,
}: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8))}px`;
    el.querySelector('button')?.focus({ preventScroll: true });
  }, [clientX, clientY]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const item = (label: string, onClick: () => void) => (
    <button key={label} onClick={() => { onClick(); onClose(); }}>{label}</button>
  );

  const otherSheets = Array.from({ length: sheetCount }, (_, i) => i).filter(i => i !== currentSheetIndex);

  return createPortal(
    <div ref={ref} className="sheet-menu" role="group" aria-label="Part actions"
      onContextMenu={e => e.preventDefault()}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) onClose(); }}>
      {item('Rotate 90°', onRotate)}
      {isPinned ? item('Unpin', onUnpin) : item('Pin position', onPin)}
      {otherSheets.length > 0 && (
        <>
          <span>Move and pin</span>
          <div>{otherSheets.map(i => item(`Sheet ${i + 1}`, () => onMoveToSheet(i)))}</div>
          <span>Assign for re-optimization</span>
          <div>{otherSheets.map(i => item(`Sheet ${i + 1}`, () => onAssignToSheet(i)))}</div>
        </>
      )}
      {item('Reset placement', onRemoveFromSheet)}
      {item('Exclude from layout', onExcludeFromOptimization)}
    </div>,
    document.body
  );
}
