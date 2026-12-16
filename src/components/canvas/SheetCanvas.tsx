'use client';

import { useId, useMemo, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ManualOverrides, PartInstanceKey, PlacedCut, Sheet, UnitSystem } from '@/types';
import { size } from './geometry';

type Point = { x: number; y: number };
type Gesture = {
  id: number;
  part?: PlacedCut;
  start: Point;
  grab: Point;
  drag: boolean;
  additive: boolean;
  pan?: { port: Element; x: number; y: number };
};

interface SheetCanvasProps {
  sheet: Sheet;
  sheetIndex: number;
  mergedCuts: PlacedCut[];
  overrides: ManualOverrides;
  selectedKeys: Set<PartInstanceKey>;
  conflictKeys: Set<PartInstanceKey>;
  units: UnitSystem;
  margin: number;
  gridSize: number;
  showLabels: boolean;
  scale: number;
  onDrop: (part: PlacedCut, pointer: Point, grab: Point) => void;
  onSelect: (keys: PartInstanceKey[], additive: boolean) => void;
  onMenu: (key: PartInstanceKey, x: number, y: number) => void;
}

const colors = ['#cde2f1', '#cde6de', '#e5def3', '#eee3c9', '#d8e1ef'];
const point = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY });

export default function SheetCanvas({
  sheet, sheetIndex, mergedCuts, overrides, selectedKeys, conflictKeys, units,
  margin, gridSize, showLabels, scale, onDrop, onSelect, onMenu,
}: SheetCanvasProps) {
  const patternId = useId();
  const width = sheet.w * scale;
  const height = sheet.l * scale;
  const edge = margin * scale;
  // Show major grid lines when individual snap increments are sub-pixel.
  const step = gridSize * scale;
  const grid = step > 0 ? Math.ceil(14 / step) * step : 0;
  const gesture = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<{ start: Point; end: Point; part?: PlacedCut } | null>(null);

  function start(e: PointerEvent<SVGSVGElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    const target = (e.target as Element).closest('[data-key]');
    const part = target ? mergedCuts.find(c => c.instanceKey === target.getAttribute('data-key')) : undefined;
    const r = e.currentTarget.getBoundingClientRect();
    const pos = point(e);
    // Touch can scroll over an unselected part. Tap to select, then drag.
    const drag = e.pointerType !== 'touch' || (!!part && selectedKeys.has(part.instanceKey));
    // Browsers apply touch-action to the SVG viewport as a whole. Keep
    // blank-space swipes working when that viewport has a selection.
    const port = !drag && selectedKeys.size ? e.currentTarget.closest('.layout-port') : null;
    gesture.current = {
      id: e.pointerId, part, start: pos, drag,
      pan: port ? { port, x: port.scrollLeft, y: port.scrollTop } : undefined,
      grab: { x: pos.x - r.left - (part?.x ?? 0) * scale, y: pos.y - r.top - (part?.y ?? 0) * scale },
      additive: e.shiftKey || e.ctrlKey || e.metaKey,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function move(e: PointerEvent<SVGSVGElement>) {
    const active = gesture.current;
    if (!active || active.id !== e.pointerId) return;
    const end = point(e);
    const dx = end.x - active.start.x;
    const dy = end.y - active.start.y;
    if (Math.hypot(dx, dy) < 4) return;
    const { part, grab, pan } = active;
    if (!active.drag) {
      if (pan) pan.port.scrollTo(pan.x - dx, pan.y - dy);
      return;
    }
    if (part) {
      setPreview({ start: { x: end.x - grab.x, y: end.y - grab.y }, end, part });
    } else {
      setPreview({ start: grab, end: { x: grab.x + dx, y: grab.y + dy } });
    }
  }

  function finish(e: PointerEvent<SVGSVGElement>) {
    const active = gesture.current;
    if (!active || active.id !== e.pointerId) return;
    cancel();
    const { part, start, grab, additive } = active;
    const end = point(e);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (Math.hypot(dx, dy) < 4) {
      onSelect(part ? [part.instanceKey] : [], additive);
    } else if (active.drag && part) {
      onDrop(part, end, grab);
    } else if (active.drag) {
      const left = (grab.x + Math.min(dx, 0)) / scale;
      const top = (grab.y + Math.min(dy, 0)) / scale;
      const right = left + Math.abs(dx) / scale;
      const bottom = top + Math.abs(dy) / scale;
      const inside = mergedCuts.filter(c => c.x < right && c.x + c.pw > left && c.y < bottom && c.y + c.ph > top);
      onSelect(inside.map(c => c.instanceKey), additive);
    }
  }

  function cancel() {
    gesture.current = null;
    setPreview(null);
  }

  // Pointer moves only repaint the drag outline, not thousands of labels.
  const parts = useMemo(() => mergedCuts.map(cut => {
    const key = cut.instanceKey;
    const selected = selectedKeys.has(key);
    const conflict = conflictKeys.has(key);
    const pinned = overrides[key]?.pinned;
    const w = cut.pw * scale;
    const h = cut.ph * scale;
    const vertical = w < 125 && h > w * 1.65;
    const line = (vertical ? h : w) - 10;
    const depth = vertical ? w : h;
    const dimensions = size(cut.pw, cut.ph, units);
    const text = selected ? '#fff' : conflict ? '#851d18' : '#152c3b';
    const font = Math.max(10, Math.min(14, depth * 0.32));
    const capacity = Math.floor(line / (font * 0.62));
    const label = cut.label.length > capacity ? cut.label.slice(0, capacity - 1) + '…' : cut.label;
    const showSize = depth >= 40 && line >= dimensions.length * 6.7;
    const description = [cut.label, dimensions, pinned && 'Pinned', conflict && 'Conflict'].filter(Boolean).join(', ');
    return (
      <g key={key} data-key={key} role="button" aria-label={description} aria-pressed={selected}
        tabIndex={0} transform={`translate(${cut.x * scale} ${cut.y * scale})`}
        onContextMenu={e => { e.preventDefault(); onMenu(key, e.clientX, e.clientY); }}
        onKeyDown={e => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            onSelect([key], e.shiftKey || e.ctrlKey || e.metaKey);
          } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
            e.preventDefault();
            const r = e.currentTarget.getBoundingClientRect();
            onMenu(key, r.left, r.top);
          }
        }}>
        <title>{description}</title>
        <rect width={w} height={h}
          fill={selected ? (conflict ? '#94291e' : '#174b72') : conflict ? '#ffddd5' : colors[Math.abs(cut.id) % colors.length]}
          stroke={conflict ? '#c1291e' : selected ? '#082d4a' : '#526d7e'}
          strokeWidth={conflict || selected ? 2.25 : 1} strokeDasharray={conflict ? '5 2' : undefined} />
        {showLabels && depth >= 15 && capacity >= 3 && (
          <g transform={`translate(${w / 2} ${h / 2}) rotate(${vertical ? -90 : 0})`}
            pointerEvents="none" fill={text} textAnchor="middle" dominantBaseline="central">
            <text y={showSize ? -8 : 0} fontWeight="600" fontSize={font}>
              {label}
            </text>
            {showSize && <text y={9} fontSize={11}>{dimensions}</text>}
          </g>
        )}
        {pinned && Math.min(w, h) > 12 && (
          <circle cx={w - 6} cy={6} r={3.5} fill={text} pointerEvents="none" />
        )}
      </g>
    );
  }), [mergedCuts, selectedKeys, conflictKeys, overrides, scale, showLabels, units, onMenu, onSelect]);

  return (
    <svg xmlns="http://www.w3.org/2000/svg" className="sheet-canvas" data-sheet={sheetIndex} width={width} height={height}
      role="group" aria-label={`Sheet ${sheetIndex + 1}, ${size(sheet.w, sheet.l, units)}`}
      onPointerDown={start} onPointerMove={move} onPointerUp={finish} onLostPointerCapture={cancel} onPointerCancel={cancel}>
      {grid > 0 && (
        <defs>
          <pattern id={patternId} width={grid} height={grid} x={edge} y={edge} patternUnits="userSpaceOnUse">
            <path d={`M${grid} 0H0V${grid}`} fill="none" stroke="#d8dcdd" />
          </pattern>
        </defs>
      )}
      <rect x={edge} y={edge} width={Math.max(0, width - edge * 2)} height={Math.max(0, height - edge * 2)}
        fill={grid > 0 ? `url(#${patternId})` : 'none'} stroke="#999" strokeDasharray="3 3" pointerEvents="none" />
      {parts}
      {preview && !preview.part && (
        <rect x={Math.min(preview.start.x, preview.end.x)} y={Math.min(preview.start.y, preview.end.y)}
          width={Math.abs(preview.end.x - preview.start.x)} height={Math.abs(preview.end.y - preview.start.y)}
          fill="#084d7522" stroke="#084d75" strokeDasharray="4 3" pointerEvents="none" />
      )}
      {preview?.part && createPortal(
        <div className="sheet-ghost" style={{ left: preview.start.x, top: preview.start.y,
          width: preview.part.pw * scale, height: preview.part.ph * scale }}>
          {preview.part.label}
        </div>, document.body,
      )}
    </svg>
  );
}
