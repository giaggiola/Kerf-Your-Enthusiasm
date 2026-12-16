import test from 'node:test';
import assert from 'node:assert/strict';
import { expandCutsWithKeys } from '@/lib/instance-key';
import { optimizeCutsBest } from '@/lib/cut-optimizer';
import { buildMergedSheet, findConflicts, remapConstraints } from '@/lib/layout-utils';
import { csvCell, svgText } from '@/lib/export-text';
import { layoutSvg, format } from './layout-svg';
import { checkInputs, restorePlan, savePlan } from './plan';

const stock = { id: 0, w: 20, l: 30, t: 1, mat: 'MDF', qty: 1, name: 'Stock' };
const cuts = [{ ...stock, label: 'Shelf', id: 2, w: 8, l: 28, qty: 3 }];
const parts = expandCutsWithKeys(cuts);
const plan = optimizeCutsBest([stock], parts, 0.125, 0, [], [], 1);
const sheet = plan.sheets[0];

test('base positions survive storage, unplaced parts and renamed parts keep identity', () => {
  const saved = JSON.parse(JSON.stringify(savePlan(plan)));
  const restored = restorePlan(saved, [stock], parts.map(p => ({ ...p, label: 'Renamed' })))!;
  assert.deepEqual(savePlan(restored), saved);
  assert.equal(restored.unplaced.length, 1);
  assert.equal(restored.sheets[0].cuts[0].label, 'Renamed');
  assert.equal(restorePlan(saved, [{ ...stock, qty: 0 }], parts), null);
  saved[0].cuts.push(saved[0].cuts[0]);
  assert.equal(restorePlan(saved, [stock], parts), null);
});

test('manual placements respect kerf, stock compatibility and margins', () => {
  const [a, b] = sheet.cuts;
  assert.equal(findConflicts(sheet.cuts, sheet, 0.125, 1).size, 0);
  assert.equal(findConflicts([a, { ...b, x: a.x + a.pw }], sheet, 0.125, 1).size, 2);
  assert.equal(findConflicts([{ ...a, x: 0.99 }], sheet, 0.125, 1).size, 1);
  assert.equal(findConflicts([{ ...a, mat: 'Oak' }], sheet).size, 1);
  assert.equal(findConflicts([{ ...a, t: 2 }], sheet).size, 1);
  assert.equal(findConflicts([a, { ...b, mat: 'Oak' }], { ...sheet, mat: '' }).size, 2);
  assert.equal(findConflicts([a, { ...b, t: 0.5 }], { ...sheet, t: 0 }).size, 2);
  const overrides = remapConstraints(plan, {
    [a.instanceKey]: { pinned: true, x: 5, sheetIndex: 3, rot: true },
    [b.instanceKey]: { pinned: false, sheetIndex: 1, rot: true },
    deleted: { pinned: true, x: 5, sheetIndex: 0 },
  });
  assert.deepEqual(overrides[b.instanceKey], { pinned: false, sheetIndex: 0 });
  assert.equal(overrides.deleted, undefined);
  assert.deepEqual(buildMergedSheet(sheet, 0, overrides, plan.sheets), sheet.cuts);
});

test('invalid geometry and oversized expansion are blocked before packing', () => {
  assert.equal(checkInputs([stock], cuts), '');
  assert.match(checkInputs([stock], [{ ...cuts[0], qty: 5001 }]), /5000/);
  assert.match(checkInputs([{ ...stock, w: 0 }], cuts), /positive/);
  assert.match(checkInputs([stock], [{ ...cuts[0], qty: 2.1 }]), /whole/);
});

test('shop exports quote and escape labels without changing normal dimensions', () => {
  assert.equal(csvCell('Left, 2"'), '"Left, 2"""');
  assert.equal(csvCell('=Shelf'), "'=Shelf");
  assert.equal(csvCell(2.54), '2.54');
  assert.equal(svgText('<A & B>'), '&lt;A &amp; B&gt;');
});

test('scaled SVG keeps metric dimensions, including fractional millimetres, and escapes names', () => {
  const svg = layoutSvg([{ ...sheet, name: 'Birch & oak',
    cuts: [{ ...sheet.cuts[0], label: '<end>' }] }], 'mm')!;
  assert.match(svg, /Birch &amp; oak · 508 × 762 mm/);
  assert.match(svg, /&lt;end&gt; · 711.2 × 203.2/);
  assert.equal(format(0.125, 'mm'), '3.175');
  assert.equal(layoutSvg([], 'mm'), null);
});
