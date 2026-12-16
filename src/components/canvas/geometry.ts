import { layoutDimension } from '@/features/cut-planning/domain/units';
import { snapToGrid, stockCompatible } from '@/lib/layout-utils';
import type { PlacedCut, Sheet, UnitSystem } from '@/types';

export function dim(inches: number, units: UnitSystem): string {
  return String(Number(layoutDimension(inches, 'in', units).toFixed(units === 'mm' ? 3 : 5)));
}

export const size = (w: number, h: number, units: UnitSystem) =>
  `${dim(w, units)} × ${dim(h, units)} ${units}`;

export function dropPosition(
  sheet: Sheet,
  part: PlacedCut,
  x: number,
  y: number,
  margin: number,
  grid: number,
) {
  const right = sheet.w - margin - part.pw;
  const bottom = sheet.l - margin - part.ph;
  if (right < margin - 1e-7 || bottom < margin - 1e-7 || !stockCompatible(sheet, part)) {
    return null;
  }
  const clamp = (v: number, max: number) =>
    Math.max(margin, Math.min(max, margin + snapToGrid(v - margin, grid)));
  return { x: clamp(x, right), y: clamp(y, bottom) };
}

// Limit the default zoom by available width and viewport height. All sheets
// share a scale so offcuts remain comparable to full sheets.
export function fitScale(sheets: Sheet[], width: number, height: number) {
  if (!sheets.length) return 1;
  const maxW = Math.max(...sheets.map(sheet => sheet.w));
  const maxL = Math.max(...sheets.map(sheet => sheet.l));
  const minimum = Math.max(205, Math.min(360, 400 * maxW / maxL));
  const columns = Math.max(1, Math.min(sheets.length, Math.floor((width + 16) / (minimum + 16))));
  return Math.min((width - (columns - 1) * 16) / columns / maxW, height / maxL);
}
