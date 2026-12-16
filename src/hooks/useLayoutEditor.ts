'use client';

import { useReducer, useEffect, useCallback } from 'react';
import type { ManualOverrides, ManualOverride, PartInstanceKey, OptimizationResult, Sheet } from '@/types';

type PlacementChange = 'pin' | 'unpin' | 'rotate' | 'reset';
type Patches = Record<PartInstanceKey, ManualOverride | null>;

export type LayoutAction =
  | { type: 'EDIT'; patches: Patches }
  | { type: 'SELECT'; keys: PartInstanceKey[]; additive: boolean }
  | { type: 'DESELECT_ALL' }
  | { type: 'UNDO' }
  | { type: 'REDO' }
  | { type: 'LOAD'; overrides: ManualOverrides }
  | { type: 'RESET' }
  | { type: 'RECONCILE'; sheets: Sheet[] };

export interface LayoutEditorState {
  overrides: ManualOverrides;
  selectedKeys: Set<PartInstanceKey>;
  undoStack: ManualOverrides[];
  redoStack: ManualOverrides[];
}

const MAX_UNDO = 50;

export const initialState: LayoutEditorState = {
  overrides: {},
  selectedKeys: new Set(),
  undoStack: [],
  redoStack: [],
};

// Toolbar and keyboard edits share one snapshot, including multi-selection.
// A null patch returns just that part to the optimizer's original placement.
export function placementChanges(
  mode: PlacementChange,
  keys: Set<PartInstanceKey>,
  sheets: Sheet[],
  overrides: ManualOverrides,
): LayoutAction {
  const patches: Patches = {};
  sheets.forEach((sheet, sheetIndex) => {
    for (const cut of sheet.cuts) {
      const key = cut.instanceKey;
      if (!keys.has(key)) continue;
      const ov = overrides[key];
      if (mode === 'reset') {
        if (ov) patches[key] = null;
      } else if (mode === 'unpin') {
        if (ov?.pinned) patches[key] = { pinned: false, sheetIndex: ov.sheetIndex ?? sheetIndex };
      } else if (mode === 'rotate' || !ov?.pinned) {
        const rot = ov?.rot ?? cut.rot;
        patches[key] = {
          pinned: true,
          sheetIndex: ov?.sheetIndex ?? sheetIndex,
          x: ov?.x ?? cut.x,
          y: ov?.y ?? cut.y,
          rot: mode === 'rotate' ? !rot : rot,
        };
      }
    }
  });
  return { type: 'EDIT', patches };
}

export function layoutReducer(state: LayoutEditorState, action: LayoutAction): LayoutEditorState {
  switch (action.type) {
    case 'EDIT': {
      const entries = Object.entries(action.patches);
      if (!entries.length) return state;
      const overrides = { ...state.overrides };
      for (const [key, patch] of entries) {
        if (patch) overrides[key] = patch;
        else delete overrides[key];
      }
      return {
        ...state, overrides,
        undoStack: [state.overrides, ...state.undoStack].slice(0, MAX_UNDO),
        redoStack: [],
      };
    }
    case 'SELECT': {
      if (!action.additive) return { ...state, selectedKeys: new Set(action.keys) };
      const selectedKeys = new Set(state.selectedKeys);
      for (const key of action.keys) {
        if (selectedKeys.has(key)) selectedKeys.delete(key);
        else selectedKeys.add(key);
      }
      return { ...state, selectedKeys };
    }
    case 'DESELECT_ALL':
      return { ...state, selectedKeys: new Set() };
    case 'UNDO':
    case 'REDO': {
      const from = action.type === 'UNDO' ? 'undoStack' : 'redoStack';
      const to = action.type === 'UNDO' ? 'redoStack' : 'undoStack';
      const [overrides, ...rest] = state[from];
      if (!overrides) return state;
      return {
        ...state, overrides, [from]: rest,
        [to]: [state.overrides, ...state[to]].slice(0, MAX_UNDO),
      };
    }
    case 'LOAD':
      return { ...initialState, overrides: action.overrides };
    case 'RESET':
      return initialState;
    case 'RECONCILE': {
      // Coordinates and sheet indexes in undo history refer to the previous
      // solver result. Replaying them on a new result can hide parts entirely.
      const placed = new Set(action.sheets.flatMap(sheet => sheet.cuts.map(cut => cut.instanceKey)));
      const entries = Object.entries(state.overrides);
      const kept = entries.filter(([key, ov]) =>
        placed.has(key) && (ov.sheetIndex === undefined || !!action.sheets[ov.sheetIndex]));
      return {
        ...initialState,
        overrides: kept.length === entries.length ? state.overrides : Object.fromEntries(kept),
        selectedKeys: new Set([...state.selectedKeys].filter(key => placed.has(key))),
      };
    }
  }
}

export function useLayoutEditor(
  projectId: string,
  result: OptimizationResult | null,
  initialOverrides?: ManualOverrides | null
) {
  const [state, dispatch] = useReducer(layoutReducer, initialState);

  useEffect(() => {
    if (!projectId || initialOverrides === undefined) return;
    dispatch({ type: 'LOAD', overrides: initialOverrides ?? {} });
  }, [initialOverrides, projectId]);

  useEffect(() => {
    if (result) dispatch({ type: 'RECONCILE', sheets: result.sheets });
    else dispatch({ type: 'DESELECT_ALL' });
  }, [result]);

  const change = useCallback((mode: PlacementChange, sheets: Sheet[]) => {
    if (state.selectedKeys.size) {
      dispatch(placementChanges(mode, state.selectedKeys, sheets, state.overrides));
    }
  }, [state.selectedKeys, state.overrides]);

  return {
    hydrated: initialOverrides !== undefined,
    overrides: state.overrides,
    selectedKeys: state.selectedKeys,
    canUndo: state.undoStack.length > 0,
    canRedo: state.redoStack.length > 0,
    dispatch,
    rotateSelected: (sheets: Sheet[]) => change('rotate', sheets),
    pinSelected: (sheets: Sheet[]) => change('pin', sheets),
    unpinSelected: () => change('unpin', result?.sheets ?? []),
  };
}
