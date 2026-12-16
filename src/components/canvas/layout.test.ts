import assert from 'node:assert/strict';
import test from 'node:test';
import { initialState, layoutReducer, placementChanges } from '@/hooks/useLayoutEditor';
import { buildMergedSheet, findConflicts } from '@/lib/layout-utils';
import type { PlacedCut, Sheet } from '@/types';
import { dropPosition, fitScale, size } from './geometry';

const part: PlacedCut = {
  id: 1, instanceKey: 'shelf-0', label: 'Shelf', qty: 1, mat: 'Plywood',
  l: 12, w: 24, t: 0.75, pw: 24, ph: 12, x: 0.5, y: 0.5, rot: false,
};
const sheet: Sheet = {
  name: 'Board', mat: 'Plywood', w: 48, l: 96, t: 0.75, rects: [],
  cuts: [part, { ...part, instanceKey: 'shelf-1', y: 13 }],
};

test('canvas dimensions respect the active units and avoid conversion artifacts', () => {
  assert.equal(size(1220 / 25.4, 2440 / 25.4, 'mm'), '1220 × 2440 mm');
  assert.equal(size(1 / 3, 4.125, 'in'), '0.33333 × 4.125 in');
  const scale = fitScale([sheet, sheet, sheet], 772, 590);
  assert.ok(3 * sheet.w * scale + 32 <= 772);
  assert.ok(sheet.l * scale <= 590);
});

test('drops clamp to the usable sheet area, snap from the margin and reject incompatible stock', () => {
  assert.deepEqual(dropPosition(sheet, part, -2, 1e3, 0.5, 0.125), { x: 0.5, y: 83.5 });
  assert.deepEqual(dropPosition(sheet, part, 2.02, 1.66, 0.3, 0.25), { x: 2.05, y: 1.55 });
  for (const changes of [{ mat: 'MDF' }, { t: 0.25 }, { w: 24 }])
    assert.equal(dropPosition({ ...sheet, ...changes }, part, 0, 0, 0.5, 0.125), null);
});

test('batch rotation pins effective placements and creates exactly one undo step', () => {
  const keys = new Set(sheet.cuts.map(c => c.instanceKey));
  const start = { ...initialState, overrides: { 'shelf-0': { x: 5, y: 6, rot: true, pinned: true, sheetIndex: 0 } } };
  const rotated = layoutReducer(start, placementChanges('rotate', keys, [sheet], start.overrides));
  assert.equal(rotated.undoStack.length, 1);
  assert.deepEqual(rotated.overrides['shelf-0'], { x: 5, y: 6, rot: false, pinned: true, sheetIndex: 0 });
  assert.equal(rotated.overrides['shelf-1'].rot, true);
  const undone = layoutReducer(rotated, { type: 'UNDO' });
  assert.deepEqual(undone.overrides, start.overrides);
  assert.deepEqual(layoutReducer(undone, { type: 'REDO' }).overrides, rotated.overrides);
});

test('sheet changes discard stale placement history and invalid sheet references', () => {
  const selected = layoutReducer(initialState, { type: 'SELECT', keys: ['gone', 'shelf-0'], additive: false });
  const edited = layoutReducer(selected, { type: 'EDIT', patches: {
    'shelf-0': { pinned: false, sheetIndex: 1 }, gone: { pinned: false, sheetIndex: 0 },
  } });
  const next = layoutReducer(edited, { type: 'RECONCILE', sheets: [sheet] });
  assert.deepEqual(next.selectedKeys, new Set(['shelf-0']));
  assert.deepEqual(next.overrides, {});
  assert.equal(next.undoStack.length, 0);
  assert.equal(buildMergedSheet(sheet, 0, next.overrides, [sheet]).length, 2);
});

test('manual placement checks blade clearance and margins together', () => {
  const moved = buildMergedSheet(sheet, 0, { 'shelf-1': { y: 12.55, pinned: true } }, [sheet]);
  assert.equal(findConflicts(moved, sheet, 0, 0.5).size, 0);
  assert.equal(findConflicts(moved, sheet, 0.125, 0.5).size, 2);
  assert.equal(findConflicts(moved, sheet, 0, 0.6).size, 2);
});
