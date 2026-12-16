import { CUT_COLORS } from '@/lib/constants';
import { svgText } from '@/lib/export-text';
import type { Sheet, UnitSystem } from '@/types';
import { layoutDimension } from './units';

export function format(inches: number, units: UnitSystem): string {
  if (!Number.isFinite(inches)) return '';
  return String(Number(layoutDimension(inches, 'in', units).toFixed(units === 'mm' ? 3 : 5)));
}

export function sheetTitle(sheet: Sheet, index: number, units: UnitSystem) {
  return 'Sheet ' + (index + 1) + ' · ' + sheet.name + ' · ' + format(sheet.w, units) + ' × ' + format(sheet.l, units) + ' ' + units;
}

export function layoutSvg(sheets: Sheet[], units: UnitSystem) {
  if (!sheets.length) return null;
  const maxDimension = Math.max(...sheets.map(s => Math.max(s.w, s.l)));
  const scale = 720 / maxDimension;
  const height = sheets.reduce((sum, s) => sum + s.l * scale + 100, 40);
  const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="820" height="' + height + '" font-family="sans-serif">'];
  let offset = 0;
  sheets.forEach((sheet, index) => {
    svg.push('<g transform="translate(60 ' + (offset + 80) + ')">',
      '<text y="-40" font-size="16">' + svgText(sheetTitle(sheet, index, units)) + '</text>');
    const tick = Math.max(units === 'mm' ? 250 / 25.4 : 12, maxDimension / 12);
    for (let n = 0; n * tick <= sheet.w && n <= 12; ++n) {
      const x = n * tick * scale;
      svg.push('<path stroke="#888" d="M' + x + ' -7v7"/><text text-anchor="middle" x="' + x +
        '" y="-12" font-size="11">' + format(n * tick, units) + '</text>');
    }
    for (let n = 0; n * tick <= sheet.l && n <= 12; ++n) {
      const y = n * tick * scale;
      svg.push('<path stroke="#888" d="M-7 ' + y + 'h7"/><text text-anchor="end" x="-12" y="' +
        (y + 4) + '" font-size="11">' + format(n * tick, units) + '</text>');
    }
    svg.push('<rect width="' + sheet.w * scale + '" height="' + sheet.l * scale + '" fill="#fafafa" stroke="#333"/>');
    sheet.cuts.forEach((c, i) => {
      const width = c.pw * scale;
      const height = c.ph * scale;
      const label = (i + 1) + '. ' + c.label + ' · ' + format(c.l, units) + ' × ' + format(c.w, units) + (c.rot ? ' (R)' : '');
      const vertical = height > width * 1.5;
      const along = vertical ? height : width;
      const across = vertical ? width : height;
      const shown = Math.min(15, along / label.length * 1.4, across / 2) < 8 ? String(i + 1) : label;
      svg.push('<g transform="translate(' + (c.x * scale) + ' ' + (c.y * scale) + ')">',
        '<title>' + svgText(label) + '</title><rect width="' + width + '" height="' + height +
          '" fill="' + CUT_COLORS[i % CUT_COLORS.length] + '" fill-opacity=".48" stroke="#333"/>',
        '<text transform="translate(' + (width / 2) + ' ' + (height / 2) + ') rotate(' + (vertical ? -90 : 0) +
          ')" dominant-baseline="central" text-anchor="middle" font-size="' +
          Math.min(15, along / shown.length * 1.4, across / 2) + '">' + svgText(shown) + '</text></g>');
    });
    svg.push('</g>');
    offset += sheet.l * scale + 100;
  });
  return svg.join('') + '</svg>';
}
