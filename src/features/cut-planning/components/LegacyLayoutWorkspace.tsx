'use client';

import { createId } from '@/lib/id';

import { useState, useEffect, useMemo, use, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useLayoutSave } from '../domain/useLayoutSave';
import { useOptimizer } from '../domain/useOptimizer';
import { countParts, checkInputs, restorePlan, savePlan, type SavedPlan } from '../domain/plan';
import { format, layoutSvg } from '../domain/layout-svg';
import { csvCell } from '@/lib/export-text';
import { calculateStats } from '@/lib/cut-optimizer';
import { toFraction } from '@/lib/fraction-utils';
import { stockMaterial, STOCK_PRESETS, MATERIALS, KERF_PRESETS } from '@/lib/constants';
import { UnitToggle } from '@/components/ui/UnitToggle';
import { inToMM, mmToIn } from '@/lib/unit-utils';
import { dimensionsToLayout, dimensionsFromLayout, layoutDimension, layoutOverridesInUnits } from '../domain/units';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { LayoutDimensionInput } from './LayoutDimensionInput';

import type {
  Stock as StockType,
  Cut as CutType,
  OptimizationResult,
  UnitSystem,
  PartInstanceKey,
  PlacedCut,
  ManualOverrides,
} from '@/types';
import { useLayoutEditor } from '@/hooks/useLayoutEditor';
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts';
import { buildPinnedPlacements, buildSheetAssignments, buildMergedSheet, findConflicts, remapConstraints } from '@/lib/layout-utils';
import { expandCutsWithKeys } from '@/lib/instance-key';
import LayoutEditor from '@/components/canvas/LayoutEditor';
import { SheetDxfPreview, type SheetPreviewData } from '@/components/step/SheetDxfPreview';

interface DBStock {
  id: string;
  name: string;
  length: number;
  width: number;
  thickness: number | null;
  quantity: number;
  material: string;
}

interface DBCut {
  id: string;
  label: string;
  length: number;
  width: number;
  thickness: number | null;
  quantity: number;
  material: string;
  groupName?: string | null;
  stepFileId?: string | null;
  stepSessionId?: string | null;
  stepBodyIndex?: number | null;
  stepFaceIndex?: number | null;
}

interface DBStepBodyState {
  bodyIndex: number;
  name: string;
  included: boolean;
  confirmed: boolean;
  selectedFaceIndex?: number;
}

interface DBStepFile {
  id: string;
  filename: string;
  fileSize: number;
  selectedBodyIndex: number;
  sortOrder: number;
  bodyState: DBStepBodyState[];
  sessionId: string | null;
}

interface Project {
  updatedAt: string;
  planInches?: SavedPlan;
  id: string;
  name: string;
  description: string | null;
  kerf: number;
  units: string | null;
  groupMultipliers: string | null;
  layoutOverrides: Record<string, unknown>;
  layoutExcludedKeys: string[];
  layoutPadding: number;
  layoutHasActive: boolean;
  stepActiveFileId?: string | null;
  stocks: DBStock[];
  cuts: DBCut[];
  stepFiles: DBStepFile[];
}

interface NumberedPlacedCut extends PlacedCut {
  partNumber: number;
}

interface SheetExportPayload {
  session_id: string;
  sheet_width_mm: number;
  sheet_length_mm: number;
  sheet_name: string;
  placements: Array<{
    body_index: number;
    face_index: number;
    body_name: string;
    x_mm: number;
    y_mm: number;
    rot: boolean;
    w_mm: number;
    h_mm: number;
    session_id: string;
  }>;
  rect_placements: Array<{
    body_name: string;
    x_mm: number;
    y_mm: number;
    w_mm: number;
    h_mm: number;
  }>;
}

type SheetLayerStyle = 'default' | 'vcarve';

interface PartLabelSource {
  label: string;
  group?: string;
  stepFileId?: string | null;
  stepSessionId?: string | null;
}

interface PartPreviewData {
  edges: SheetPreviewData['edges'];
  face_dims_mm?: [number, number, number] | null;
}

interface PartOperationSummary {
  hasHoles: boolean;
  depthsMm: number[];
  thicknessMm: number | null;
}

function sanitizeFilenameSegment(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function stripStepFilenameSuffix(value: string): string {
  return value.replace(/\.(step|stp)$/i, '').trim();
}

function buildStepFilenameMap(stepFiles: DBStepFile[]): Map<string, string> {
  return new Map(stepFiles.map((stepFile) => [stepFile.id, stepFile.filename]));
}

function buildStepSessionMap(stepFiles: DBStepFile[]): Map<string, string> {
  return new Map(
    stepFiles
      .filter((stepFile): stepFile is DBStepFile & { sessionId: string } => Boolean(stepFile.sessionId))
      .map((stepFile) => [stepFile.id, stepFile.sessionId])
  );
}

function buildSheetDxfFilename(
  sheetIdx: number,
  sheetName: string,
  layerStyle: SheetLayerStyle = 'default'
): string {
  const stem = `Sheet_${sheetIdx + 1}_${sanitizeFilenameSegment(sheetName, 'sheet')}`;
  return layerStyle === 'vcarve' ? `${stem}_vcarve.dxf` : `${stem}.dxf`;
}

function buildVcarveReadme(projectName: string): string {
  return [
    `${projectName} - VCarve DXF Export`,
    '',
    'These DXFs represent the current optimized sheet layout from Kerf Your Enthusiasm.',
    'The files use VCarve-oriented layer names so you can map template toolpaths by layer.',
    '',
    'Current layer mapping:',
    '- OUTSIDE_PROFILE: outside/profile cuts',
    '- INTERIOR_OPENINGS: interior cut-through openings',
    '- POCKET_*MM: pocket geometry by depth in millimeters',
    '- SHEET_BOUNDARY: stock outline',
    '- LABELS: part labels',
    '',
    'Suggested VCarve template setup:',
    '- Profile toolpath selecting OUTSIDE_PROFILE',
    '- Profile or drill toolpath selecting INTERIOR_OPENINGS as needed',
    '- Pocket toolpaths selecting each POCKET_*MM layer',
  ].join('\n');
}

function buildExportPartLabel(cut: PartLabelSource, stepFilenameMap: Map<string, string>): string {
  const partName = cut.label.trim();
  const sourceName = stripStepFilenameSuffix(
    cut.stepFileId
      ? stepFilenameMap.get(cut.stepFileId) ?? ''
      : cut.group ?? ''
  );

  if (!sourceName) return partName || 'Part';
  if (!partName) return sourceName;

  const normalizedSource = sourceName.toLowerCase();
  const normalizedPart = partName.toLowerCase();
  if (normalizedPart === normalizedSource || normalizedPart.startsWith(`${normalizedSource} - `)) {
    return partName;
  }

  return `${sourceName} - ${partName}`;
}

function parseDepthLayerMm(layer?: string): number | null {
  const match = layer?.match(/^DEPTH_([0-9]+(?:\.[0-9]+)?)mm$/);
  if (!match) return null;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeThicknessMm(thicknessMm?: number | null): number | null {
  return thicknessMm && Number.isFinite(thicknessMm) && thicknessMm > 0 ? thicknessMm : null;
}

function depthMatchesThickness(depthMm: number, thicknessMm?: number | null): boolean {
  const normalizedThickness = normalizeThicknessMm(thicknessMm);
  if (normalizedThickness === null) return false;
  return Math.abs(depthMm - normalizedThickness) <= 0.1;
}

function summarizeOperationLayers(
  edges: Array<{ layer?: string }>,
  thicknessMm?: number | null
): PartOperationSummary {
  const depthSet = new Set<number>();
  let hasHoles = false;

  for (const edge of edges) {
    if (edge.layer === 'HOLES') {
      hasHoles = true;
    }
    const depthMm = parseDepthLayerMm(edge.layer);
    if (depthMm !== null) {
      depthSet.add(depthMm);
    }
  }

  const sortedDepths = [...depthSet].sort((a, b) => a - b);
  const normalizedThickness = normalizeThicknessMm(thicknessMm);

  return {
    hasHoles,
    depthsMm: sortedDepths.filter((depthMm) => !depthMatchesThickness(depthMm, normalizedThickness)),
    thicknessMm: normalizedThickness,
  };
}

function mergeOperationSummaries(summaries: Array<PartOperationSummary | null>): PartOperationSummary {
  const depthSet = new Set<number>();
  let hasHoles = false;

  for (const summary of summaries) {
    if (!summary) continue;
    if (summary.hasHoles) hasHoles = true;
    summary.depthsMm.forEach((depth) => depthSet.add(depth));
  }

  return {
    hasHoles,
    depthsMm: [...depthSet].sort((a, b) => a - b),
    thicknessMm: null,
  };
}

function formatOperationDepth(depthMm: number, units: UnitSystem): string {
  return units === 'mm'
    ? `${depthMm.toFixed(1)} mm`
    : `${mmToIn(depthMm).toFixed(3)} in (${depthMm.toFixed(1)} mm)`;
}

function formatPartThickness(thicknessMm: number, units: UnitSystem): string {
  return units === 'mm'
    ? thicknessMm.toFixed(1)
    : toFraction(mmToIn(thicknessMm));
}

function buildOperationLines(
  cut: PartLabelSource,
  summary: PartOperationSummary | null,
  units: UnitSystem
): string[] {
  if (!cut.stepFileId && !cut.stepSessionId) return [];
  if (!summary) return ['Ops unavailable'];
  if (!summary.hasHoles && summary.depthsMm.length === 0) return ['Profile only'];

  const lines: string[] = [];
  if (summary.hasHoles) {
    lines.push('Holes');
  }
  if (summary.depthsMm.length === 1) {
    lines.push(`Pocket depth: ${formatOperationDepth(summary.depthsMm[0], units)}`);
  } else if (summary.depthsMm.length > 1) {
    lines.push(`Pocket depths: ${summary.depthsMm.map((depth) => formatOperationDepth(depth, units)).join(', ')}`);
  }
  return lines;
}

function buildSheetOperationText(summary: PartOperationSummary, units: UnitSystem): string {
  const parts = ['Profiles'];
  if (summary.hasHoles) {
    parts.push('holes');
  }
  if (summary.depthsMm.length === 1) {
    parts.push(`pocket ${formatOperationDepth(summary.depthsMm[0], units)}`);
  } else if (summary.depthsMm.length > 1) {
    parts.push(`pockets ${summary.depthsMm.map((depth) => formatOperationDepth(depth, units)).join(', ')}`);
  }
  return parts.join(' · ');
}

function getPartThicknessDisplay(
  cut: Pick<PlacedCut, 't'>,
  summary: PartOperationSummary | null,
  units: UnitSystem,
  sheetThickness: number
): string {
  if (summary?.thicknessMm) {
    return formatPartThickness(summary.thicknessMm, units);
  }
  if (cut.t > 0) {
    return units === 'mm' ? inToMM(cut.t).toFixed(1) : toFraction(cut.t);
  }
  if (sheetThickness > 0) {
    return units === 'mm' ? inToMM(sheetThickness).toFixed(1) : toFraction(sheetThickness);
  }
  return '';
}

function getPdfLayerColor(layer?: string): [number, number, number] {
  if (layer === 'SHEET_BOUNDARY') return [148, 163, 184];
  if (layer === 'HOLES') return [220, 38, 38];
  if (layer?.startsWith('DEPTH_')) return [37, 99, 235];
  return [15, 23, 42];
}

function getPdfLayerLineWidth(layer?: string): number {
  if (layer === 'SHEET_BOUNDARY') return 1.1;
  if (layer?.startsWith('DEPTH_')) return 0.55;
  return 0.72;
}

function getPdfLayerDrawPriority(layer?: string): number {
  if (layer === 'SHEET_BOUNDARY') return 0;
  if (layer?.startsWith('DEPTH_')) return 1;
  if (!layer || layer === 'PROFILE') return 2;
  if (layer === 'HOLES') return 3;
  return 1;
}

function toAppStock(s: DBStock, index: number): StockType {
  return {
    id: index + 1,
    dbId: s.id,
    name: s.name,
    l: s.length,
    w: s.width,
    t: s.thickness ?? 0,
    qty: s.quantity,
    mat: s.material,
  };
}

function toAppCut(c: DBCut, index: number): CutType {
  return {
    id: index + 1,
    dbId: c.id,
    label: c.label,
    l: c.length,
    w: c.width,
    t: c.thickness ?? 0,
    qty: c.quantity,
    mat: c.material,
    group: c.groupName ?? undefined,
    stepFileId: c.stepFileId ?? undefined,
    stepSessionId: c.stepSessionId ?? undefined,
    stepBodyIndex: c.stepBodyIndex ?? undefined,
    stepFaceIndex: c.stepFaceIndex ?? undefined,
  };
}

// ── Reusable stepper input ────────────────────────────────────────────────────

// ── Inline-editable cut row ───────────────────────────────────────────────────

function CutRow({
  cut,
  dim,
  units,
  onChange,
  onRemove,
  onDownloadDxf,
  onDragStart,
  onDragEnd,
  isDropTarget,
  onDragOver,
  onDragLeave,
  onDrop,
  inGroup,
  selected,
  onToggleSelect,
}: {
  cut: CutType;
  dim: (v: number) => string;
  units: UnitSystem;
  onChange: (updated: CutType) => void;
  onRemove: () => void;
  onDownloadDxf: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  isDropTarget: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: () => void;
  inGroup?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
}) {
  const [editingLabel, setEditingLabel] = useState(false);
  const [labelDraft, setLabelDraft] = useState(cut.label);
  const [editingQty, setEditingQty] = useState(false);
  const [qtyDraft, setQtyDraft] = useState(String(cut.qty));
  const [editingT, setEditingT] = useState(false);
  const [tDraft, setTDraft] = useState(String(cut.t));
  const [editingMat, setEditingMat] = useState(false);
  const labelRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);
  const tRef = useRef<HTMLInputElement>(null);
  const matRef = useRef<HTMLSelectElement>(null);

  useEffect(() => { if (editingLabel) labelRef.current?.select(); }, [editingLabel]);
  useEffect(() => { if (editingQty) qtyRef.current?.select(); }, [editingQty]);
  useEffect(() => { if (editingT) tRef.current?.select(); }, [editingT]);
  useEffect(() => { if (editingMat) matRef.current?.focus(); }, [editingMat]);

  const commitLabel = () => {
    setEditingLabel(false);
    const v = labelDraft.trim();
    if (v && v !== cut.label) onChange({ ...cut, label: v });
    else setLabelDraft(cut.label);
  };
  const commitQty = () => {
    setEditingQty(false);
    const v = Number(qtyDraft);
    if (Number.isInteger(v) && v > 0 && v <= 2147483647 && v !== cut.qty) onChange({ ...cut, qty: v });
    else setQtyDraft(String(cut.qty));
  };
  const commitT = () => {
    setEditingT(false);
    const entered = parseFloat(tDraft);
    const v = layoutDimension(entered, units, 'in');
    if (!isNaN(v) && v >= 0 && v !== cut.t) onChange({ ...cut, t: v });
    else setTDraft(String(layoutDimension(cut.t, 'in', units)));
  };

  return (
    <div
      className={`group/row border-b border-slate-100 transition-colors ${
        isDropTarget
          ? 'bg-indigo-50'
          : selected
          ? 'bg-indigo-50'
          : inGroup ? 'bg-white hover:bg-slate-50' : 'bg-transparent hover:bg-slate-50'
      }`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Row 1: drag handle + checkbox + label + delete */}
      <div className="flex items-center gap-2 px-1 py-1.5 pb-0.5">
        <div
          draggable
          onDragStart={(e) => { e.stopPropagation(); onDragStart(); }}
          onDragEnd={onDragEnd}
          className="shrink-0 cursor-grab active:cursor-grabbing text-slate-300 hover:text-slate-500 touch-none"
          title="Drag to group with another part"
        >
          <svg className="w-3 h-4" viewBox="0 0 8 16" fill="currentColor">
            <circle cx="2" cy="3" r="1.2"/><circle cx="6" cy="3" r="1.2"/>
            <circle cx="2" cy="8" r="1.2"/><circle cx="6" cy="8" r="1.2"/>
            <circle cx="2" cy="13" r="1.2"/><circle cx="6" cy="13" r="1.2"/>
          </svg>
        </div>

        {onToggleSelect && (
          <input
            type="checkbox"
            checked={selected ?? false}
            onChange={onToggleSelect}
            onClick={(e) => e.stopPropagation()}
            className={`shrink-0 w-3.5 h-3.5 accent-indigo-600 cursor-pointer transition-opacity rounded ${
              selected ? 'opacity-100' : 'opacity-0 group-hover/row:opacity-100'
            }`}
          />
        )}

        <div className="flex-1 min-w-0">
          {editingLabel ? (
            <input
              ref={labelRef}
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onBlur={commitLabel}
              onKeyDown={(e) => { if (e.key === 'Enter') commitLabel(); if (e.key === 'Escape') { setEditingLabel(false); setLabelDraft(cut.label); } }}
              className="w-full border-b border-slate-300 bg-transparent px-0.5 text-xs font-medium focus:border-slate-500 focus:outline-none"
            />
          ) : (
            <button
              className="group/lbl flex w-full items-center gap-1 text-left text-xs font-medium text-slate-700 hover:text-slate-900"
              onClick={() => { setEditingLabel(true); setLabelDraft(cut.label); }}
              title="Click to rename"
            >
              <span className="truncate">{cut.label}</span>
              <svg className="w-3 h-3 text-slate-300 opacity-0 group-hover/lbl:opacity-100 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536M9 13l6.586-6.586a2 2 0 012.828 0l.172.172a2 2 0 010 2.828L12 16H9v-3z" />
              </svg>
            </button>
          )}
        </div>

        <button
          onClick={onRemove}
          title="Delete part"
          className="inline-flex shrink-0 items-center p-1 text-slate-300 transition-colors hover:text-red-500"
        >
          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3M4 7h16" />
          </svg>
        </button>
      </div>

      {/* Row 2: dims · T · mat · qty + DXF + STEP badge */}
      <div className="flex flex-wrap items-center gap-1.5 px-1 pb-1.5 pl-6">
        <span className="shrink-0 text-[11px] text-slate-400">{dim(cut.l)} × {dim(cut.w)}</span>

        <span className="text-slate-200 text-xs shrink-0">·</span>

        {/* Thickness */}
        {editingT ? (
          <input
            ref={tRef}
            type="number" min={0} step="any"
            value={tDraft}
            onChange={(e) => setTDraft(e.target.value)}
            onBlur={commitT}
            onKeyDown={(e) => { if (e.key === 'Enter') commitT(); if (e.key === 'Escape') { setEditingT(false); setTDraft(String(layoutDimension(cut.t, 'in', units))); } }}
            className="w-14 shrink-0 border-b border-slate-300 bg-transparent px-1 text-center text-[11px] focus:border-slate-500 focus:outline-none"
          />
        ) : (
          <button
            disabled={!!(cut.stepFileId || cut.stepSessionId)}
            onClick={() => { setEditingT(true); setTDraft(String(layoutDimension(cut.t, 'in', units))); }}
            title="Click to set thickness (0 = any)"
            className={`shrink-0 px-1 text-[11px] transition-colors ${
              cut.t > 0
                ? 'font-medium text-slate-600 hover:text-slate-900'
                : 'text-slate-300 hover:text-slate-500'
            }`}
          >
            T: {cut.t > 0 ? dim(cut.t) : '–'}
          </button>
        )}

        {/* Material */}
        {editingMat ? (
          <select
            ref={matRef}
            value={cut.mat || ''}
            onChange={(e) => { onChange({ ...cut, mat: e.target.value }); setEditingMat(false); }}
            onBlur={() => setEditingMat(false)}
            className="shrink-0 border-b border-slate-300 bg-white px-1 text-[11px] focus:border-slate-500 focus:outline-none"
          >
            <option value="">Any material</option>
            {MATERIALS.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        ) : (
          <button
            onClick={() => setEditingMat(true)}
            title="Click to set material"
            className={`shrink-0 px-1 text-[11px] transition-colors ${
              cut.mat
                ? 'font-medium text-slate-600 hover:text-slate-900'
                : 'text-slate-300 hover:text-slate-500'
            }`}
          >
            {cut.mat || 'Any mat'}
          </button>
        )}

        {/* Qty */}
        {editingQty ? (
          <input
            ref={qtyRef}
            type="number" min={1}
            value={qtyDraft}
            onChange={(e) => setQtyDraft(e.target.value)}
            onBlur={commitQty}
            onKeyDown={(e) => { if (e.key === 'Enter') commitQty(); if (e.key === 'Escape') { setEditingQty(false); setQtyDraft(String(cut.qty)); } }}
            className="w-12 shrink-0 border-b border-slate-300 bg-transparent px-1 text-center text-[11px] focus:border-slate-500 focus:outline-none"
          />
        ) : (
          <button
            onClick={() => { setEditingQty(true); setQtyDraft(String(cut.qty)); }}
            title="Click to change quantity"
            className="shrink-0 px-1 text-[11px] font-medium text-slate-600 transition-colors hover:text-slate-900"
          >
            ×{cut.qty}
          </button>
        )}

        {/* DXF download */}
        {(cut.stepFileId || cut.stepSessionId) && (
          <button
            onClick={onDownloadDxf}
            className="shrink-0 px-1 text-[11px] text-slate-400 opacity-0 transition-opacity hover:text-slate-700 group-hover/row:opacity-100"
            title="Download DXF"
          >
            ↓ DXF
          </button>
        )}

        {/* STEP badge */}
        {(cut.stepFileId || cut.stepSessionId) && (
          <span title="From STEP import" className="shrink-0 text-xs text-slate-300 font-medium">3D</span>
        )}

        {/* Drop-to-group hint */}
        {isDropTarget && (
          <span className="shrink-0 text-xs text-indigo-500 font-medium animate-pulse">Group together?</span>
        )}
      </div>
    </div>
  );
}

// ── Grouped cut list ──────────────────────────────────────────────────────────

function CutList({
  cuts,
  dim,
  units,
  onChange,
  onRemove,
  onDownloadDxf,
  groupMultipliers,
  onMultiplierChange,
}: {
  cuts: CutType[];
  dim: (v: number) => string;
  units: UnitSystem;
  onChange: (updated: CutType[]) => void;
  onRemove: (id: number) => void;
  onDownloadDxf: (cut: CutType) => void;
  groupMultipliers: Record<string, number>;
  onMultiplierChange: (group: string, mult: number) => void;
}) {
  const [draggingCutId, setDraggingCutId] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<
    { kind: 'cut'; id: number } | { kind: 'group'; name: string } | null
  >(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const toggleSelect = useCallback((id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const groupSelected = useCallback(() => {
    if (selected.size < 2) return;
    const used = new Set(cuts.map((c) => c.group).filter(Boolean));
    let n = 1;
    while (used.has(`Group ${n}`)) n++;
    const groupName = `Group ${n}`;
    onChange(cuts.map((c) => selected.has(c.id) ? { ...c, group: groupName } : c));
    setSelected(new Set());
  }, [cuts, onChange, selected]);

  const groups = useMemo(() => {
    const map = new Map<string, CutType[]>();
    const order: string[] = [];
    for (const cut of cuts) {
      const key = cut.group ?? '';
      if (!map.has(key)) { map.set(key, []); order.push(key); }
      map.get(key)!.push(cut);
    }
    return order
      .map((name) => ({ name, items: map.get(name)! }))
      .sort((a, b) => !a.name && b.name ? 1 : a.name && !b.name ? -1 : a.name.localeCompare(b.name));
  }, [cuts]);

  const updateCut = useCallback((updated: CutType) => {
    onChange(cuts.map((c) => (c.id === updated.id ? updated : c)));
  }, [cuts, onChange]);

  const handleDrop = useCallback((target: typeof dropTarget) => {
    const srcId = draggingCutId;
    if (srcId === null || target === null) { setDropTarget(null); return; }

    const next = cuts.map((c) => ({ ...c }));
    const srcIdx = next.findIndex((c) => c.id === srcId);
    if (srcIdx === -1) { setDropTarget(null); return; }

    if (target.kind === 'group') {
      if (next[srcIdx].group !== target.name) {
        next[srcIdx].group = target.name;
        onChange(next);
      }
    } else {
      if (target.id === srcId) { setDropTarget(null); return; }
      const tgtIdx = next.findIndex((c) => c.id === target.id);
      const tgtGroup = next[tgtIdx]?.group;
      if (tgtGroup) {
        next[srcIdx].group = tgtGroup;
      } else {
        const used = new Set(cuts.map((c) => c.group).filter(Boolean));
        let n = 1;
        while (used.has(`Group ${n}`)) n++;
        next[srcIdx].group = `Group ${n}`;
        next[tgtIdx].group = `Group ${n}`;
      }
      onChange(next);
    }
    setDraggingCutId(null);
    setDropTarget(null);
  }, [cuts, draggingCutId, onChange]);

  const renameGroup = useCallback((oldName: string, newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === oldName) return;
    onChange(cuts.map((c) => (c.group === oldName ? { ...c, group: trimmed } : c)));
  }, [cuts, onChange]);

  const ungroupAll = useCallback((groupName: string) => {
    onChange(cuts.map((c) => (c.group === groupName ? { ...c, group: undefined } : c)));
  }, [cuts, onChange]);

  const removeFromGroup = useCallback((cutId: number) => {
    onChange(cuts.map((c) => (c.id === cutId ? { ...c, group: undefined } : c)));
  }, [cuts, onChange]);

  if (cuts.length === 0) {
    return <p className="text-slate-500 text-xs text-center py-4">No parts added yet</p>;
  }

  const isDragging = draggingCutId !== null;

  return (
    <div className="space-y-2">
      {groups.map(({ name, items }) => {
        if (!name) {
          const allSelected = items.length > 0 && items.every((c) => selected.has(c.id));
          const someSelected = items.some((c) => selected.has(c.id));
          const selectedCount = items.filter((c) => selected.has(c.id)).length;

          return (
            <div key="__ungrouped__" className="space-y-1">
              {/* Select-all toolbar */}
              {items.length > 1 && (
                <div className="flex items-center gap-2 px-2 py-1">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected; }}
                    onChange={() => {
                      if (allSelected) setSelected(new Set());
                      else setSelected(new Set(items.map((c) => c.id)));
                    }}
                    className="w-3.5 h-3.5 accent-indigo-600 cursor-pointer"
                  />
                  {someSelected ? (
                    <>
                      <span className="text-xs text-slate-500">{selectedCount} selected</span>
                      {selectedCount >= 2 && (
                        <button
                          onClick={groupSelected}
                          className="text-xs font-medium text-white bg-indigo-500 hover:bg-indigo-600 rounded px-2 py-0.5 transition-colors"
                        >
                          Group {selectedCount}
                        </button>
                      )}
                      <button
                        onClick={() => setSelected(new Set())}
                        className="text-xs text-slate-400 hover:text-slate-600"
                      >
                        Clear
                      </button>
                    </>
                  ) : (
                    <span className="text-xs text-slate-300">Select all</span>
                  )}
                </div>
              )}
              {isDragging && groups.some((g) => g.name) && (
                <p className="text-xs text-slate-400 text-center py-1">Drag onto another part to group, or onto a group card</p>
              )}
              {items.map((cut) => (
                <CutRow
                  key={cut.id}
                  cut={cut}
                  dim={dim} units={units}
                  onChange={updateCut}
                  onRemove={() => onRemove(cut.id)}
                  onDownloadDxf={() => onDownloadDxf(cut)}
                  onDragStart={() => { setDraggingCutId(cut.id); setDropTarget(null); }}
                  onDragEnd={() => { setDraggingCutId(null); setDropTarget(null); }}
                  isDropTarget={dropTarget?.kind === 'cut' && dropTarget.id === cut.id}
                  onDragOver={(e) => { e.preventDefault(); if (draggingCutId !== cut.id) setDropTarget({ kind: 'cut', id: cut.id }); }}
                  onDragLeave={() => setDropTarget((prev) => prev?.kind === 'cut' && prev.id === cut.id ? null : prev)}
                  onDrop={() => handleDrop({ kind: 'cut', id: cut.id })}
                  selected={selected.has(cut.id)}
                  onToggleSelect={() => toggleSelect(cut.id)}
                />
              ))}
            </div>
          );
        }

        const isGroupDropTarget = dropTarget?.kind === 'group' && dropTarget.name === name;
        return (
          <GroupCard
            key={name}
            name={name}
            items={items}
            dim={dim} units={units}
            isDropTarget={isGroupDropTarget}
            onDragOver={(e) => { e.preventDefault(); setDropTarget({ kind: 'group', name }); }}
            onDragLeave={() => setDropTarget((prev) => prev?.kind === 'group' && prev.name === name ? null : prev)}
            onDrop={() => handleDrop({ kind: 'group', name })}
            onRename={(newName) => renameGroup(name, newName)}
            onUngroupAll={() => ungroupAll(name)}
            onUpdateCut={updateCut}
            onRemoveCut={(id) => onRemove(id)}
            onRemoveFromGroup={removeFromGroup}
            onDownloadDxf={onDownloadDxf}
            onItemDragStart={(id) => { setDraggingCutId(id); setDropTarget(null); }}
            onItemDragEnd={() => { setDraggingCutId(null); setDropTarget(null); }}
            multiplier={groupMultipliers[name] ?? 1}
            onMultiplierChange={(m) => onMultiplierChange(name, m)}
          />
        );
      })}

      {isDragging && (
        <p className="text-xs text-center text-slate-400 pt-1 select-none pointer-events-none">
          ⠿ Drop onto a part to group · Drop onto a group card to add
        </p>
      )}
    </div>
  );
}

// ── Group card ────────────────────────────────────────────────────────────────

function GroupCard({
  name, items, dim, units, isDropTarget,
  onDragOver, onDragLeave, onDrop,
  onRename, onUngroupAll,
  onUpdateCut, onRemoveCut, onRemoveFromGroup, onDownloadDxf,
  onItemDragStart, onItemDragEnd,
  multiplier, onMultiplierChange,
}: {
  name: string; items: CutType[]; dim: (v: number) => string; units: UnitSystem; isDropTarget: boolean;
  onDragOver: (e: React.DragEvent) => void; onDragLeave: () => void; onDrop: () => void;
  onRename: (n: string) => void; onUngroupAll: () => void;
  onUpdateCut: (c: CutType) => void; onRemoveCut: (id: number) => void;
  onRemoveFromGroup: (id: number) => void; onDownloadDxf: (c: CutType) => void;
  onItemDragStart: (id: number) => void; onItemDragEnd: () => void;
  multiplier: number; onMultiplierChange: (m: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(name);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editingName) nameRef.current?.select(); }, [editingName]);

  const commitName = () => {
    setEditingName(false);
    onRename(nameDraft);
  };

  return (
    <div
      className={`border-l-2 transition-colors ${
        isDropTarget
          ? 'border-indigo-500 bg-indigo-50'
          : 'border-indigo-200 bg-white hover:border-indigo-300'
      }`}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className={`flex items-center gap-2 border-b px-2 py-1.5 ${
        isDropTarget ? 'border-indigo-200 bg-indigo-50' : 'border-slate-100 bg-[#fafafa]'
      }`}>
        <button
          onClick={() => setCollapsed(c => !c)}
          className="shrink-0 text-indigo-400 hover:text-indigo-600 transition-colors"
          title={collapsed ? 'Expand group' : 'Collapse group'}
        >
          <svg className="w-3.5 h-3.5 transition-transform duration-150" style={{ transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)' }} fill="currentColor" viewBox="0 0 20 20">
            <path d="M2 6a2 2 0 012-2h5l2 2h5a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" />
          </svg>
        </button>

        {editingName ? (
          <input
            ref={nameRef}
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => { if (e.key === 'Enter') commitName(); if (e.key === 'Escape') { setEditingName(false); setNameDraft(name); } }}
            className="flex-1 border-b border-indigo-300 bg-transparent px-1 text-xs font-semibold text-indigo-700 focus:border-indigo-500 focus:outline-none"
          />
        ) : (
          <button
            className="flex-1 text-xs font-semibold text-indigo-700 text-left hover:text-indigo-900 flex items-center gap-1 group/hdr"
            onClick={() => { setEditingName(true); setNameDraft(name); }}
            title="Click to rename group"
          >
            {name}
            <svg className="w-3 h-3 text-indigo-300 opacity-0 group-hover/hdr:opacity-100 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536M9 13l6.586-6.586a2 2 0 012.828 0l.172.172a2 2 0 010 2.828L12 16H9v-3z" />
            </svg>
          </button>
        )}

        <span className="text-xs text-indigo-400 shrink-0">{items.length} part{items.length !== 1 ? 's' : ''}</span>

        {isDropTarget && (
          <span className="text-xs text-indigo-600 font-medium animate-pulse shrink-0">Drop to add →</span>
        )}

        {/* Group quantity multiplier */}
        <div
          className={`flex shrink-0 items-center gap-1 border-l pl-1.5 text-xs transition-colors ${multiplier > 1 ? 'border-indigo-300 text-indigo-700' : 'border-slate-200 text-indigo-400'}`}
          title="Multiply all quantities in this group when optimizing"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="font-medium">×</span>
          <input
            type="number"
            min={1}
            step={1}
            value={multiplier}
            onChange={(e) => onMultiplierChange(Math.max(1, parseInt(e.target.value) || 1))}
            className="w-8 bg-transparent text-center font-semibold outline-none"
          />
        </div>

        <button
          onClick={onUngroupAll}
          title="Remove this group (keeps all parts)"
          className="shrink-0 text-xs text-indigo-400 hover:text-red-500 transition-colors ml-1"
        >
          Ungroup
        </button>
      </div>

      {!collapsed && (
        <div className="pl-2">
          {items.map((cut) => (
            <div key={cut.id} className="flex items-center gap-1 group/grow">
              <div className="flex-1 min-w-0">
                <CutRow
                  cut={cut}
                  dim={dim} units={units}
                  onChange={onUpdateCut}
                  onRemove={() => onRemoveCut(cut.id)}
                  onDownloadDxf={() => onDownloadDxf(cut)}
                  onDragStart={() => onItemDragStart(cut.id)}
                  onDragEnd={onItemDragEnd}
                  isDropTarget={false}
                  onDragOver={(e) => e.preventDefault()}
                  onDragLeave={() => {}}
                  onDrop={() => {}}
                  inGroup
                />
              </div>
              <button
                onClick={() => onRemoveFromGroup(cut.id)}
                title="Remove from group (keep in cut list)"
                className="shrink-0 opacity-0 group-hover/grow:opacity-100 transition-opacity text-slate-300 hover:text-slate-600 px-1"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [exportError, setExportError] = useState('');
  const { optimize, busy, cancel, error: optimizerError } = useOptimizer();
  const [exportingBundle, setExportingBundle] = useState(false);
  const [exportingSheetDxfs, setExportingSheetDxfs] = useState(false);
  const [exportingVcarveDxfs, setExportingVcarveDxfs] = useState(false);
  const [stocks, setStocks] = useState<StockType[]>([]);
  const [cuts, setCuts] = useState<CutType[]>([]);
  const [stepFiles, setStepFiles] = useState<DBStepFile[]>([]);
  const [kerf, setKerf] = useState(0.125);
  const [padding, setPadding] = useState(0.5);
  const [groupMultipliers, setGroupMultipliers] = useState<Record<string, number>>({});
  const [units, setUnits] = useLocalStorage<UnitSystem>('kerf-parts-display-unit', 'mm');
  const [showAdv, setShowAdv] = useState(false);
  const inputs = useMemo(() => ({ stocks, cuts, kerf, padding, groupMultipliers }),
    [stocks, cuts, kerf, padding, groupMultipliers]);
  const [solution, setSolution] = useState<{ inputs: typeof inputs; plan: OptimizationResult } | null>(null);
  const result = solution?.inputs === inputs ? solution.plan : null;
  const [showLabels, setShowLabels] = useState(true);
  const [hoveredPart, setHoveredPart] = useState<{ sheetIndex: number; cutIndex: number } | null>(null);
  const gridSize = units === 'mm' ? mmToIn(1) : 0.125;
  const [excludedKeys, setExcludedKeys] = useState<Set<PartInstanceKey>>(new Set());
  const [initialLayoutOverrides, setInitialLayoutOverrides] = useState<ManualOverrides | undefined>(undefined);
  const [ready, setReady] = useState(false);

  const AUTO_OPTIMIZE_STORAGE_KEY = `project-auto-optimize-${id}`;
  const stats = useMemo(() => result ? calculateStats(result) : null, [result]);

  // Layout editor state (overrides, selection, undo/redo)
  const {
    hydrated: layoutEditorHydrated,
    overrides,
    selectedKeys,
    canUndo,
    canRedo,
    dispatch: layoutDispatch,
    rotateSelected,
    pinSelected,
    unpinSelected,
  } = useLayoutEditor(id, result, initialLayoutOverrides);

  const layoutStateHydrated = !loading && layoutEditorHydrated;

  // Build a stable reference to result.sheets for keyboard callbacks
  const resultRef = useRef(result);
  useEffect(() => { resultRef.current = result; }, [result]);
  const stepFilenameMap = useMemo(() => buildStepFilenameMap(stepFiles), [stepFiles]);
  const stepSessionMap = useMemo(() => buildStepSessionMap(stepFiles), [stepFiles]);

  const effectiveCuts = useMemo(() => cuts.map(c => {
    const mult = c.group ? (groupMultipliers[c.group] ?? 1) : 1;
    return mult > 1 ? { ...c, qty: c.qty * mult } : c;
  }), [cuts, groupMultipliers]);
  const inputError = checkInputs(stocks, effectiveCuts);
  const expandedEffectiveCuts = useMemo(
    () => inputError ? [] : expandCutsWithKeys(effectiveCuts), [effectiveCuts, inputError]
  );

  const excludedCuts = useMemo(
    () => expandedEffectiveCuts.filter(c => excludedKeys.has(c.instanceKey)),
    [expandedEffectiveCuts, excludedKeys]
  );

  useEffect(() => {
    if (!project || inputError) return;
    const validKeys = new Set<PartInstanceKey>(expandedEffectiveCuts.map(c => c.instanceKey));
    setExcludedKeys(prev => {
      let changed = false;
      const next = new Set<PartInstanceKey>();
      prev.forEach((key) => {
        if (validKeys.has(key)) next.add(key);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [project, expandedEffectiveCuts, inputError]);

  const runOptimization = useCallback(async (
    keepPins: boolean, nextExcludedKeys = excludedKeys, restoring = false,
  ) => {
    if (inputError) return;
    const optimizableCuts = expandedEffectiveCuts.filter(c => !nextExcludedKeys.has(c.instanceKey));
    const pinned = keepPins && result
      ? buildPinnedPlacements(result, overrides).filter(p => !nextExcludedKeys.has(p.key))
      : [];
    const assigned = keepPins && result
      ? buildSheetAssignments(result, overrides).filter(a => !nextExcludedKeys.has(a.key))
      : [];
    const plan = await optimize(stocks, optimizableCuts, kerf, padding, pinned, assigned,
      keepPins && result ? result.sheets : []);
    if (!plan) return;
    setSolution({ inputs, plan });
    setExcludedKeys(nextExcludedKeys);
    setExportError('');
    if (!restoring) {
      layoutDispatch({ type: 'RESET' });
      if (keepPins) layoutDispatch({ type: 'LOAD', overrides: remapConstraints(plan, overrides) });
    }
  }, [excludedKeys, expandedEffectiveCuts, inputError, inputs, kerf, layoutDispatch, optimize, overrides, padding, result, stocks]);

  const handleOptimize = (keepPins: boolean) => void runOptimization(keepPins);

  // Never display or export a previous solution after the inputs change.
  useEffect(() => {
    cancel();
    if (solution && solution.inputs !== inputs) {
      setSolution(null);
      layoutDispatch({ type: 'RESET' });
      setExportError('');
    }
  }, [inputs, cancel, layoutDispatch, solution]);

  const excludeKeysFromOptimization = useCallback((keys: PartInstanceKey[]) => {
    if (keys.length === 0) return;
    const next = new Set(excludedKeys);
    let changed = false;
    for (const key of keys) {
      if (!next.has(key)) {
        next.add(key);
        changed = true;
      }
    }
    if (!changed) return;
    layoutDispatch({ type: 'DESELECT_ALL' });
    runOptimization(true, next);
  }, [excludedKeys, layoutDispatch, runOptimization]);

  const restoreExcludedKeys = useCallback((keys: PartInstanceKey[]) => {
    if (keys.length === 0) return;
    const next = new Set(excludedKeys);
    let changed = false;
    for (const key of keys) {
      if (next.delete(key)) changed = true;
    }
    if (!changed) return;
    runOptimization(true, next);
  }, [excludedKeys, runOptimization]);

  const restoreAllExcluded = useCallback(() => {
    if (excludedKeys.size === 0) return;
    const next = new Set<PartInstanceKey>();
    runOptimization(true, next);
  }, [excludedKeys, runOptimization]);

  // Keyboard shortcuts
  useKeyboardShortcuts({
    onRotate: () => { if (!busy && resultRef.current) rotateSelected(resultRef.current.sheets); },
    onDelete: () => { if (!busy) excludeKeysFromOptimization([...selectedKeys]); },
    onEscape: () => layoutDispatch({ type: 'DESELECT_ALL' }),
    onSelectAll: () => {
      if (!resultRef.current) return;
      const allKeys = resultRef.current.sheets.flatMap(s => s.cuts.map(c => c.instanceKey));
      layoutDispatch({ type: 'SELECT', keys: allKeys, additive: false });
    },
    onUndo: () => !busy && layoutDispatch({ type: 'UNDO' }),
    onRedo: () => !busy && layoutDispatch({ type: 'REDO' }),
    onPin: () => { if (!busy && resultRef.current) pinSelected(resultRef.current.sheets); },
    onUnpin: () => { if (!busy) unpinSelected(); },
  });

  useEffect(() => {
    const controller = new AbortController();
    void fetchProject(controller.signal);
    return () => controller.abort();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!layoutStateHydrated || !project || ready) return;
    setReady(true);
    let auto = project.layoutHasActive;
    try {
      auto ||= sessionStorage.getItem(AUTO_OPTIMIZE_STORAGE_KEY) === '1';
      sessionStorage.removeItem(AUTO_OPTIMIZE_STORAGE_KEY);
    } catch { /* sessionStorage may be unavailable */ }
    if (!auto || inputError || !stocks.length || !cuts.length) return;
    const restored = restorePlan(project.planInches, stocks,
      expandedEffectiveCuts.filter(c => !excludedKeys.has(c.instanceKey)));
    if (restored) setSolution({ inputs, plan: restored });
    else void runOptimization(false, excludedKeys, true);
  }, [AUTO_OPTIMIZE_STORAGE_KEY, cuts.length, excludedKeys, expandedEffectiveCuts, inputError,
    inputs, layoutStateHydrated, project, ready, runOptimization, stocks]);

  async function fetchProject(signal: AbortSignal) {
    try {
      const res = await fetch(`/api/v1/projects/${id}`, { signal });
      if (res.ok) {
        const data = await res.json() as Project;
        if (signal.aborted) return;
        setProject(data);
        const storageUnits = data.units === 'mm' ? 'mm' : 'in';
        setStocks(data.stocks.map((stock, index) => toAppStock(dimensionsToLayout(stock, storageUnits), index)));
        setCuts(data.cuts.map((cut, index) => toAppCut(dimensionsToLayout(cut, storageUnits), index)));
        setStepFiles(data.stepFiles ?? []);
        setKerf(layoutDimension(data.kerf, storageUnits, 'in'));
        setPadding(
          typeof data.layoutPadding === 'number' && Number.isFinite(data.layoutPadding)
            ? layoutDimension(data.layoutPadding, storageUnits, 'in')
            : 0.5
        );
        setExcludedKeys(new Set((data.layoutExcludedKeys ?? []) as PartInstanceKey[]));
        setInitialLayoutOverrides(layoutOverridesInUnits((data.layoutOverrides ?? {}) as ManualOverrides, storageUnits, 'in'));
        try {
          const parsed = JSON.parse(data.groupMultipliers ?? '{}');
          if (parsed && typeof parsed === 'object') setGroupMultipliers(parsed);
        } catch { /* ignore malformed JSON */ }
      } else if (res.status === 404) {
        router.replace('/cut-list');
      } else {
        throw new Error('Could not load this project.');
      }
    } catch {
      if (!signal.aborted) setLoadError('Could not load this layout. Check your connection and try again.');
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  const savePayload = useMemo(() => {
    if (!ready || !project) return null;
    const storageUnits = project.units === 'mm' ? 'mm' : 'in';
    return JSON.stringify({
      kerf: layoutDimension(kerf, 'in', storageUnits),
      units: storageUnits,
      groupMultipliers,
      layoutOverrides: layoutOverridesInUnits(overrides, 'in', storageUnits),
      layoutExcludedKeys: [...excludedKeys],
      layoutPadding: layoutDimension(padding, 'in', storageUnits),
      layoutHasActive: Boolean(result),
      planInches: result ? savePlan(result) : undefined,
      stocks: stocks.map((stock) => {
        const s = dimensionsFromLayout(stock, storageUnits);
        return {
          id: s.dbId, name: s.name, l: s.l, w: s.w, t: s.t, qty: s.qty, mat: s.mat,
        };
      }),
      cuts: cuts.map((cut) => {
        const c = dimensionsFromLayout(cut, storageUnits);
        return {
          id: c.dbId,
          label: c.label, l: c.l, w: c.w, t: c.t, qty: c.qty, mat: c.mat,
          group: c.group,
          stepFileId: c.stepFileId,
          stepSessionId: c.stepSessionId,
          stepBodyIndex: c.stepBodyIndex,
          stepFaceIndex: c.stepFaceIndex,
        };
      }),
    });
  }, [ready, project, cuts, excludedKeys, groupMultipliers, kerf, overrides, padding, result, stocks]);
  const { save: saveProject, saving, isDirty, error: saveError } =
    useLayoutSave(id, project?.updatedAt, savePayload);

  function followProjectLink(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || (!saving && !isDirty)) return;
    event.preventDefault();
    const href = event.currentTarget.pathname;
    void saveProject().then(ok => { if (ok) router.push(href); });
  }

  const addStock = (preset?: typeof STOCK_PRESETS[0]) => {
    const s = preset || { name: 'Custom', length: 96, width: 48 };
    setStocks([...stocks, {
      id: Date.now(),
      dbId: createId(),
      name: s.name, l: s.length, w: s.width,
      t: (s as typeof STOCK_PRESETS[0]).thickness ?? 0, qty: 1, mat: stockMaterial(s.name),
    }]);
  };

  const removeStock = (stockId: number) => setStocks(stocks.filter((s) => s.id !== stockId));
  const removeCut = (cutId: number) => setCuts(cuts.filter((c) => c.id !== cutId));

  const dim = useCallback((val: number) => {
    if (units === 'in' && Math.abs(val * 32 - Math.round(val * 32)) < 1e-8) return toFraction(val);
    return format(val, units);
  }, [units]);

  const unitLabel = units === 'mm' ? 'mm' : 'in';
  const toProjectMm = inToMM;

  const mergedSheets = useMemo(
    () => result?.sheets.map((s, i) => buildMergedSheet(s, i, overrides, result.sheets)) ?? [],
    [result, overrides]
  );
  const hasConflicts = useMemo(() => !!result && (
    mergedSheets.some((cuts, i) => findConflicts(cuts, result.sheets[i], kerf, padding).size > 0) ||
    mergedSheets.reduce((n, cuts) => n + cuts.length, 0) + result.unplaced.length + excludedCuts.length !== expandedEffectiveCuts.length
  ), [result, mergedSheets, kerf, padding, excludedCuts, expandedEffectiveCuts]);
  const missingGeometry = mergedSheets.some(sheet => sheet.some(c =>
    (c.stepFileId || c.stepSessionId) && (c.stepFaceIndex == null || c.stepBodyIndex == null ||
      (c.stepFileId && !stepSessionMap.has(c.stepFileId)))
  ));

  const buildSheetContext = useCallback((sheetIdx: number) => {
    if (!result) return null;
    const sheet = result.sheets[sheetIdx];
    if (!sheet) return null;

    const mergedCuts = mergedSheets[sheetIdx];
    const numberedCuts: NumberedPlacedCut[] = [...mergedCuts]
      .sort((a, b) => {
        const areaDiff = (b.pw * b.ph) - (a.pw * a.ph);
        return areaDiff !== 0 ? areaDiff : a.label.localeCompare(b.label);
      })
      .map((cut, index) => ({ ...cut, partNumber: index + 1 }));

    const stepCuts = mergedCuts.flatMap((cut) => {
      if (cut.stepBodyIndex === undefined || cut.stepFaceIndex === undefined) return [];
      const sessionId = cut.stepFileId
        ? stepSessionMap.get(cut.stepFileId) ?? null
        : cut.stepSessionId ?? null;
      if (!sessionId) return [];
      return [{ cut, sessionId }] as const;
    });
    const dimCuts = mergedCuts.filter((c) => !c.stepFileId && !c.stepSessionId);

    const payload: SheetExportPayload | null =
      hasConflicts || stepCuts.length + dimCuts.length !== mergedCuts.length || !mergedCuts.length
        ? null
        : {
          session_id: stepCuts[0]?.sessionId ?? '',
          sheet_width_mm: toProjectMm(sheet.w),
          sheet_length_mm: toProjectMm(sheet.l),
          sheet_name: sheet.name,
          placements: stepCuts.map(({ cut, sessionId }) => ({
            body_index: cut.stepBodyIndex!,
            face_index: cut.stepFaceIndex!,
            body_name: cut.label,
            x_mm: toProjectMm(cut.x),
            y_mm: toProjectMm(sheet.l - cut.y - cut.ph),
            w_mm: toProjectMm(cut.pw),
            h_mm: toProjectMm(cut.ph),
            rot: cut.rot,
            session_id: sessionId,
          })),
          rect_placements: dimCuts.map((c) => ({
            body_name: c.label,
            x_mm: toProjectMm(c.x),
            y_mm: toProjectMm(sheet.l - c.y - c.ph),
            w_mm: toProjectMm(c.pw),
            h_mm: toProjectMm(c.ph),
          })),
        };

    return { sheet, mergedCuts, numberedCuts, payload };
  }, [mergedSheets, hasConflicts, result, stepSessionMap, toProjectMm]);

  const fetchSheetPreviewData = useCallback(async (sheetIdx: number): Promise<SheetPreviewData | null> => {
    const context = buildSheetContext(sheetIdx);
    if (!context?.payload) return null;

    const res = await fetch('/api/v1/step/export/sheet/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(context.payload),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.detail ?? 'Could not preview this sheet.');
    }
    return res.json();
  }, [buildSheetContext]);

  const exportableSheetIndices = useMemo(() => {
    if (!result) return [];
    return result.sheets.flatMap((_, index) => (buildSheetContext(index)?.payload ? [index] : []));
  }, [buildSheetContext, result]);

  const fetchSheetDxfExport = useCallback(async (
    sheetIdx: number,
    layerStyle: SheetLayerStyle = 'default'
  ) => {
    const context = buildSheetContext(sheetIdx);
    if (!context?.payload) return null;
    const { sheet, payload } = context;

    const res = await fetch('/api/v1/step/export/sheet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, layer_style: layerStyle }),
    });
    if (!res.ok) {
      const errorPayload = await res.json().catch(() => null) as { detail?: string } | null;
      throw new Error(errorPayload?.detail ?? 'Sheet DXF export failed');
    }

    return {
      blob: await res.blob(),
      filename: buildSheetDxfFilename(sheetIdx, sheet.name, layerStyle),
    };
  }, [buildSheetContext]);

  const downloadSheetDxf = async (sheetIdx: number, layerStyle: SheetLayerStyle = 'default') => {
    try {
      const exported = await fetchSheetDxfExport(sheetIdx, layerStyle);
      if (!exported) return;
      const url = URL.createObjectURL(exported.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = exported.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : 'Sheet DXF download failed.');
    }
  };

  const downloadAllSheetDxfs = async (layerStyle: SheetLayerStyle = 'default') => {
    if (!project || exportableSheetIndices.length === 0) return;

    const setExporting = layerStyle === 'vcarve' ? setExportingVcarveDxfs : setExportingSheetDxfs;
    setExporting(true);
    try {
      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();
      const exportErrors: string[] = [];
      let exportedCount = 0;

      if (layerStyle === 'vcarve') {
        zip.file('README-vcarve.txt', buildVcarveReadme(project.name));
      }

      for (const sheetIdx of exportableSheetIndices) {
        try {
          const exported = await fetchSheetDxfExport(sheetIdx, layerStyle);
          if (!exported) continue;
          zip.file(exported.filename, exported.blob);
          exportedCount += 1;
        } catch (error) {
          const fallbackSheetName = result?.sheets[sheetIdx]?.name ?? `Sheet ${sheetIdx + 1}`;
          exportErrors.push(
            `Sheet ${sheetIdx + 1} (${fallbackSheetName}): ${error instanceof Error ? error.message : 'Export failed'}`
          );
        }
      }

      if (exportErrors.length > 0) {
        throw new Error(exportErrors.join(' '));
      }
      if (exportedCount === 0) {
        throw new Error(exportErrors[0] ?? 'No sheet DXFs were available to export');
      }

      const bundleBlob = await zip.generateAsync({ type: 'blob' });
      const bundleUrl = URL.createObjectURL(bundleBlob);
      const a = document.createElement('a');
      a.href = bundleUrl;
      a.download = `${sanitizeFilenameSegment(project.name, 'project')}-${layerStyle === 'vcarve' ? 'vcarve-dxfs' : 'sheet-dxfs'}.zip`;
      a.click();
      URL.revokeObjectURL(bundleUrl);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Sheet DXF download failed.');
    } finally {
      setExporting(false);
    }
  };

  const [sheetPreview, setSheetPreview] = useState<SheetPreviewData | null>(null);
  const [sheetPreviewLoading, setSheetPreviewLoading] = useState(false);

  const previewSheetDxf = async (sheetIdx: number) => {
    const context = buildSheetContext(sheetIdx);
    if (!context?.payload) return;
    setSheetPreviewLoading(true);
    try {
      setSheetPreview(await fetchSheetPreviewData(sheetIdx));
    } catch (e) {
      setExportError(e instanceof Error ? e.message : 'Sheet DXF preview failed.');
    } finally {
      setSheetPreviewLoading(false);
    }
  };

  const downloadPartDxf = async (cut: CutType) => {
    const sessionId = cut.stepFileId
      ? stepSessionMap.get(cut.stepFileId) ?? null
      : cut.stepSessionId ?? null;
    if (!sessionId || cut.stepBodyIndex === undefined || cut.stepFaceIndex === undefined)
      return setExportError('Reopen the project to restore this STEP file.');
    try {
      const res = await fetch('/api/v1/step/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          body_index: cut.stepBodyIndex,
          body_name: cut.label,
          face_index: cut.stepFaceIndex,
        }),
      });
      if (!res.ok) throw new Error('Could not export this face. Reopen the project and try again.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${cut.label}.dxf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : 'Part DXF download failed.');
    }
  };

  const buildCutListCsvContent = useCallback(() => {
    if (!result) return null;

    const csvDim = (n: number) => format(n, units);
    const rows = [[
      'Sheet',
      'Part #',
      'Part',
      `Length (${unitLabel})`,
      `Width (${unitLabel})`,
      `X (${unitLabel})`,
      `Y (${unitLabel})`,
      'Rotated',
    ].map(csvCell).join(',')];

    result.sheets.forEach((_sheet, i) => {
      const context = buildSheetContext(i);
      if (!context) return;
      context.numberedCuts.forEach((c) => {
        rows.push([
          `Sheet ${i + 1} (${context.sheet.name})`,
          c.partNumber,
          c.label,
          csvDim(Math.max(c.pw, c.ph)),
          csvDim(Math.min(c.pw, c.ph)),
          csvDim(c.x),
          csvDim(c.y),
          c.rot ? 'Yes' : 'No',
        ].map(csvCell).join(','));
      });
    });

    if (result.unplaced.length > 0) {
      rows.push('');
      rows.push('UNPLACED PARTS');
      result.unplaced.forEach((c) => {
        rows.push([
          'N/A',
          '',
          c.label,
          csvDim(Math.max(c.l, c.w)),
          csvDim(Math.min(c.l, c.w)),
          '',
          '',
          '',
        ].map(csvCell).join(','));
      });
    }

    return rows.join('\n');
  }, [buildSheetContext, result, unitLabel, units]);

  const downloadCutListCSV = () => {
    const csvContent = buildCutListCsvContent();
    if (!csvContent) return;
    const blob = new Blob([csvContent], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project?.name ?? 'cut-list'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const buildLayoutSvgContent = useCallback(() => {
    if (!result) return null;
    return layoutSvg(result.sheets.map((sheet, i) => ({
      ...sheet, cuts: buildSheetContext(i)?.numberedCuts ?? [],
    })), units);
  }, [buildSheetContext, result, units]);

  const downloadLayoutSVG = () => {
    const svgContent = buildLayoutSvgContent();
    if (!svgContent) return;
    const blob = new Blob([svgContent], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project?.name ?? 'cut-layout'}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const buildCutListPdf = useCallback(async () => {
    if (!result) return null;

    const partOperationCache = new Map<string, Promise<PartOperationSummary | null>>();
    const { jsPDF } = await import('jspdf');
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'letter' });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const margin = 36;
    const previewBoxWidth = Math.min(380, pageWidth * 0.54);
    const previewGap = 18;
    const tableRightWidth = pageWidth - margin * 2 - previewBoxWidth - previewGap;

    const previewEdgePoints = (edge: SheetPreviewData['edges'][number], sheetLengthMm: number) => {
      if (edge.type === 'line') {
        return [
          { x: edge.start[0], y: sheetLengthMm - edge.start[1] },
          { x: edge.end[0], y: sheetLengthMm - edge.end[1] },
        ];
      }

      if (edge.type === 'polyline') {
        return edge.points.map(([x, y]) => ({ x, y: sheetLengthMm - y }));
      }

      const sweep = edge.is_full_circle
        ? 360
        : (() => {
          let delta = edge.end_angle - edge.start_angle;
          if (delta <= 0) delta += 360;
          return delta;
        })();

      const segments = edge.is_full_circle ? 40 : Math.max(12, Math.ceil(sweep / 15));
      return Array.from({ length: segments + 1 }, (_, index) => {
        const angle = edge.is_full_circle
          ? (Math.PI * 2 * index) / segments
          : ((edge.start_angle + (sweep * index) / segments) * Math.PI) / 180;
        return {
          x: edge.center[0] + edge.radius * Math.cos(angle),
          y: sheetLengthMm - (edge.center[1] + edge.radius * Math.sin(angle)),
        };
      });
    };

    const drawPolyline = (
      points: Array<{ x: number; y: number }>,
      originX: number,
      originY: number,
      scale: number,
      strokeColor: [number, number, number]
    ) => {
      if (points.length < 2) return;
      pdf.setDrawColor(...strokeColor);
      for (let index = 1; index < points.length; index++) {
        const from = points[index - 1];
        const to = points[index];
        pdf.line(
          originX + from.x * scale,
          originY + from.y * scale,
          originX + to.x * scale,
          originY + to.y * scale
        );
      }
    };

    const getPartOperationSummary = (cut: NumberedPlacedCut): Promise<PartOperationSummary | null> => {
      const sessionId = cut.stepFileId
        ? stepSessionMap.get(cut.stepFileId) ?? null
        : cut.stepSessionId ?? null;
      if (!sessionId || cut.stepBodyIndex === undefined || cut.stepFaceIndex === undefined) {
        return Promise.resolve(null);
      }

      const cacheKey = `${sessionId}:${cut.stepBodyIndex}:${cut.stepFaceIndex}`;
      const cached = partOperationCache.get(cacheKey);
      if (cached) return cached;

      const request = fetch(`/api/v1/step/${sessionId}/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body_index: cut.stepBodyIndex,
          face_index: cut.stepFaceIndex,
        }),
      })
        .then(async (res) => {
          if (!res.ok) return null;
          const data = await res.json() as PartPreviewData;
          return summarizeOperationLayers(data.edges ?? [], data.face_dims_mm?.[2] ?? null);
        })
        .catch(() => null);

      partOperationCache.set(cacheKey, request);
      return request;
    };

    const renderSheetTable = (
      cuts: NumberedPlacedCut[],
      startIndex: number,
      x: number,
      y: number,
      width: number,
      bottom: number,
      sheetThickness: number,
      operationSummaries: Map<string, PartOperationSummary | null> = new Map()
    ) => {
      const colNumber = 28;
      const colSize = 74;
      const colThickness = 40;
      const partColWidth = Math.max(96, width - colNumber - colSize - colThickness - 16);
      let cursorY = y;
      let index = startIndex;

      pdf.setFillColor(248, 250, 252);
      pdf.setDrawColor(226, 232, 240);
      pdf.roundedRect(x, cursorY, width, 18, 4, 4, 'FD');
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(8);
      pdf.setTextColor(100);
      pdf.text('#', x + 6, cursorY + 12);
      pdf.text('Part', x + colNumber + 6, cursorY + 12);
      pdf.text(`L × W (${unitLabel})`, x + colNumber + partColWidth + 6, cursorY + 12);
      pdf.text(`T (${unitLabel})`, x + colNumber + partColWidth + colSize + 6, cursorY + 12);
      cursorY += 18;

      pdf.setFont('helvetica', 'normal');
      pdf.setTextColor(55, 65, 81);

      while (index < cuts.length) {
        const cut = cuts[index];
        const sizeText = `${dim(Math.max(cut.pw, cut.ph))} × ${dim(Math.min(cut.pw, cut.ph))}`;
        const operationSummary = operationSummaries.get(cut.instanceKey) ?? null;
        const thicknessText = getPartThicknessDisplay(cut, operationSummary, units, sheetThickness);
        const exportLabel = buildExportPartLabel(cut, stepFilenameMap);
        const labelLines = pdf.splitTextToSize(exportLabel, partColWidth - 8) as string[];
        const operationLines = buildOperationLines(
          cut,
          operationSummary,
          units
        ).flatMap((line) => pdf.splitTextToSize(line, partColWidth - 8) as string[]);
        const rowHeight = Math.max(
          18,
          labelLines.length * 8 + (operationLines.length > 0 ? operationLines.length * 7 + 8 : 6)
        );

        if (cursorY + rowHeight > bottom) break;

        pdf.setDrawColor(241, 245, 249);
        pdf.line(x, cursorY, x + width, cursorY);
        pdf.text(String(cut.partNumber), x + 6, cursorY + 11);
        pdf.text(labelLines, x + colNumber + 6, cursorY + 11);
        if (operationLines.length > 0) {
          pdf.setFontSize(6.5);
          pdf.setTextColor(100);
          pdf.text(operationLines, x + colNumber + 6, cursorY + 11 + labelLines.length * 8);
          pdf.setFontSize(8);
          pdf.setTextColor(55, 65, 81);
        }
        pdf.text(sizeText, x + colNumber + partColWidth + 6, cursorY + 11);
        pdf.text(thicknessText, x + colNumber + partColWidth + colSize + 6, cursorY + 11);
        cursorY += rowHeight;
        index++;
      }

      return index;
    };

    for (let sheetIdx = 0; sheetIdx < result.sheets.length; sheetIdx++) {
      if (sheetIdx > 0) {
        pdf.addPage('letter', 'landscape');
      }

      const context = buildSheetContext(sheetIdx);
      if (!context) continue;

      const { sheet, numberedCuts } = context;
      let previewData: SheetPreviewData | null = null;
      try {
        previewData = await fetchSheetPreviewData(sheetIdx);
      } catch (error) {
        if (numberedCuts.some(c => c.stepFileId || c.stepSessionId)) throw error;
        previewData = null;
      }
      const operationSummaries = new Map(
        await Promise.all(
          numberedCuts.map(async (cut) => [cut.instanceKey, await getPartOperationSummary(cut)] as const)
        )
      );
      const sheetOperationSummary = mergeOperationSummaries([...operationSummaries.values()]);

      const headerY = margin;
      const headerRightX = pageWidth - margin;
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(17);
      pdf.setTextColor(15, 23, 42);
      pdf.text(project?.name ?? 'Cut List', margin, headerY);

      pdf.setFontSize(11);
      pdf.text(`Sheet ${sheetIdx + 1}: ${sheet.name}`, margin, headerY + 18);

      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(100);
      pdf.text(`${dim(sheet.w)} × ${dim(sheet.l)} ${unitLabel}`, margin, headerY + 32);
      pdf.text(`Numbers match table · black profile · red holes · blue pockets`, margin, headerY + 44);

      if (stats) {
        pdf.text(
          `${stats.sheets} sheet${stats.sheets !== 1 ? 's' : ''} · ${stats.waste}% waste${stats.unplaced > 0 ? ` · ${stats.unplaced} unplaced` : ''}`,
          headerRightX,
          headerY + 18,
          { align: 'right' }
        );
      }
      pdf.text(buildSheetOperationText(sheetOperationSummary, units), headerRightX, headerY + 32, { align: 'right' });

      const previewBoxY = headerY + 56;
      const previewBoxHeight = pageHeight - previewBoxY - margin;
      const tableX = margin + previewBoxWidth + previewGap;
      const tableTop = previewBoxY;
      const tableBottom = pageHeight - margin;

      pdf.setDrawColor(226, 232, 240);
      pdf.roundedRect(margin, previewBoxY, previewBoxWidth, previewBoxHeight, 6, 6, 'S');

      const sheetWidthMm = previewData?.sheet_width_mm ?? toProjectMm(sheet.w);
      const sheetLengthMm = previewData?.sheet_length_mm ?? toProjectMm(sheet.l);
      const innerPadding = 14;
      const previewScale = Math.min(
        (previewBoxWidth - innerPadding * 2) / sheetWidthMm,
        (previewBoxHeight - innerPadding * 2) / sheetLengthMm
      );
      const drawingWidth = sheetWidthMm * previewScale;
      const drawingHeight = sheetLengthMm * previewScale;
      const drawingX = margin + (previewBoxWidth - drawingWidth) / 2;
      const drawingY = previewBoxY + (previewBoxHeight - drawingHeight) / 2;

      pdf.setDrawColor(148, 163, 184);
      pdf.setLineWidth(1);
      pdf.rect(drawingX, drawingY, drawingWidth, drawingHeight, 'S');

      if (previewData?.edges?.length) {
        [...previewData.edges]
          .sort((a, b) => getPdfLayerDrawPriority(a.layer) - getPdfLayerDrawPriority(b.layer))
          .forEach((edge) => {
          pdf.setLineWidth(getPdfLayerLineWidth(edge.layer));
          drawPolyline(
            previewEdgePoints(edge, sheetLengthMm),
            drawingX,
            drawingY,
            previewScale,
            getPdfLayerColor(edge.layer)
          );
          });
      } else {
        pdf.setDrawColor(15, 23, 42);
        pdf.setLineWidth(0.7);
        numberedCuts.forEach((cut) => {
          pdf.rect(
            drawingX + toProjectMm(cut.x) * previewScale,
            drawingY + toProjectMm(cut.y) * previewScale,
            toProjectMm(cut.pw) * previewScale,
            toProjectMm(cut.ph) * previewScale,
            'S'
          );
        });
      }

      numberedCuts.forEach((cut) => {
        const centerX = drawingX + toProjectMm(cut.x + cut.pw / 2) * previewScale;
        const centerY = drawingY + toProjectMm(cut.y + cut.ph / 2) * previewScale;
        const badgeRadius = Math.max(
          7,
          Math.min(12, Math.min(toProjectMm(cut.pw) * previewScale, toProjectMm(cut.ph) * previewScale) * 0.28)
        );
        pdf.setFillColor(255, 255, 255);
        pdf.setDrawColor(15, 23, 42);
        pdf.circle(centerX, centerY, badgeRadius, 'FD');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(Math.max(7, badgeRadius));
        pdf.setTextColor(15, 23, 42);
        pdf.text(String(cut.partNumber), centerX, centerY + badgeRadius * 0.35, { align: 'center' });
      });

      let nextRow = renderSheetTable(
        numberedCuts,
        0,
        tableX,
        tableTop,
        tableRightWidth,
        tableBottom,
        sheet.t,
        operationSummaries
      );
      while (nextRow < numberedCuts.length) {
        const previousRow = nextRow;
        pdf.addPage('letter', 'landscape');
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(12);
        pdf.setTextColor(15, 23, 42);
        pdf.text(`Sheet ${sheetIdx + 1}: ${sheet.name} (continued)`, margin, margin);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(9);
        pdf.setTextColor(100);
        pdf.text(`Units: ${unitLabel}`, pageWidth - margin, margin, { align: 'right' });
        nextRow = renderSheetTable(
          numberedCuts,
          nextRow,
          margin,
          margin + 16,
          pageWidth - margin * 2,
          pageHeight - margin,
          sheet.t,
          operationSummaries
        );
        if (nextRow <= previousRow) throw new Error('A part label is too long for the PDF.');
      }
    }

    if (result.unplaced.length > 0) {
      pdf.addPage('letter', 'landscape');
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(16);
      pdf.setTextColor(180, 0, 0);
      pdf.text(`Unplaced Parts (${result.unplaced.length})`, margin, margin);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(9);
      pdf.setTextColor(100);
      pdf.text(`Units: ${unitLabel}`, pageWidth - margin, margin, { align: 'right' });

      const tableCuts = result.unplaced
        .slice()
        .sort((a, b) => (b.l * b.w) - (a.l * a.w))
        .map((cut, index) => ({
          ...cut,
          x: 0,
          y: 0,
          pw: cut.w,
          ph: cut.l,
          rot: false,
          instanceKey: `${cut.id}-${index}`,
          partNumber: index + 1,
        })) as NumberedPlacedCut[];

      let start = 0;
      while (start < tableCuts.length) {
        if (start) {
          pdf.addPage('letter', 'landscape');
          pdf.text('Unplaced parts (continued)', margin, margin);
        }
        const next = renderSheetTable(tableCuts, start, margin, margin + 20, pageWidth - margin * 2, pageHeight - margin, 0);
        if (next <= start) throw new Error('A part label is too long for the PDF.');
        start = next;
      }
    }

    return pdf;
  }, [buildSheetContext, dim, fetchSheetPreviewData, project?.name, result, stats, stepFilenameMap, stepSessionMap, toProjectMm, unitLabel, units]);

  const downloadPDF = async () => {
    try {
      const pdf = await buildCutListPdf();
      pdf?.save(`${project?.name ?? 'cut-list'}.pdf`);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Could not create the PDF.');
    }
  };

  const downloadProjectBundle = async () => {
    if (!project) return;

    setExportingBundle(true);
    try {
      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();
      const safeProjectName = sanitizeFilenameSegment(project.name, 'project');
      const exportedStepFiles = [];

      for (const [index, stepFile] of stepFiles.entries()) {
        const safeStem = sanitizeFilenameSegment(
          stepFile.filename.replace(/\.(step|stp)$/i, ''),
          `step-file-${index + 1}`
        );
        const extension = stepFile.filename.match(/\.stp$/i) ? '.stp' : '.step';
        const fileName = `${index + 1}-${safeStem}${extension}`;

        try {
          const res = await fetch(`/api/v1/projects/${id}/step-files/${stepFile.id}/file`);
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          zip.file(`step-files/${fileName}`, await res.blob());
          exportedStepFiles.push({
            id: stepFile.id,
            fileName,
            filename: stepFile.filename,
            sortOrder: stepFile.sortOrder,
            selectedBodyIndex: stepFile.selectedBodyIndex,
            bodyState: stepFile.bodyState,
            exported: true,
          });
        } catch (error) {
          exportedStepFiles.push({
            id: stepFile.id,
            fileName,
            filename: stepFile.filename,
            sortOrder: stepFile.sortOrder,
            selectedBodyIndex: stepFile.selectedBodyIndex,
            bodyState: stepFile.bodyState,
            exported: false,
            error: error instanceof Error ? error.message : 'Failed to export STEP file',
          });
        }
      }

      const csvContent = buildCutListCsvContent();
      if (csvContent) {
        zip.file('exports/cut-list.csv', csvContent);
      }

      const svgContent = buildLayoutSvgContent();
      if (svgContent) {
        zip.file('exports/cut-layout.svg', svgContent);
      }

      const pdf = await buildCutListPdf();
      if (pdf) {
        zip.file('exports/cut-list.pdf', pdf.output('blob'));
      }

      const missingStepFiles = exportedStepFiles.filter((stepFile) => !stepFile.exported);
      if (missingStepFiles.length > 0) {
        zip.file(
          'exports/missing-step-files.txt',
          missingStepFiles
            .map((stepFile) => `${stepFile.id}: ${stepFile.fileName} — ${stepFile.error ?? 'Missing'}`)
            .join('\n')
        );
      }

      zip.file('project.json', JSON.stringify({
        format: 'kerfuffle-project-bundle',
        version: 2,
        exportedAt: new Date().toISOString(),
        sourceProjectId: project.id,
        project: {
          name: project.name,
          description: project.description,
          settings: {
            kerf,
            padding,
            units: 'in',
            groupMultipliers,
          },
          layout: {
            overrides,
            excludedKeys: [...excludedKeys],
          },
          stepActiveFileId: project.stepActiveFileId ?? null,
          stepFiles: exportedStepFiles.map((stepFile) => ({
            id: stepFile.id,
            fileName: stepFile.fileName,
            filename: stepFile.filename,
            sortOrder: stepFile.sortOrder,
            selectedBodyIndex: stepFile.selectedBodyIndex,
            bodyState: stepFile.bodyState,
            exported: stepFile.exported,
            error: stepFile.exported ? undefined : stepFile.error,
          })),
          stocks,
          cuts,
          optimization: result
            ? {
              stats,
              sheets: result.sheets.map((_sheet, index) => {
                const context = buildSheetContext(index);
                return context ? {
                  sheetIndex: index,
                  name: context.sheet.name,
                  width: context.sheet.w,
                  length: context.sheet.l,
                  cuts: context.numberedCuts.map((cut) => ({
                    partNumber: cut.partNumber,
                    label: cut.label,
                    x: cut.x,
                    y: cut.y,
                    width: cut.pw,
                    height: cut.ph,
                    rotated: cut.rot,
                    stepFileId: cut.stepFileId ?? null,
                    stepSessionId: cut.stepSessionId ?? null,
                    stepBodyIndex: cut.stepBodyIndex ?? null,
                    stepFaceIndex: cut.stepFaceIndex ?? null,
                  })),
                } : null;
              }).filter(Boolean),
              unplaced: result.unplaced,
            }
            : null,
        },
      }, null, 2));

      const bundleBlob = await zip.generateAsync({ type: 'blob' });
      const bundleUrl = URL.createObjectURL(bundleBlob);
      const a = document.createElement('a');
      a.href = bundleUrl;
      a.download = `${safeProjectName}-bundle.zip`;
      a.click();
      URL.revokeObjectURL(bundleUrl);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Could not export this project.');
    } finally {
      setExportingBundle(false);
    }
  };

  if (loading) {
    return (
      <div className="pt-6 px-6">
        <div className="animate-pulse space-y-4">
          <div className="h-8 bg-slate-200 rounded w-1/4"></div>
          <div className="h-64 bg-slate-200 rounded"></div>
        </div>
      </div>
    );
  }

  if (!project) return <div className="p-6" role="alert">{loadError}
    <button className="ml-3 underline" onClick={() => window.location.reload()}>Retry</button>
  </div>;

  const totalPartCount = countParts(effectiveCuts);
  const canOptimize = !inputError && cuts.length > 0 && stocks.length > 0;

  return (
    <div className="flex min-h-full flex-col bg-white xl:h-full xl:overflow-hidden">
      {/* Project workspace header */}
      <div className="shrink-0 border-b border-[var(--line)] bg-white px-3 py-2 lg:px-4">
        <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
          <div className="flex min-w-0 items-center gap-2">
            <Link
              href={`/projects/${id}`}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--muted)] hover:bg-black/[0.04] hover:text-[var(--ink)]"
              onClick={followProjectLink}
              aria-label="Back to parts"
            >
              ←
            </Link>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-sm font-semibold text-[var(--ink)]">{project.name}</h1>
                <span className="text-[11px] font-medium text-[var(--muted)]">
                  {saving ? 'Saving…' : isDirty ? 'Unsaved changes' : 'Saved'}
                </span>
              </div>
              <p className="text-[11px] text-[var(--muted)]">
                {totalPartCount} part{totalPartCount === 1 ? '' : 's'} · {stocks.length} stock type{stocks.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <UnitToggle value={units} onChange={setUnits} compact />
            <button
              onClick={downloadProjectBundle}
              disabled={exportingBundle || hasConflicts || busy || missingGeometry}
              className="rounded px-2 py-1.5 text-[11px] font-medium text-[var(--muted)] hover:bg-black/[0.04] hover:text-[var(--ink)] disabled:opacity-40"
            >
              {exportingBundle ? 'Exporting…' : 'Project bundle'}
            </button>
            <button
              onClick={() => void saveProject()}
              disabled={saving || !isDirty}
              className="rounded-md bg-[var(--ink)] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#2c3d35] disabled:cursor-not-allowed disabled:opacity-35"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>

      {(saveError || exportError || optimizerError || hasConflicts || missingGeometry || inputError) && (
        <div role="alert" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950">
          {saveError || exportError || optimizerError || inputError || (hasConflicts
            ? 'Export paused. Resolve the highlighted conflicts in sheet margin, kerf, material or thickness, or optimize again.'
            : 'Some STEP geometry is unavailable. Reopen this project to restore the files before exporting DXFs.')}
          {exportError && <button onClick={() => setExportError('')} className="ml-2 underline">Dismiss</button>}
        </div>
      )}
      <div className="flex flex-col xl:min-h-0 xl:flex-1 xl:flex-row">

      {/* ── LEFT PANEL ──────────────────────────────────────────────────────── */}
      <aside className="flex w-full flex-shrink-0 flex-col border-r border-[var(--line)] bg-white text-sm xl:w-[410px] xl:overflow-y-auto">

        {/* Settings */}
        <details className="group order-0 border-b border-[var(--line)]">
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 [&::-webkit-details-marker]:hidden">
            <div>
              <h2 className="text-xs font-semibold text-[var(--ink)]">Cut settings</h2>
              <p className="text-[11px] text-[var(--muted)]">{dim(kerf)} {unitLabel} kerf · {dim(padding)} {unitLabel} margin</p>
            </div>
            <svg className="h-3.5 w-3.5 text-[var(--muted)] transition-transform group-open:rotate-180" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </summary>
          <div className="space-y-2.5 border-t border-[var(--line)] bg-[#fcfcfa] px-4 py-3">
          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div>
              <label className="mb-1 block text-[var(--muted)]">Blade kerf</label>
              <div className="flex items-center gap-1">
                <LayoutDimensionInput
                  units={units} label="Blade kerf"
                  value={kerf}
                  onChange={setKerf}
                  className="w-20 rounded border border-[var(--line)] bg-white px-2 py-1 text-xs text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
                <span className="text-[11px] text-[var(--muted)]">{unitLabel}</span>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[var(--muted)]">Presets</label>
              <div className="flex gap-1 flex-wrap">
                {KERF_PRESETS.map((k) => (
                  <button
                    key={k.value}
                    onClick={() => setKerf(k.value)}
                    className={`rounded px-2 py-1 text-[11px] ${kerf === k.value ? 'bg-[var(--ink)] text-white' : 'border border-[var(--line)] text-[var(--muted)] hover:bg-black/[0.03]'}`}
                  >
                    {dim(k.value)}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div>
              <label className="mb-1 block text-[var(--muted)]">Sheet margin</label>
              <div className="flex items-center gap-1">
                <LayoutDimensionInput
                  units={units} label="Sheet margin"
                  value={padding}
                  onChange={setPadding}
                  className="w-20 rounded border border-[var(--line)] bg-white px-2 py-1 text-xs text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
                <span className="text-[11px] text-[var(--muted)]">{unitLabel}</span>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[var(--muted)]">Presets</label>
              <div className="flex gap-1 flex-wrap">
                {[{ label: 'None', value: 0 }, { label: '¼"', value: 0.25 }, { label: '½"', value: 0.5 }, { label: '1"', value: 1 }].map((p) => (
                  <button
                    key={p.value}
                    onClick={() => setPadding(p.value)}
                    className={`rounded px-2 py-1 text-[11px] ${padding === p.value ? 'bg-[var(--ink)] text-white' : 'border border-[var(--line)] text-[var(--muted)] hover:bg-black/[0.03]'}`}
                  >
                    {p.value === 0 ? 'None' : dim(p.value)}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="flex gap-4 pt-1 text-xs">
            <label className="flex cursor-pointer items-center gap-2 text-[var(--muted)]">
              <input type="checkbox" checked={showAdv} onChange={(e) => setShowAdv(e.target.checked)} className="h-3 w-3 accent-[var(--accent)]" />
              Show materials
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--muted)]">
              <input type="checkbox" checked={showLabels} onChange={(e) => setShowLabels(e.target.checked)} className="h-3 w-3 accent-[var(--accent)]" />
              Sheet labels
            </label>
          </div>
          </div>
        </details>

        {/* Stock */}
        <div className="order-1 space-y-2 border-b border-[var(--line)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold text-[var(--ink)]">Material &amp; stock</h2>
              <p className="text-[11px] text-[var(--muted)]">{stocks.length || 'No'} stock type{stocks.length === 1 ? '' : 's'}</p>
            </div>
            <div className="flex min-w-0 gap-1">
              <select aria-label="Add a stock preset"
                onChange={(e) => {
                  if (e.target.value) {
                    const p = STOCK_PRESETS.find((x) => x.name === e.target.value);
                    if (p) addStock(p);
                    e.target.value = '';
                  }
                }}
                className="min-w-0 rounded border border-[var(--line)] bg-white px-2 py-1 text-[11px] text-[var(--foreground)]"
                defaultValue=""
              >
                <option value="">Add preset…</option>
                {STOCK_PRESETS.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
              </select>
              <button onClick={() => addStock()} className="rounded px-1.5 py-1 text-[11px] font-medium text-[var(--accent-dark)] hover:bg-[var(--accent-soft)]">+ Custom</button>
            </div>
          </div>
          <div className="overflow-x-auto">
          <table className={`w-full table-fixed text-xs ${showAdv ? "min-w-[368px]" : "min-w-[276px]"}`}>
            <thead>
              <tr className="text-[var(--muted)]">
                <th className="text-left font-normal pb-1">Name</th>
                <th className="text-right font-normal pb-1 w-12">L</th>
                <th className="text-right font-normal pb-1 w-12">W</th>
                <th className="text-right font-normal pb-1 w-10">T</th>
                <th className="text-right font-normal pb-1 w-8">Qty</th>
                {showAdv && <th className="text-left font-normal pb-1 pl-1 w-16">Mat</th>}
                <th className="w-4"></th>
              </tr>
            </thead>
            <tbody>
              {stocks.map((s) => (
                <tr key={s.id} className="border-t border-[var(--line)]">
                  <td className="py-0.5">
                    <input aria-label="Stock name" value={s.name} onChange={(e) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, name: e.target.value } : x))} className="w-full bg-transparent py-1 outline-none text-[var(--foreground)]" />
                  </td>
                  <td className="py-0.5">
                    <LayoutDimensionInput units={units} label={`Length for ${s.name}`} value={s.l} onChange={(value) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, l: value } : x))} className="bg-transparent w-full text-right outline-none text-slate-700 text-xs" />
                  </td>
                  <td className="py-0.5">
                    <LayoutDimensionInput units={units} label={`Width for ${s.name}`} value={s.w} onChange={(value) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, w: value } : x))} className="bg-transparent w-full text-right outline-none text-slate-700 text-xs" />
                  </td>
                  <td className="py-0.5">
                    <LayoutDimensionInput units={units} label={`Thickness for ${s.name}`} value={s.t ?? 0} onChange={(value) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, t: value } : x))} className="bg-transparent w-full text-right outline-none text-slate-700 text-xs" />
                  </td>
                  <td className="py-0.5">
                    <input aria-label={`Quantity for ${s.name}`} type="number" step="1" min={1} value={s.qty ?? 1} onChange={(e) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, qty: parseInt(e.target.value) || 1 } : x))} className="bg-transparent w-full text-right outline-none text-slate-700 text-xs" />
                  </td>
                  {showAdv && (
                    <td className="py-0.5 pl-1">
                      <select aria-label={`Material for ${s.name}`} value={s.mat} onChange={(e) => setStocks(stocks.map((x) => x.id === s.id ? { ...x, mat: e.target.value } : x))} className="w-full bg-transparent outline-none text-slate-700">
                        {MATERIALS.map((m) => <option key={m}>{m}</option>)}
                      </select>
                    </td>
                  )}
                  <td className="py-0.5 text-right">
                    <button aria-label={`Remove ${s.name}`} onClick={() => removeStock(s.id)} className="text-slate-300 hover:text-red-500">×</button>
                  </td>
                </tr>
              ))}
              {stocks.length === 0 && (
                <tr><td colSpan={showAdv ? 7 : 6} className="py-5 text-center text-[var(--muted)]">Add a sheet to continue</td></tr>
              )}
            </tbody>
          </table>
          </div>
        </div>

        {/* Parts */}
        <details className="group order-2 border-b border-[var(--line)]">
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 [&::-webkit-details-marker]:hidden">
            <div>
              <h2 className="text-xs font-semibold text-[var(--ink)]">Parts to cut</h2>
              <p className="text-[11px] text-[var(--muted)]">{totalPartCount || 'No'} part{totalPartCount === 1 ? '' : 's'}</p>
            </div>
            <svg className="h-3.5 w-3.5 text-[var(--muted)] transition-transform group-open:rotate-180" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </summary>
          <div className="space-y-2 border-t border-[var(--line)] px-4 py-2.5">
            <div className="flex justify-end gap-1">
              <Link
                onClick={followProjectLink}
                href={`/projects/${id}/step`}
                className="rounded px-2 py-1 text-[11px] font-medium text-[var(--accent-dark)] hover:bg-[var(--accent-soft)]"
              >
                Import STEP
              </Link>
              <button
                onClick={() => setCuts([
                  ...cuts,
                  {
                    id: Date.now(),
                    dbId: createId(),
                    label: `Part ${cuts.length + 1}`,
                    l: 24,
                    w: 12,
                    t: 0,
                    qty: 1,
                    mat: '',
                  },
                ])}
                className="rounded px-2 py-1 text-[11px] font-medium text-[var(--foreground)] hover:bg-black/[0.04]"
              >
                + Manual
              </button>
            </div>
            <CutList
              cuts={cuts}
              dim={dim} units={units}
              onChange={setCuts}
              onRemove={removeCut}
              onDownloadDxf={downloadPartDxf}
              groupMultipliers={groupMultipliers}
              onMultiplierChange={(group, mult) =>
                setGroupMultipliers((prev) => ({ ...prev, [group]: mult }))
              }
            />
          </div>
        </details>

        {/* Optimize */}
        <div className="order-4 border-b border-[var(--line)] bg-white px-4 py-3 xl:sticky xl:bottom-0">
          <button
            onClick={() => busy ? cancel() : handleOptimize(false)}
            disabled={!canOptimize && !busy}
            className="flex w-full items-center gap-2 rounded-md bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white hover:bg-[var(--accent-dark)] disabled:cursor-not-allowed disabled:opacity-35"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M4 5h7v6H4zM13 5h7v3h-7zM13 10h7v9h-7zM4 13h7v6H4z" strokeLinejoin="round" />
            </svg>
            {busy ? 'Cancel optimization' : result ? 'Optimize again' : 'Create cut layout'}
            <span className="ml-auto">→</span>
          </button>
          {stats && (
            <div className="mt-2 text-center text-xs text-[var(--muted)]">
              {stats.sheets} sheet{stats.sheets !== 1 ? 's' : ''} · <b className="font-semibold text-[var(--foreground)]">{stats.waste}% waste</b>
              {stats.unplaced > 0 && <span className="text-red-500"> · {stats.unplaced} unplaced</span>}
            </div>
          )}
          {!canOptimize && !inputError && (
            <p className="mt-2 text-center text-[11px] text-[var(--muted)]">Add at least one part and one stock sheet.</p>
          )}
        </div>

        {/* Results table */}
        {result && result.sheets.length > 0 && (
          <div className="order-5 space-y-2 border-b border-[var(--line)] bg-white px-4 py-3">
            <div className="flex justify-between items-center">
              <div>
                <h2 className="text-xs font-semibold text-[var(--ink)]">Shop output</h2>
                <p className="mt-0.5 text-[11px] text-[var(--muted)]">Print plans or export geometry for CAM.</p>
              </div>
              <span className="text-[11px] font-medium text-[var(--muted)]">{result.sheets.reduce((acc, s) => acc + s.cuts.length, 0)} cuts</span>
            </div>
            <details className="group border-y border-[var(--line)]">
              <summary className="flex cursor-pointer list-none items-center justify-between py-2 text-xs font-medium text-[var(--foreground)] [&::-webkit-details-marker]:hidden">
                Sheet-by-sheet cut list
                <span className="text-[var(--muted)] transition-transform group-open:rotate-180">⌄</span>
              </summary>
              <div className="space-y-3 border-t border-[var(--line)] py-2.5">
              {result.sheets.map((sheet, i) => {
                const context = buildSheetContext(i);
                const canExportSheet = Boolean(context?.payload);
                return (
                  <div key={i}>
                    <div className="mb-1 flex items-center justify-between text-xs text-[var(--muted)]">
                      <span className="font-semibold text-[var(--foreground)]">Sheet {i + 1}: {sheet.name}</span>
                      {canExportSheet && (
                        <div className="flex gap-1">
                          <button
                            onClick={() => previewSheetDxf(i)}
                            disabled={sheetPreviewLoading}
                            className="text-xs px-1.5 py-0.5 border border-slate-200 rounded hover:bg-slate-50 text-slate-500 disabled:opacity-40"
                          >
                            {sheetPreviewLoading ? 'Loading…' : 'Preview'}
                          </button>
                          <button
                            onClick={() => downloadSheetDxf(i)}
                            disabled={exportingSheetDxfs}
                            className="text-xs px-1.5 py-0.5 border border-slate-200 rounded hover:bg-slate-50 text-slate-500 disabled:opacity-40"
                          >
                            ↓ DXF
                          </button>
                          <button
                            onClick={() => downloadSheetDxf(i, 'vcarve')}
                            disabled={exportingVcarveDxfs}
                            className="text-xs px-1.5 py-0.5 border border-amber-200 rounded hover:bg-amber-50 text-amber-700 disabled:opacity-40"
                          >
                            ↓ VCarve
                          </button>
                        </div>
                      )}
                    </div>
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-slate-400">
                          <th className="text-left font-normal pb-0.5 w-6">#</th>
                          <th className="text-left font-normal pb-0.5">Part</th>
                          <th className="text-right font-normal pb-0.5 w-16">L</th>
                          <th className="text-right font-normal pb-0.5 w-16">W</th>
                        </tr>
                      </thead>
                      <tbody>
                        {context?.numberedCuts
                          .map((c, origIdx) => ({ ...c, origIdx }))
                          .sort((a, b) => (b.pw * b.ph) - (a.pw * a.ph))
                          .map((c, j) => {
                            const l = Math.max(c.pw, c.ph);
                            const w = Math.min(c.pw, c.ph);
                            const isHovered = hoveredPart?.sheetIndex === i && hoveredPart?.cutIndex === c.origIdx;
                            return (
                              <tr
                                key={j}
                                className={`border-t border-slate-100 cursor-pointer transition-colors ${isHovered ? 'bg-slate-100' : 'hover:bg-slate-50'}`}
                                onMouseEnter={() => setHoveredPart({ sheetIndex: i, cutIndex: c.origIdx })}
                                onMouseLeave={() => setHoveredPart(null)}
                              >
                                <td className="py-0.5 text-slate-400">{j + 1}</td>
                                <td className={`py-0.5 ${isHovered ? 'text-slate-800' : 'text-slate-600'}`}>{c.label}</td>
                                <td className={`py-0.5 text-right ${isHovered ? 'text-slate-700' : 'text-slate-400'}`}>{dim(l)}</td>
                                <td className={`py-0.5 text-right ${isHovered ? 'text-slate-700' : 'text-slate-400'}`}>{dim(w)}</td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                );
              })}
              </div>

            {result.unplaced.length > 0 && (
              <div className="border-t border-[var(--line)] p-3">
                <div className="text-xs text-red-500 mb-0.5">Unplaced ({result.unplaced.length})</div>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-slate-400">
                      <th className="text-left font-normal pb-0.5">Part</th>
                      <th className="text-right font-normal pb-0.5 w-16">L</th>
                      <th className="text-right font-normal pb-0.5 w-16">W</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.unplaced.map((p, j) => (
                      <tr key={j} className="border-t border-slate-100">
                        <td className="py-0.5 text-red-500">{p.label}</td>
                        <td className="py-0.5 text-right text-slate-400">{dim(Math.max(p.l, p.w))}</td>
                        <td className="py-0.5 text-right text-slate-400">{dim(Math.min(p.l, p.w))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            </details>

            <fieldset disabled={hasConflicts || busy} className="grid grid-cols-3 gap-1 disabled:opacity-40">
              <button disabled={missingGeometry} onClick={downloadPDF} className="rounded border border-[var(--line)] px-2 py-1.5 text-[11px] font-medium text-[var(--foreground)] hover:bg-black/[0.03]">PDF</button>
              <button onClick={downloadCutListCSV} className="rounded border border-[var(--line)] px-2 py-1.5 text-[11px] font-medium text-[var(--foreground)] hover:bg-black/[0.03]">CSV</button>
              <button onClick={downloadLayoutSVG} className="rounded border border-[var(--line)] px-2 py-1.5 text-[11px] font-medium text-[var(--foreground)] hover:bg-black/[0.03]">SVG</button>
              <button
                onClick={() => downloadAllSheetDxfs()}
                disabled={exportingSheetDxfs || missingGeometry || exportableSheetIndices.length === 0}
                className="col-span-3 rounded border border-[var(--line)] px-2 py-1.5 text-[11px] font-medium text-[var(--foreground)] hover:bg-black/[0.03] disabled:opacity-40"
              >
                {exportingSheetDxfs ? 'Preparing DXFs…' : 'Download all sheet DXFs'}
              </button>
              <button
                onClick={() => downloadAllSheetDxfs('vcarve')}
                disabled={exportingVcarveDxfs || missingGeometry || exportableSheetIndices.length === 0}
                className="col-span-3 rounded border border-amber-200 px-2 py-1.5 text-[11px] font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-40"
              >
                {exportingVcarveDxfs ? 'Preparing VCarve DXFs…' : 'Download VCarve DXFs'}
              </button>
            </fieldset>
          </div>
        )}
      </aside>

      {/* ── RIGHT PANEL — Interactive Layout Editor ──────────────────────────── */}
      <section className="min-h-[520px] min-w-0 flex-1 overflow-auto bg-[#f3f3f0] xl:min-h-0 xl:p-3">
        {busy ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3" role="status">
            <p className="text-sm font-medium">Arranging {totalPartCount} parts…</p>
            <button className="app-button-secondary" onClick={cancel}>Cancel</button>
          </div>
        ) : !result ? (
          <div className="flex h-full min-h-[480px] items-center justify-center">
            <div className="max-w-sm px-6 text-center">
              <div className="mx-auto mb-3 flex h-9 w-9 items-center justify-center text-[var(--muted)]">
                <svg className="h-7 w-7" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.3">
                  <rect x="4" y="5" width="24" height="22" rx="2" />
                  <path d="M8 9h8v6H8zM19 9h5v10h-5zM8 18h8v5H8zM19 22h5" strokeLinejoin="round" />
                </svg>
              </div>
              <h2 className="text-lg font-medium text-[var(--ink)]">Ready for a layout</h2>
              <p className="mx-auto mt-2 max-w-xs text-sm leading-5 text-[var(--muted)]">
                Add the parts you need and the stock you have. Kerf will arrange everything here with blade width and margins accounted for.
              </p>
            </div>
          </div>
        ) : result.sheets.length === 0 && excludedCuts.length === 0 ? (
          <div className="flex h-full min-h-[480px] items-center justify-center">
            <div className="max-w-sm px-6 text-center">
              <div className="mb-2 text-sm text-red-600">Couldn&apos;t place these parts</div>
              <p className="text-sm leading-5 text-[var(--muted)]">Check the stock dimensions or add a larger sheet, then optimize again.</p>
            </div>
          </div>
        ) : (
          <LayoutEditor
            units={units}
            kerf={kerf}
            margin={padding}
            result={result}
            overrides={overrides}
            selectedKeys={selectedKeys}
            excludedCuts={excludedCuts}
            canUndo={canUndo}
            canRedo={canRedo}
            showLabels={showLabels}
            gridSize={gridSize}
            dispatch={layoutDispatch}
            onExcludeKeys={excludeKeysFromOptimization}
            onRestoreExcludedKey={(key) => restoreExcludedKeys([key])}
            onRestoreAllExcluded={restoreAllExcluded}
            onReoptimize={() => handleOptimize(true)}
            onReoptimizeAll={() => handleOptimize(false)}
          />
        )}
      </section>
      </div>

      {/* Sheet DXF Preview Modal */}
      {sheetPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setSheetPreview(null)}>
          <div
            className="bg-white rounded-lg shadow-xl w-[90vw] h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 shrink-0">
              <h2 className="text-sm font-semibold text-slate-700">Sheet DXF Preview</h2>
              <button
                onClick={() => setSheetPreview(null)}
                className="text-slate-400 hover:text-slate-700 text-lg leading-none px-1"
              >
                &times;
              </button>
            </div>
            <div className="flex-1 min-h-0">
              <SheetDxfPreview data={sheetPreview} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
