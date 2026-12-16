'use client';

import { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import type { OptimizationResult, ManualOverrides, PartInstanceKey, PlacedCut, UnitSystem } from '@/types';
import { placementChanges, type LayoutAction } from '@/hooks/useLayoutEditor';
import { buildMergedSheet, findConflicts, computeUsedArea } from '@/lib/layout-utils';
import { dim, size, dropPosition, fitScale } from './geometry';
import SheetCanvas from './SheetCanvas';
import ContextMenu from './ContextMenu';
import './layout-editor.css';

interface LayoutEditorProps {
  result: OptimizationResult;
  overrides: ManualOverrides;
  selectedKeys: Set<PartInstanceKey>;
  excludedCuts: Array<{ instanceKey: PartInstanceKey; label: string; l: number; w: number }>;
  canUndo: boolean;
  canRedo: boolean;
  showLabels: boolean;
  gridSize: number;
  units: UnitSystem;
  margin: number;
  kerf: number;
  dispatch: (action: LayoutAction) => void;
  onExcludeKeys: (keys: PartInstanceKey[]) => void;
  onRestoreExcludedKey: (key: PartInstanceKey) => void;
  onRestoreAllExcluded: () => void;
  onReoptimize: () => void;
  onReoptimizeAll: () => void;
}

type Point = { x: number; y: number };

export default function LayoutEditor({
  result, overrides, selectedKeys, excludedCuts, canUndo, canRedo, showLabels, gridSize,
  units, margin, kerf, dispatch, onExcludeKeys, onRestoreExcludedKey,
  onRestoreAllExcluded, onReoptimize, onReoptimizeAll,
}: LayoutEditorProps) {
  const [zoom, setZoom] = useState(1);
  const [panMode, setPanMode] = useState(false);
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [notice, setNotice] = useState('');
  const [viewport, setViewport] = useState({ width: 640, height: 520 });
  const port = useRef<HTMLDivElement>(null);
  const pan = useRef<Point | null>(null);
  const { sheets, unplaced } = result;
  useEffect(() => {
    const el = port.current;
    if (!el) return;
    const resize = () => setViewport({
      width: Math.max(120, el.clientWidth - 26),
      height: Math.max(320, Math.min(780, window.innerHeight - 310)),
    });
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    window.addEventListener('resize', resize);
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); };
  }, []);
  const scale = fitScale(sheets, viewport.width, viewport.height) * zoom;

  const { layouts, placed, conflicts, stock } = useMemo(() => {
    const placed = new Map<string, { cut: PlacedCut; index: number }>();
    const conflicts = new Set<string>();
    const stock = new Map<string, { sheet: typeof sheets[number]; count: number }>();
    const layouts = sheets.map((sheet, index) => {
      const cuts = buildMergedSheet(sheet, index, overrides, sheets);
      const issues = findConflicts(cuts, sheet, kerf, margin);
      issues.forEach(key => conflicts.add(key));
      cuts.forEach(cut => placed.set(cut.instanceKey, { cut, index }));
      const key = JSON.stringify([sheet.name, sheet.mat, sheet.w, sheet.l, sheet.t]);
      stock.set(key, { sheet, count: (stock.get(key)?.count ?? 0) + 1 });
      return { sheet, cuts, issues, used: Math.round(computeUsedArea(cuts) / (sheet.w * sheet.l) * 100) };
    });
    return { layouts, placed, conflicts, stock };
  }, [sheets, overrides, kerf, margin]);

  const select = useCallback((keys: string[], additive = false) => {
    setNotice('');
    setMenu(null);
    dispatch({ type: 'SELECT', keys, additive });
  }, [dispatch]);

  const openMenu = useCallback((key: string, x: number, y: number) => {
    select([key]);
    setMenu({ key, x, y });
  }, [select]);

  function move(part: PlacedCut, index: number, x: number, y: number, pin = true) {
    const at = dropPosition(sheets[index], part, x, y, margin, gridSize);
    if (!at) {
      setNotice('This part needs a sheet with matching material, thickness and usable space.');
      return;
    }
    select([part.instanceKey]);
    dispatch({ type: 'EDIT', patches: {
      [part.instanceKey]: pin
        ? { ...at, pinned: true, sheetIndex: index, rot: part.rot }
        : { pinned: false, sheetIndex: index },
    } });
  }

  function drop(part: PlacedCut, pointer: Point, grab: Point) {
    const under = document.elementFromPoint(pointer.x, pointer.y)?.closest<SVGSVGElement>('svg.sheet-canvas');
    if (!under || !port.current?.contains(under)) return;
    const bounds = under.getBoundingClientRect();
    move(part, Number(under.dataset.sheet),
      (pointer.x - bounds.left - grab.x) / scale, (pointer.y - bounds.top - grab.y) / scale);
  }

  const selected = [...selectedKeys].filter(key => placed.has(key));
  const single = selected.length === 1 ? placed.get(selected[0])?.cut : undefined;
  const pinned = selected.filter(key => overrides[key]?.pinned).length;
  const active = menu && placed.get(menu.key);
  function change(mode: Parameters<typeof placementChanges>[0]) {
    setNotice('');
    dispatch(placementChanges(mode, selectedKeys, sheets, overrides));
  }

  return (
    <div className="layout-editor">
      <div className="layout-toolbar">
        <div className="layout-tools">
          <button disabled={!canUndo} title="Undo (Ctrl+Z)" onClick={() => dispatch({ type: 'UNDO' })}>Undo</button>
          <button disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" onClick={() => dispatch({ type: 'REDO' })}>Redo</button>
          <div className="layout-zoom">
            <button disabled={zoom <= 0.5} aria-label="Zoom out" onClick={() => setZoom(zoom - 0.25)}>−</button>
            <button title="Fit sheets" aria-label="Fit sheets" onClick={() => { setZoom(1); port.current?.scrollTo(0, 0); }}>
              {Math.round(zoom * 100)}%
            </button>
            <button disabled={zoom >= 4} aria-label="Zoom in" onClick={() => setZoom(zoom + 0.25)}>+</button>
          </div>
          <button aria-pressed={panMode} title="Drag to pan, or use the middle mouse button" onClick={() => setPanMode(!panMode)}>Pan</button>
        </div>
        <div className="layout-tools">
          <button title="Discard pins and recalculate all sheets" onClick={onReoptimizeAll}>Reset</button>
          <button className="layout-primary" title="Recalculate around pinned parts" onClick={onReoptimize}>Re-optimize</button>
        </div>
      </div>
      <div className="layout-selection">
        {!selected.length ? (
          <span className="layout-help">
            Select a part to inspect it. Drag a selected part to pin it. Shift-click to select more.
          </span>
        ) : (
          <>
            <div className="layout-details" role="status">
              {single ? (
                <>
                  <strong>{single.label}</strong>
                  <span>{size(single.pw, single.ph, units)}</span>
                  <span>X {dim(single.x, units)} · Y {dim(single.y, units)} {units}</span>
                  {single.rot && <span>90°</span>}
                </>
              ) : <strong>{selected.length} selected</strong>}
              {pinned > 0 && <span>{pinned} pinned</span>}
            </div>
            <div className="layout-tools">
              <button title="Rotate 90° (R)" onClick={() => change('rotate')}>Rotate</button>
              {pinned < selected.length && <button title="Pin position (P)" onClick={() => change('pin')}>Pin</button>}
              {pinned > 0 && <button title="Release position (Shift+P)" onClick={() => change('unpin')}>Unpin</button>}
              {selected.some(key => overrides[key]) && <button onClick={() => change('reset')}>Reset placement</button>}
              <button title="Remove from this layout only" onClick={() => onExcludeKeys(selected)}>Exclude</button>
              <button aria-label="Clear selection" title="Clear selection (Esc)" onClick={() => select([])}>×</button>
            </div>
          </>
        )}
      </div>
      {conflicts.size > 0 && (
        <div role="alert" className="layout-warning">
          <strong>{conflicts.size} {conflicts.size === 1 ? 'part needs' : 'parts need'} attention.</strong>
          <span>Check spacing, edges and stock.</span>
          <button onClick={() => select([...conflicts])}>Select conflicts</button>
        </div>
      )}
      {notice && <div className="layout-warning" role="status">{notice}<button onClick={() => setNotice('')}>Dismiss</button></div>}
      <div className="layout-port" ref={port} data-pan={panMode}
        onPointerDownCapture={e => {
          if (!e.isPrimary || (e.button !== 1 && (!panMode || e.button !== 0))) return;
          if ((e.target as Element).closest('button')) return;
          e.preventDefault();
          e.stopPropagation();
          const el = e.currentTarget;
          pan.current = { x: el.scrollLeft + e.clientX, y: el.scrollTop + e.clientY };
          el.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (pan.current) e.currentTarget.scrollTo(pan.current.x - e.clientX, pan.current.y - e.clientY);
        }}
        onLostPointerCapture={() => { pan.current = null; }}>
        {layouts.map(({ sheet, cuts, issues, used }, i) => (
          <div key={i} className="layout-sheet" style={{ width: Math.max(148, sheet.w * scale) }}>
            <div className="sheet-heading">
              <strong>Sheet {i + 1}</strong><span title={sheet.name}>{sheet.name}</span>
            </div>
            <SheetCanvas
              sheet={sheet} sheetIndex={i} mergedCuts={cuts} overrides={overrides} selectedKeys={selectedKeys}
              conflictKeys={issues} gridSize={gridSize} showLabels={showLabels} scale={scale}
              units={units} margin={margin} onDrop={drop} onSelect={select} onMenu={openMenu}
            />
            <div className="sheet-size">{size(sheet.w, sheet.l, units)}</div>
            <div className="sheet-footer">
              {issues.size > 0 ? (
                <button className="sheet-conflict" onClick={() => select([...issues])}>{issues.size} in conflict</button>
              ) : (
                <span>{used}% used</span>
              )}
              <button onClick={() => select(cuts.map(c => c.instanceKey))}>Select all</button>
            </div>
          </div>
        ))}
      </div>

      {unplaced.length > 0 && (
        <details className="layout-tray layout-unplaced" open>
          <summary>{unplaced.length} {unplaced.length === 1 ? 'part' : 'parts'} could not fit</summary>
          {unplaced.map((part, j) => {
            const key = (part as Partial<PlacedCut>).instanceKey;
            return (
              <div key={key ?? j}>
                <span>{part.label}</span><span>{size(part.w, part.l, units)}</span>
                {key && <button onClick={() => onExcludeKeys([key])}>Exclude</button>}
              </div>
            );
          })}
        </details>
      )}
      {excludedCuts.length > 0 && (
        <details className="layout-tray" open>
          <summary>{excludedCuts.length} excluded</summary>
          <button onClick={onRestoreAllExcluded}>Restore all</button>
          {excludedCuts.map(part => (
            <div key={part.instanceKey}>
              <span>{part.label}</span><span>{size(part.w, part.l, units)}</span>
              <button onClick={() => onRestoreExcludedKey(part.instanceKey)}>Restore</button>
            </div>
          ))}
        </details>
      )}
      {stock.size > 0 && (
        <div className="layout-tray">
          <strong>Materials needed</strong>
          {[...stock].map(([key, { sheet, count }]) => (
            <div key={key}>
              <span>{sheet.name}{sheet.mat && !sheet.name.includes(sheet.mat) && ` · ${sheet.mat}`}</span>
              <span>{size(sheet.w, sheet.l, units)}{sheet.t > 0 && ` · ${dim(sheet.t, units)} ${units} thick`}</span>
              <strong>× {count}</strong>
            </div>
          ))}
        </div>
      )}
      {menu && active && (
        <ContextMenu
          clientX={menu.x} clientY={menu.y} isPinned={!!overrides[menu.key]?.pinned}
          sheetCount={sheets.length} currentSheetIndex={active.index}
          onClose={() => setMenu(null)}
          onRotate={() => change('rotate')} onPin={() => change('pin')} onUnpin={() => change('unpin')}
          onMoveToSheet={i => move(active.cut, i, active.cut.x, active.cut.y)}
          onAssignToSheet={i => move(active.cut, i, active.cut.x, active.cut.y, false)}
          onRemoveFromSheet={() => change('reset')}
          onExcludeFromOptimization={() => onExcludeKeys([menu.key])}
        />
      )}
    </div>
  );
}
