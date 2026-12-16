import type { FractionState } from '@/types';

/** Round to the nearest 1/32, then reduce and carry into the whole part. */
export function toFraction(d: number): string {
  if (!Number.isFinite(d)) return '—';
  const ticks = Math.round(Math.abs(d) * 32);
  if (ticks === 0) return '0';
  const sign = d < 0 ? '-' : '';
  const whole = Math.floor(ticks / 32);
  let numerator = ticks % 32;
  if (!numerator) return sign + whole;
  let denominator = 32;
  while (numerator % 2 === 0) {
    numerator /= 2;
    denominator /= 2;
  }
  return `${sign}${whole ? whole + ' ' : ''}${numerator}/${denominator}`;
}

/** A leading minus applies to the whole mixed number, e.g. -1 1/2. */
function mixedNumber(whole: number, numerator: number, denominator: number) {
  if (![whole, numerator, denominator].every(Number.isSafeInteger) ||
      denominator < 1 || (whole !== 0 && numerator < 0)) return NaN;
  return whole + (whole < 0 ? -numerator : numerator) / denominator;
}

export function calculateFraction(state: FractionState): number {
  const f1 = mixedNumber(state.w1, state.n1, state.d1);
  const f2 = mixedNumber(state.w2, state.n2, state.d2);
  switch (state.op) {
    case '+': return f1 + f2;
    case '-': return f1 - f2;
    case '×': return f1 * f2;
    case '÷': return f2 === 0 ? NaN : f1 / f2;
  }
}

export function calculateAngle(rise: number, run: number): number {
  return Math.atan2(rise, run) * (180 / Math.PI);
}

export function calculateHypotenuse(rise: number, run: number): number {
  return Math.hypot(rise, run);
}

export type AngleMode = 'rise-run' | 'angle-rise' | 'angle-run' | 'angle-hyp';

export function solveTriangle(mode: AngleMode, rise: number, run: number, angle: number, hyp: number) {
  if (mode === 'rise-run') {
    angle = calculateAngle(rise, run);
    hyp = calculateHypotenuse(rise, run);
  } else {
    if (!(angle > 0 && angle < 90)) return null;
    const radians = angle * Math.PI / 180;
    if (mode === 'angle-rise') hyp = rise / Math.sin(radians);
    if (mode === 'angle-run') hyp = run / Math.cos(radians);
    if (mode !== 'angle-rise') rise = hyp * Math.sin(radians);
    if (mode !== 'angle-run') run = hyp * Math.cos(radians);
  }
  if (![rise, run, hyp].every(v => Number.isFinite(v) && v > 0)) return null;
  return { rise, run, angle, hyp };
}

export function calculateShelfSpacing(height: number, numShelves: number, thickness: number): number {
  if (!Number.isSafeInteger(numShelves) || numShelves < 1 || thickness <= 0 ||
      height <= numShelves * thickness) return NaN;
  return (height - numShelves * thickness) / (numShelves + 1);
}

export function calculateTaperPerSide(topWidth: number, bottomWidth: number): number {
  return (bottomWidth - topWidth) / 2;
}

export function calculateTaperAngle(topWidth: number, bottomWidth: number, length: number): number {
  if (length <= 0) return NaN;
  return calculateAngle(calculateTaperPerSide(topWidth, bottomWidth), length);
}

/** One board foot is 144 cubic inches. The length input is already in feet. */
export function calculateBoardFeet(thickness: number, width: number, lengthFeet: number): number {
  return (thickness * width * lengthFeet) / 12;
}

/** Flat-sawn estimate per percentage point of moisture change. */
export function estimateWoodMovement(width: number, moistureChange: number): number {
  return width * moistureChange * 0.0025;
}
