import type { Cut, OptimizationResult, Sheet, Stock } from '@/types';
import { stockCompatible } from '@/lib/layout-utils';
import { MAX_LAYOUT_PARTS } from '@/lib/constants';

type Instance = Cut & { instanceKey: string };

export function countParts(cuts: Cut[]) {
  return cuts.reduce((sum, c) => sum + c.qty, 0);
}

export function checkInputs(stocks: Stock[], cuts: Cut[]) {
  if (countParts(cuts) > MAX_LAYOUT_PARTS)
    return `Reduce the quantities or assembly multipliers to ${MAX_LAYOUT_PARTS} pieces per layout.`;
  for (const row of [...stocks, ...cuts]) {
    if (![row.l, row.w].every(n => Number.isFinite(n) && n > 0) || !Number.isFinite(row.t) || row.t < 0)
      return 'Length and width must be positive. Thickness cannot be negative.';
    if (!Number.isSafeInteger(row.qty) || row.qty < 1 || row.qty > 2147483647)
      return 'Use positive whole numbers for quantities.';
  }
  return '';
}

// Store the base placement separately from the user's manual overrides. Replaying
// a time-bounded search is not a reliable way to restore sheet assignments.
export function savePlan(result: OptimizationResult) {
  return result.sheets.map(({ name, w, l, t, mat, cuts }) => ({
    name, w, l, t, mat,
    cuts: cuts.map(({ instanceKey, x, y, rot }) => ({ instanceKey, x, y, rot })),
  }));
}
export type SavedPlan = ReturnType<typeof savePlan>;

export function restorePlan(saved: SavedPlan | undefined, stocks: Stock[], cuts: Instance[]): OptimizationResult | null {
  if (!Array.isArray(saved)) return null;
  const supply = stocks.map(stock => ({ ...stock }));
  const remaining = new Map(cuts.map(c => [c.instanceKey, c]));
  const sheets: Sheet[] = [];
  for (const row of saved) {
    if (!row || !Array.isArray(row.cuts)) return null;
    const { name, w, l, mat, t } = row;
    const stock = supply.find(s => s.qty && s.name === name && (!s.mat || s.mat === mat) &&
      Math.abs(s.w - w) < 1e-6 && Math.abs(s.l - l) < 1e-6 && (!s.t || Math.abs(s.t - t) < 0.001));
    if (!stock) return null;
    stock.qty--;
    const sheet: Sheet = { name, w: stock.w, l: stock.l, mat, t, cuts: [], rects: [] };
    for (const placement of row.cuts) {
      if (!placement) return null;
      const { instanceKey, x, y, rot } = placement;
      const cut = remaining.get(instanceKey);
      if (!cut || !stockCompatible(sheet, cut) || !Number.isFinite(x) || !Number.isFinite(y) || typeof rot !== 'boolean')
        return null;
      sheet.cuts.push({ ...cut, x, y, rot, pw: rot ? cut.l : cut.w, ph: rot ? cut.w : cut.l });
      remaining.delete(instanceKey);
    }
    sheets.push(sheet);
  }
  return { sheets, unplaced: [...remaining.values()] };
}
