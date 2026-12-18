import type { Stock, Cut, Sheet, OptimizationResult, PlacedCut, Rect, PinnedPlacement, SheetAssignment } from '@/types';
import { MaxRectsBin, PACKING_LOGIC, Rectangle } from 'maxrects-packer';
import { expandCutsWithKeys, makeInstanceKey } from '@/lib/instance-key';

type Part = Cut & { instanceKey: string };
type Strategy = 'guillotine' | 'shelf' | 'max-edge' | 'max-area' | 'long-edge' | 'short-edge' | 'max-local' | 'dense';

interface Supply {
  stock: Stock;
  rect: Rect;
  available: number;
}

interface Job {
  supply: Supply[];
  parts: Part[];
  gap: number;
}

const EPS = 1e-8;
const GUILLOTINE_LOOKAHEAD = 5;
// Quadratic free-list merging/pruning can dominate a single densely fragmented
// sheet. Discarding small optional regions never creates overlaps.
const MAX_FREE_RECTS = 96;

function validSize(item: Cut | Stock): boolean {
  return Number.isFinite(item.w) && item.w > 0 && Number.isFinite(item.l) && item.l > 0 &&
    Number.isFinite(item.t ?? 0) && (item.t ?? 0) >= 0;
}

function prepare(
  stocks: Stock[], cuts: Cut[], kerf: number, padding: number, sheetEdgePadding: number
): Job {
  // Clearances belong to the space between parts. Keeping actual part dimensions
  // throughout also makes pinned, newly placed and unplaced parts interchangeable.
  const edge = Math.max(0, sheetEdgePadding) + Math.max(0, padding);
  const gap = Math.max(0, kerf) + 2 * Math.max(0, padding);
  const supply: Supply[] = [];
  for (const stock of stocks) {
    const rect = { x: edge, y: edge, w: stock.w - 2 * edge, h: stock.l - 2 * edge };
    const available = stock.qty ?? 1;
    if (Number.isFinite(gap) && validSize(stock) && rect.w > 0 && rect.h > 0 &&
        Number.isSafeInteger(available) && available > 0) {
      supply.push({ stock, rect, available });
    }
  }
  supply.sort((a, b) => area(a.stock) - area(b.stock));

  const parts = expandCutsWithKeys(cuts.filter(c => Number.isSafeInteger(c.qty) && c.qty > 0));
  // Imported lists can repeat a local id. Keep every instance distinct, even
  // when some of the input has already been expanded to non-contiguous keys.
  const used = new Set<string>();
  const next = new Map<string | number, number>();
  for (const part of parts) {
    if (used.has(part.instanceKey)) {
      const id = part.dbId ?? part.id;
      let i = next.get(id) ?? 0;
      do { part.instanceKey = makeInstanceKey(id, i++); } while (used.has(part.instanceKey));
      next.set(id, i);
    }
    used.add(part.instanceKey);
  }
  return { supply, parts, gap };
}

function area(item: { w: number; l: number }): number {
  return item.l * item.w;
}

function matches(stock: Pick<Stock, 'mat' | 't'>, cut: Pick<Cut, 'mat' | 't'>): boolean {
  return (!stock.mat || !cut.mat || stock.mat === cut.mat) &&
    (!stock.t || !cut.t || Math.abs(stock.t - cut.t) < 0.001);
}

// Split rectangles already exclude the gap. A piece flush to the sheet edge
// or leaving less than one kerf of scrap does not need an additional kerf.
function fits(w: number, h: number, rect: Rect): boolean {
  return w <= rect.w + EPS && h <= rect.h + EPS;
}

function fitsEitherWay(part: Part, rect: Rect): boolean {
  return fits(part.w, part.l, rect) || fits(part.l, part.w, rect);
}

function accepts(s: Supply, part: Part): boolean {
  return validSize(part) && matches(s.stock, part) && fitsEitherWay(part, s.rect);
}

function place(part: Part, x: number, y: number, rot: boolean): PlacedCut {
  return { ...part, x, y, rot, pw: rot ? part.l : part.w, ph: rot ? part.w : part.l };
}

function makeSheet(stock: Stock, cuts: PlacedCut[], rects: Rect[] = []): Sheet {
  const { name, w, l } = stock;
  const t = stock.t || cuts.find(c => c.t)?.t || 0;
  const mat = stock.mat || cuts.find(c => c.mat)?.mat || '';
  return { name, w, l, t, mat, cuts, rects };
}

function byArea(a: Cut, b: Cut): number {
  return area(b) - area(a) || Math.max(b.w, b.l) - Math.max(a.w, a.l);
}

function byLongEdge(a: Cut, b: Cut): number {
  return Math.max(b.w, b.l) - Math.max(a.w, a.l) || byArea(a, b);
}

function byShortEdge(a: Cut, b: Cut): number {
  return Math.min(b.w, b.l) - Math.min(a.w, a.l) || byArea(a, b);
}

interface Placement {
  rectIndex: number;
  rotated: boolean;
  score: number;
}

/**
 * Score a placement - lower is better
 * Prefers orientations that leave usable space rather than consuming full dimensions
 */
function scorePlacement(
  cutW: number,
  cutH: number,
  rect: Rect,
  kerf: number,
  remainingCuts: Array<{ w: number; l: number }>
): number {
  const leftoverW = rect.w - cutW - kerf;
  const leftoverH = rect.h - cutH - kerf;

  // Check if remaining cuts could fit in the leftover strips
  let rightStripUsable = 0;
  let bottomStripUsable = 0;

  for (const cut of remainingCuts) {
    // Right strip: width = leftoverW, height = cutH
    if (leftoverW >= cut.w && cutH >= cut.l) rightStripUsable++;
    if (leftoverW >= cut.l && cutH >= cut.w) rightStripUsable++;

    // Bottom strip: width = rect.w, height = leftoverH
    if (rect.w >= cut.w && leftoverH >= cut.l) bottomStripUsable++;
    if (rect.w >= cut.l && leftoverH >= cut.w) bottomStripUsable++;
  }

  let score = 0;

  // BONUS for filling entire dimension (creates clean edge, no wasted strip)
  // This is GOOD because it maximizes the remaining contiguous space
  if (leftoverW <= 0) score -= 5000;  // Filled full width - good!
  if (leftoverH <= 0) score -= 5000;  // Filled full height - good!

  // Only penalize if we created a small UNUSABLE strip (wasted space)
  // A strip is "created" if leftoverW/H > 0, and "unusable" if nothing fits
  const minUsefulStrip = 10; // Minimum strip size that could be useful
  if (leftoverW > 0 && leftoverW < minUsefulStrip && rightStripUsable === 0) {
    score += 50000; // Created a useless thin strip
  }
  if (leftoverH > 0 && leftoverH < minUsefulStrip && bottomStripUsable === 0) {
    score += 50000; // Created a useless thin strip
  }

  // Bonus for leaving usable space
  score -= rightStripUsable * 1000;
  score -= bottomStripUsable * 1000;

  // Prefer placements that leave larger contiguous areas
  // Calculate area of the larger remaining strip
  const rightStripArea = Math.max(0, leftoverW) * cutH;
  const bottomStripArea = rect.w * Math.max(0, leftoverH);
  const maxStripArea = Math.max(rightStripArea, bottomStripArea);
  score -= maxStripArea * 0.1; // Bonus for larger remaining area

  // Tiebreaker: minimize the shorter leftover (BSSF - Best Short Side Fit)
  const shortSide = Math.min(Math.max(0, leftoverW), Math.max(0, leftoverH));
  score += shortSide * 10;

  // Final tiebreaker: total leftover
  score += Math.max(0, leftoverW) + Math.max(0, leftoverH);

  return score;
}

/**
 * Generate guillotine split rectangles
 * Try both split directions and return both options
 */
function splitRectangle(
  rect: Rect,
  cutW: number,
  cutH: number,
  kerf: number
): { horizontal: Rect[]; vertical: Rect[] } {
  const horizontal: Rect[] = [];
  const vertical: Rect[] = [];

  // Calculate remaining space
  const rightSpace = rect.w - cutW;
  const bottomSpace = rect.h - cutH;

  // Horizontal-first split: narrow right strip, wide bottom strip
  if (rightSpace > kerf) {
    horizontal.push({
      x: rect.x + cutW + kerf,
      y: rect.y,
      w: rightSpace - kerf,
      h: cutH,
    });
  }
  if (bottomSpace > kerf) {
    horizontal.push({
      x: rect.x,
      y: rect.y + cutH + kerf,
      w: rect.w,
      h: bottomSpace - kerf,
    });
  }

  // Vertical-first split: tall right strip, narrow bottom strip
  if (rightSpace > kerf) {
    vertical.push({
      x: rect.x + cutW + kerf,
      y: rect.y,
      w: rightSpace - kerf,
      h: rect.h,
    });
  }
  if (bottomSpace > kerf) {
    vertical.push({
      x: rect.x,
      y: rect.y + cutH + kerf,
      w: cutW,
      h: bottomSpace - kerf,
    });
  }

  return { horizontal, vertical };
}

/**
 * Merge adjacent free rectangles to recover usable space lost by guillotine splits.
 * Without this, free rects that share an edge are never recombined, wasting potential space.
 */
function mergeFreeRects(rects: Rect[]): Rect[] {
  const result = [...rects];
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i], b = result[j];
        // Horizontal neighbors: same y and h, touching on x-axis
        if (a.h === b.h && a.y === b.y) {
          if (a.x + a.w === b.x) {
            result[i] = { ...a, w: a.w + b.w };
            result.splice(j, 1); merged = true; break outer;
          }
          if (b.x + b.w === a.x) {
            result[i] = { ...a, x: b.x, w: a.w + b.w };
            result.splice(j, 1); merged = true; break outer;
          }
        }
        // Vertical neighbors: same x and w, touching on y-axis
        if (a.w === b.w && a.x === b.x) {
          if (a.y + a.h === b.y) {
            result[i] = { ...a, h: a.h + b.h };
            result.splice(j, 1); merged = true; break outer;
          }
          if (b.y + b.h === a.y) {
            result[i] = { ...a, y: b.y, h: a.h + b.h };
            result.splice(j, 1); merged = true; break outer;
          }
        }
      }
    }
  }
  return result;
}

/**
 * Score a set of rectangles based on how useful they are for remaining cuts
 */
function scoreRectangles(rects: Rect[], remainingCuts: Part[]): number {
  let score = 0;

  for (const r of rects) {
    // Base score: area
    score += r.w * r.h;

    // Bonus if any remaining cuts can fit
    for (const cut of remainingCuts) {
      if (fitsEitherWay(cut, r)) {
        score += cut.w * cut.l * 3;
        break; // Only count first fit per rect
      }
    }
  }

  return score;
}

/**
 * Find the best placement for a cut
 */
function findBestPlacement(
  cut: Cut,
  rects: Rect[],
  kerf: number,
  remainingCuts: Cut[],
  placedCuts: PlacedCut[] = []
): Placement | null {
  let best: Placement | null = null;

  // Check if we already placed a cut with the same label - prefer same orientation
  const sameLabel = placedCuts.find(p => p.label === cut.label);
  const preferredRotation = sameLabel?.rot;

  // Orientation consistency penalty (very soft - only a tiebreaker, never affects sheet count)
  const ORIENTATION_PENALTY = 500;

  for (let i = 0; i < rects.length; i++) {
    const r = rects[i];

    // Try normal orientation
    if (fits(cut.w, cut.l, r)) {
      let score = scorePlacement(cut.w, cut.l, r, kerf, remainingCuts);
      // Add penalty if this doesn't match preferred orientation
      if (preferredRotation !== undefined && preferredRotation !== false) {
        score += ORIENTATION_PENALTY;
      }
      if (!best || score < best.score) {
        best = { rectIndex: i, rotated: false, score };
      }
    }

    // Try rotated orientation
    if (cut.w !== cut.l && fits(cut.l, cut.w, r)) {
      let score = scorePlacement(cut.l, cut.w, r, kerf, remainingCuts);
      // Add penalty if this doesn't match preferred orientation
      if (preferredRotation !== undefined && preferredRotation !== true) {
        score += ORIENTATION_PENALTY;
      }
      if (!best || score < best.score) {
        best = { rectIndex: i, rotated: true, score };
      }
    }
  }

  return best;
}

function guillotine(s: Supply, parts: Part[], gap: number, rotateFirst: boolean): Sheet {
  const sheet = makeSheet(s.stock, [], [s.rect]);
  for (let i = 0; i < parts.length && sheet.rects.length; ++i) {
    const part = parts[i];
    // The scoring functions only inspect five pieces. Avoid copying the entire
    // remaining job on every candidate, especially late in a multi-sheet plan.
    const next = parts.slice(i + 1, i + 1 + GUILLOTINE_LOOKAHEAD);
    const best = findBestPlacement(part, sheet.rects, gap, next, sheet.cuts);
    if (!best) continue;
    const r = sheet.rects[best.rectIndex];
    const placed = place(part, r.x, r.y, i === 0 ? rotateFirst : best.rotated);
    sheet.cuts.push(placed);
    const { horizontal, vertical } = splitRectangle(r, placed.pw, placed.ph, gap);
    const split = scoreRectangles(vertical, next) > scoreRectangles(horizontal, next)
      ? vertical : horizontal;
    sheet.rects.splice(best.rectIndex, 1, ...split);
    // With a positive gap separate regions can never touch.
    if (!gap && sheet.rects.length <= MAX_FREE_RECTS) sheet.rects = mergeFreeRects(sheet.rects);
  }
  return makeSheet(s.stock, sheet.cuts, sheet.rects);
}

function packGuillotine(s: Supply, parts: Part[], gap: number): Sheet {
  const first = parts[0];
  if (!fits(first.w, first.l, s.rect)) return guillotine(s, parts, gap, true);
  const normal = guillotine(s, parts, gap, false);
  if (first.w === first.l || !fits(first.l, first.w, s.rect) || normal.cuts.length === parts.length) {
    return normal;
  }
  const rotated = guillotine(s, parts, gap, true);
  return betterSheet(rotated, normal) ? rotated : normal;
}

function packShelf(s: Supply, parts: Part[], gap: number): Sheet {
  const cuts: PlacedCut[] = [];
  const { x: left, y: top, w, h } = s.rect;
  let x = left;
  let y = top;
  let height = 0;
  for (const part of parts) {
    // Consider both orientations before opening a row. The cursor includes
    // the gap already, so every part on a shelf has exactly the same y.
    const tall = part.w > part.l;
    for (const newRow of [false, true]) {
      const px = newRow ? left : x;
      const py = newRow ? y + height + gap : y;
      const space = { x: px, y: py, w: left + w - px, h: top + h - py };
      if (!fitsEitherWay(part, space)) continue;
      const tallFits = fits(Math.min(part.w, part.l), Math.max(part.w, part.l), space);
      const cut = place(part, px, py, tallFits ? tall : !tall);
      cuts.push(cut);
      x = px + cut.pw + gap;
      y = py;
      height = newRow ? cut.ph : Math.max(height, cut.ph);
      break;
    }
  }
  return makeSheet(s.stock, cuts);
}

function makeBin(rect: Rect, gap: number, logic: PACKING_LOGIC) {
  // Use a single fixed bin. MaxRectsPacker would pack all subsequent sheets
  // into throwaway overflow bins every time we chose a new stock sheet.
  return new MaxRectsBin(rect.w + EPS, rect.h + EPS, gap, {
    smart: false, pot: false, square: false, allowRotation: true, logic,
  });
}

function packMaxRects(
  s: Supply, parts: Part[], gap: number, logic: PACKING_LOGIC, pins: PlacedCut[] = []
): Sheet {
  const bin = makeBin(s.rect, gap, logic);
  const cuts = [...pins];
  for (const pin of pins) {
    // The bin stores rectangles extended right and down by the gap, including
    // at the sheet boundary. Subtracting that same footprint for a pin enforces
    // clearance on all four sides, even for a free cut above or to its left.
    bin.freeRects = subtractPin(bin.freeRects, new Rectangle(
      pin.pw + gap, pin.ph + gap, pin.x - s.rect.x, pin.y - s.rect.y
    ));
  }
  for (const part of parts) {
    if (!bin.freeRects.length) break;
    if (bin.freeRects.length > MAX_FREE_RECTS) {
      bin.freeRects.sort((a, b) => b.area() - a.area());
      bin.freeRects.length = MAX_FREE_RECTS;
    }
    // On a nearly full sheet most remaining pieces cannot fit. Reject these
    // before the packer allocates a rectangle and tries to grow a fixed bin.
    const w = part.w + gap;
    const h = part.l + gap;
    if (!bin.freeRects.some(r => (r.width >= w && r.height >= h) ||
        (r.width >= h && r.height >= w))) continue;
    const r = bin.add(part.w, part.l, undefined);
    if (r) cuts.push(place(part, r.x + s.rect.x, r.y + s.rect.y, r.rot));
  }
  return makeSheet(s.stock, cuts);
}

// MaxRects keeps overlapping free regions, then prunes contained regions.
// Full-width and full-height strips allow a cut to span either side of a pin.
function subtractPin(free: Rectangle[], pin: Rectangle): Rectangle[] {
  const out: Rectangle[] = [];
  const right = pin.x + pin.width;
  const bottom = pin.y + pin.height;
  for (const r of free) {
    if (!r.collide(pin)) {
      out.push(r);
      continue;
    }
    if (pin.x > r.x) out.push(new Rectangle(pin.x - r.x, r.height, r.x, r.y));
    if (pin.y > r.y) out.push(new Rectangle(r.width, pin.y - r.y, r.x, r.y));
    if (right < r.x + r.width) out.push(new Rectangle(r.x + r.width - right, r.height, right, r.y));
    if (bottom < r.y + r.height) out.push(new Rectangle(r.width, r.y + r.height - bottom, r.x, bottom));
  }
  return out.filter((r, i) => !out.some((q, j) => i !== j && q.contain(r) && (j < i || !r.contain(q))));
}

function usedArea(sheet: Sheet) {
  return sheet.cuts.reduce((sum, c) => sum + area(c), 0);
}

function betterSheet(a: Sheet, b: Sheet): boolean {
  const count = a.cuts.length - b.cuts.length;
  if (count) return count > 0;
  const used = usedArea(a) - usedArea(b);
  if (Math.abs(used) > EPS) return used > 0;
  return area(a) < area(b);
}

function betterPlan(a: OptimizationResult, b: OptimizationResult): boolean {
  if (a.unplaced.length !== b.unplaced.length) return a.unplaced.length < b.unplaced.length;
  if (a.sheets.length !== b.sheets.length) return a.sheets.length < b.sheets.length;
  // Compare actual utilization, not percentages rounded for the display.
  const x = calculateStats(a);
  const y = calculateStats(b);
  return x.used * y.total > y.used * x.total;
}

function compatibleParts(s: Supply, parts: Part[], pins: PlacedCut[] = []): Part[] {
  // Unspecified stock may serve any material/thickness, but once a sheet is
  // allocated a concrete requirement, all its other parts must agree with it.
  const spec = makeSheet(s.stock, pins);
  return parts.filter(part => {
    if (!accepts(s, part) || !matches(spec, part)) return false;
    spec.t ||= part.t;
    spec.mat ||= part.mat;
    return true;
  });
}

// Mix orders and fit criteria within the same plan. A sheet that accepts many
// small parts can leave the most awkward large parts for the last few sheets.
// Here we maximize occupied area first, then use the regular count tiebreaker.
function denser(a: Sheet, b: Sheet) {
  const diff = usedArea(a) - usedArea(b);
  return Math.abs(diff) > EPS ? diff > 0 : betterSheet(a, b);
}

function packDense(s: Supply, eligible: Part[], gap: number): Sheet {
  let best = makeSheet(s.stock, []);
  for (const order of [byArea, byLongEdge, byShortEdge]) {
    eligible.sort(order);
    for (const logic of [PACKING_LOGIC.MAX_EDGE, PACKING_LOGIC.MAX_AREA]) {
      const sheet = packMaxRects(s, eligible, gap, logic);
      if (sheet.cuts.length === eligible.length) return sheet;
      if (denser(sheet, best)) best = sheet;
    }
  }
  return best;
}

function packSheet(s: Supply, eligible: Part[], gap: number, strategy: Strategy): Sheet {
  if (strategy === 'dense') return packDense(s, eligible, gap);
  if (strategy === 'guillotine') return packGuillotine(s, eligible, gap);
  if (strategy === 'shelf') return packShelf(s, eligible, gap);
  if (strategy === 'max-area') return packMaxRects(s, eligible, gap, PACKING_LOGIC.MAX_AREA);
  const edge = packMaxRects(s, eligible, gap, PACKING_LOGIC.MAX_EDGE);
  if (strategy !== 'max-local' || edge.cuts.length === eligible.length) return edge;
  const byArea = packMaxRects(s, eligible, gap, PACKING_LOGIC.MAX_AREA);
  return byArea.cuts.length > edge.cuts.length ? byArea : edge;
}

// All strategies start with the same stock. Rank parts by how few sheets
// can accept them, and share each initial ordering across the candidate plans.
function rankParts(job: Job) {
  const choices = new Map<Part, number>();
  const possible: Part[] = [];
  const unplaced: Part[] = [];
  for (const part of job.parts) {
    let count = 0;
    for (const s of job.supply) if (accepts(s, part)) ++count;
    if (count) {
      possible.push(part);
      choices.set(part, count);
    } else unplaced.push(part);
  }
  const sorted = new Map<typeof byArea, Part[]>();
  return (order: typeof byArea) => {
    let parts = sorted.get(order);
    if (!parts) {
      parts = [...possible].sort(job.supply.length === 1 ? order :
        (a, b) => choices.get(a)! - choices.get(b)! || order(a, b));
      sorted.set(order, parts);
    }
    return { remaining: [...parts], unplaced: [...unplaced] };
  };
}

function packPlan(job: Job, strategy: Strategy, ranked = rankParts(job)): OptimizationResult {
  const { gap } = job;
  const supply = job.supply.map(s => ({ ...s }));
  const dense = strategy === 'dense';
  const prefer = dense ? denser : betterSheet;
  if (dense) supply.reverse();
  const sheets: Sheet[] = [];
  const order = strategy === 'long-edge' || strategy === 'shelf' ? byLongEdge
    : strategy === 'short-edge' ? byShortEdge : byArea;
  const initial = ranked(order);
  const unplaced = initial.unplaced;
  let remaining = initial.remaining;

  // Repeated production runs on one stock can reuse the same layout for every
  // full sheet. Copy coordinates only, preserving each part's own CAD metadata.
  const firstPart = remaining[0];
  if (supply.length === 1 && remaining.length > 1 && remaining.every(p =>
      p.w === firstPart.w && p.l === firstPart.l && p.mat === firstPart.mat && p.t === firstPart.t)) {
    const s = supply[0];
    // Test only a single sheet's area bound plus the guillotine scorer's
    // lookahead. The rest are identical and cannot change that template.
    const capacity = Math.ceil(((s.rect.w + gap + EPS) * (s.rect.h + gap + EPS)) /
      ((firstPart.w + gap) * (firstPart.l + gap)));
    const limit = capacity + GUILLOTINE_LOOKAHEAD;
    const template = packSheet(s, limit < remaining.length ? remaining.slice(0, limit) : remaining, gap, strategy);
    const n = template.cuts.length;
    if (!n) return { sheets, unplaced: unplaced.concat(remaining) };
    for (let i = 0; i < remaining.length && sheets.length < s.available; i += n) {
      const cuts = remaining.slice(i, i + n).map((part, j) => {
        const { x, y, rot } = template.cuts[j];
        return place(part, x, y, rot);
      });
      sheets.push(makeSheet(s.stock, cuts));
    }
    return { sheets, unplaced: unplaced.concat(remaining.slice(n * sheets.length)) };
  }
  while (remaining.length && supply.length) {
    let best: { sheet: Sheet; supply: Supply } | undefined;
    const first = remaining[0];
    for (const s of supply) {
      // In the dense pass, try large stock first. Skip any smaller sheet
      // that could not beat the current choice even if completely filled.
      if (dense && best && s.rect.w * s.rect.h < usedArea(best.sheet) - EPS) continue;
      if (!accepts(s, first)) continue;
      const eligible = compatibleParts(s, remaining);
      const sheet = packSheet(s, eligible, gap, strategy);
      if (sheet.cuts.length && (!best || prefer(sheet, best.sheet))) best = { sheet, supply: s };
      // Other strategies consider smaller stock first.
      if (!dense && sheet.cuts.length === remaining.length) break;
    }

    if (!best) {
      unplaced.push(first);
      remaining.shift();
      continue;
    }
    sheets.push(best.sheet);
    if (--best.supply.available === 0) supply.splice(supply.indexOf(best.supply), 1);
    const keys = new Set(best.sheet.cuts.map(c => c.instanceKey));
    remaining = remaining.filter(c => !keys.has(c.instanceKey));
  }
  return { sheets, unplaced: unplaced.concat(remaining) };
}

// Search fixed-order guillotine splits across identical sheets. The incumbent
// heuristic plan survives both an infeasible search and a time/node limit.
// This is bounded improvement, not a proof of global optimality.
function improveBySearch(job: Job, incumbent: OptimizationResult, timeLimit: number): OptimizationResult {
  if (!job.parts.length || job.parts.length > 15 || !(timeLimit > 0)) return incumbent;
  const { gap } = job;
  const deadline = Date.now() + timeLimit;
  let nodes = 12_000;
  const parts = [...job.parts].sort(byArea);
  const neededArea = parts.reduce((sum, part) => sum + area(part), 0);
  let best = incumbent;

  for (const s of job.supply) {
    if (compatibleParts(s, parts).length !== parts.length) continue;
    const minSheets = Math.max(1, Math.ceil((neededArea - EPS) / (s.rect.w * s.rect.h)));
    const maxSheets = Math.min(s.available, best.unplaced.length ? parts.length : best.sheets.length);
    for (let count = minSheets; count <= maxSheets; count++) {
      if (!best.unplaced.length && count === best.sheets.length && count * area(s.stock) >= calculateStats(best).total) break;
      const sheets = Array.from({ length: count }, () => makeSheet(s.stock, [], [s.rect]));

      function search(index: number): boolean {
        if (index === parts.length) return true;
        if (--nodes < 0 || Date.now() >= deadline) return false;

        // Every future rectangle will be a subset of a current rectangle.
        // Prune this branch as soon as any remaining piece is impossible.
        for (let i = index; i < parts.length; i++) {
          if (!sheets.some(sh => sh.rects.some(r => fitsEitherWay(parts[i], r)))) return false;
        }

        const part = parts[index];
        const seen = new Set<string>();
        for (const sheet of sheets) {
          const previous = sheet.rects;
          for (let i = 0; i < previous.length; ++i) {
            const r = previous[i];
            // Equal-sized free regions are interchangeable for feasibility.
            const key = r.w + '/' + r.h;
            if (seen.has(key)) continue;
            seen.add(key);
            for (const rot of [false, true]) {
              if (rot && part.w === part.l) continue;
              const cut = place(part, r.x, r.y, rot);
              if (!fits(cut.pw, cut.ph, r)) continue;
              const { horizontal, vertical } = splitRectangle(r, cut.pw, cut.ph, gap);
              const splits = r.w - cut.pw <= gap + EPS || r.h - cut.ph <= gap + EPS
                ? [horizontal] : [horizontal, vertical];
              for (const split of splits) {
                sheet.rects = [...previous];
                sheet.rects.splice(i, 1, ...split);
                sheet.cuts.push(cut);
                if (search(index + 1)) return true;
                sheet.cuts.pop();
                sheet.rects = previous;
                if (nodes <= 0 || Date.now() >= deadline) return false;
              }
            }
          }
        }
        return false;
      }

      if (search(0)) {
        const result = { sheets: sheets.filter(sh => sh.cuts.length).map(sh => makeSheet(s.stock, sh.cuts, sh.rects)), unplaced: [] };
        if (betterPlan(result, best)) best = result;
        break;
      }
      if (nodes <= 0 || Date.now() >= deadline) return best;
    }
  }
  return best;
}

// Extend stock and footprints on the right and bottom by the gap. With
// one stock size the area ratio can certify an incumbent sheet count.
function sheetLowerBound(job: Job): number {
  if (job.supply.length !== 1) return 1;
  const { rect } = job.supply[0];
  const needed = job.parts.reduce((sum, p) => sum + (p.w + job.gap) * (p.l + job.gap), 0);
  return Math.ceil((needed - EPS) / ((rect.w + job.gap) * (rect.h + job.gap)));
}

function bestOf(job: Job, strategies: Strategy[], ranked = rankParts(job)): OptimizationResult {
  let best = packPlan(job, strategies[0], ranked);
  const lowerBound = sheetLowerBound(job);
  for (const strategy of strategies.slice(1)) {
    if (!best.unplaced.length && best.sheets.length <= lowerBound) break;
    const result = packPlan(job, strategy, ranked);
    if (betterPlan(result, best)) best = result;
  }
  return best;
}

function packBest(job: Job): OptimizationResult {
  const strategies: Strategy[] = job.parts.length > 250
    ? ['shelf', 'guillotine', 'max-edge', 'max-area']
    : ['guillotine', 'shelf', 'max-edge', 'max-area'];
  // Alternative sort orders are cheap on normal cabinet lists. Keep large
  // production runs to the base strategies and skip exponential search.
  if (job.parts.length <= 250) strategies.push('long-edge', 'short-edge', 'max-local');
  const ranked = rankParts(job);
  const best = improveBySearch(job, bestOf(job, strategies, ranked), 75);
  // Keep the incumbent on ties. Compare complete plans lexicographically so
  // higher utilization alone cannot justify bigger stock at the same count.
  // Bound the extra six MaxRects attempts per sheet to normal-sized jobs.
  if (job.parts.length > 128 || job.supply.length > 8 || best.sheets.length === 0 ||
      (job.supply.length === 1 && !best.unplaced.length && best.sheets.length <= sheetLowerBound(job))) return best;
  const candidate = packPlan(job, 'dense', ranked);
  const a = calculateStats(candidate);
  const b = calculateStats(best);
  const diff = a.unplaced - b.unplaced || a.sheets - b.sheets;
  if (diff !== 0) return diff < 0 ? candidate : best;
  // Reordering identical metric stock can change the last few decimal places.
  if (Math.abs(a.total - b.total) > EPS) return a.total < b.total ? candidate : best;
  return a.used > b.used + EPS ? candidate : best;
}

interface Group {
  pins: PlacedCut[];
  assigned: Part[];
}

function validPin(s: Supply, pin: PlacedCut, accepted: PlacedCut[], gap: number): boolean {
  const r = s.rect;
  if (!Number.isFinite(pin.x) || !Number.isFinite(pin.y) || !accepts(s, pin) ||
      pin.x < r.x - EPS || pin.y < r.y - EPS ||
      pin.x + pin.pw > r.x + r.w + EPS || pin.y + pin.ph > r.y + r.h + EPS) return false;
  return accepted.every(other => matches(other, pin) && (
    pin.x + pin.pw + gap <= other.x + EPS || other.x + other.pw + gap <= pin.x + EPS ||
    pin.y + pin.ph + gap <= other.y + EPS || other.y + other.ph + gap <= pin.y + EPS
  ));
}

function packConstrained(
  job: Job, pins: PinnedPlacement[], assignments: SheetAssignment[], previousSheets: Sheet[]
): OptimizationResult {
  const parts = new Map(job.parts.map(p => [p.instanceKey, p]));
  const groups = new Map<number, Group>();
  const constrained = new Set<string>();

  // Only the current cut list owns dimensions and quantity. Old overrides may
  // name removed instances or refer to parts whose dimensions have changed.
  const constraints: (PinnedPlacement | SheetAssignment)[] = [...pins, ...assignments];
  for (const constraint of constraints) {
    const { key, sheetIndex } = constraint;
    const part = parts.get(key);
    if (!part || constrained.has(key) || !Number.isSafeInteger(sheetIndex) || sheetIndex < 0) continue;
    const group = groups.get(sheetIndex) ?? { pins: [], assigned: [] };
    if ('rot' in constraint) group.pins.push(place(part, constraint.x, constraint.y, constraint.rot));
    else group.assigned.push(part);
    groups.set(sheetIndex, group);
    constrained.add(key);
  }

  const fixed = new Map<number, Sheet>();
  const unplaced: Part[] = [];
  let free = job.parts.filter(p => !constrained.has(p.instanceKey)).sort(byArea);
  for (const [index, group] of [...groups].sort(([a], [b]) => a - b)) {
    const previous = previousSheets[index];
    let best: { sheet: Sheet; supply: Supply; pinned: number; assigned: number } | undefined;
    for (const s of job.supply) {
      if (!s.available) continue;
      // A sheet number is not a stock id. Use the actual prior sheet whenever
      // one was supplied instead of guessing from a single pinned part's width.
      if (previous && (previous.name !== s.stock.name || !matches(previous, s.stock) ||
        Math.abs(previous.w - s.stock.w) > EPS || Math.abs(previous.l - s.stock.l) > EPS)) continue;
      const accepted: PlacedCut[] = [];
      for (const pin of group.pins) {
        if (validPin(s, pin, accepted, job.gap)) accepted.push(pin);
      }
      const eligible = compatibleParts(s, [...group.assigned, ...free], accepted);
      const sheet = packMaxRects(s, eligible, job.gap, PACKING_LOGIC.MAX_EDGE, accepted);
      const pinned = accepted.length;
      const assigned = sheet.cuts.filter(c => constrained.has(c.instanceKey)).length - pinned;
      if (!pinned && !assigned) continue;
      if (!best || pinned > best.pinned || (pinned === best.pinned && (
        assigned > best.assigned || (assigned === best.assigned && betterSheet(sheet, best.sheet))
      ))) best = { sheet, supply: s, pinned, assigned };
    }
    const placed = new Set(best?.sheet.cuts.map(c => c.instanceKey));
    for (const part of [...group.pins, ...group.assigned]) {
      if (!placed.has(part.instanceKey)) unplaced.push(parts.get(part.instanceKey)!);
    }
    if (!best) continue;
    best.supply.available--;
    fixed.set(index, best.sheet);
    free = free.filter(part => !placed.has(part.instanceKey));
  }

  const rest = packBest({ ...job, parts: free, supply: job.supply.filter(s => s.available) });
  // Fill earlier slots before compacting any gaps left by deleted sheets.
  const sheets = [...rest.sheets];
  for (const [index, sheet] of fixed) sheets.splice(index, 0, sheet);
  return { sheets, unplaced: [...unplaced, ...rest.unplaced] };
}

export function optimizeCuts(stocks: Stock[], cuts: Cut[], kerf: number, sheetEdgePadding = 0): OptimizationResult {
  return packPlan(prepare(stocks, cuts, kerf, 0, sheetEdgePadding), 'guillotine');
}

export function optimizeCutsShelf(stocks: Stock[], cuts: Cut[], kerf: number, sheetEdgePadding = 0): OptimizationResult {
  return packPlan(prepare(stocks, cuts, kerf, 0, sheetEdgePadding), 'shelf');
}

export function optimizeCutsMaxRects(stocks: Stock[], cuts: Cut[], kerf: number, sheetEdgePadding = 0): OptimizationResult {
  return bestOf(prepare(stocks, cuts, kerf, 0, sheetEdgePadding), ['max-edge', 'max-area']);
}

export function optimizeCutsOptimal(
  stocks: Stock[], cuts: Cut[], kerf: number, timeLimit = 2000, sheetEdgePadding = 0
): OptimizationResult {
  const job = prepare(stocks, cuts, kerf, 0, sheetEdgePadding);
  return improveBySearch(job, packPlan(job, 'guillotine'), timeLimit);
}

export function optimizeCutsBest(
  stocks: Stock[],
  cuts: Cut[],
  kerf: number,
  padding = 0,
  pinnedPlacements: PinnedPlacement[] = [],
  sheetAssignments: SheetAssignment[] = [],
  sheetEdgePadding = 0,
  previousSheets: Sheet[] = []
): OptimizationResult {
  const job = prepare(stocks, cuts, kerf, padding, sheetEdgePadding);
  if (pinnedPlacements.length || sheetAssignments.length) {
    return packConstrained(job, pinnedPlacements, sheetAssignments, previousSheets);
  }
  return packBest(job);
}

export function calculateStats(result: OptimizationResult) {
  let total = 0;
  let used = 0;

  result.sheets.forEach(s => {
    total += s.l * s.w;
    used += s.cuts.reduce((a, c) => a + c.pw * c.ph, 0);
  });

  return {
    sheets: result.sheets.length,
    used,
    total,
    waste: total > 0 ? ((total - used) / total * 100).toFixed(1) : '0',
    unplaced: result.unplaced.length,
  };
}
