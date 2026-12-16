/** Run from a clone that contains f4c41fd. Does not access accounts or projects. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '@/lib/cut-optimizer';
import type { Cut, Stock } from '@/types';

const standard: Stock = { id: 1, name: 'A', w: 48, l: 96, t: 0.75, qty: 25, mat: 'ply' };
const part: Cut = { id: 1, label: 'A', w: 10, l: 10, t: 0.75, qty: 1, mat: 'ply' };
const mixed = [standard, { ...standard, id: 2, w: 30, l: 48, qty: 5 }, { ...standard, id: 3, w: 60, l: 60, qty: 3 }];
let seed = 789;
function random(n: number) {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  return Math.floor(n * seed / 2 ** 32);
}

function compare(baseline: typeof current, stock: Stock[]) {
  let improved = 0, worse = 0;
  const totals = [baseline, current].map(() => ({ sheets: 0, unplaced: 0, area: 0 }));
  for (let i = 0; i < 500; i++) {
    const pieces = Array.from({ length: 16 + random(35) }, (_, id) =>
      ({ ...part, id, label: String(id), w: 5 + random(25), l: 5 + random(44) }));
    const [a, b] = [baseline, current].map((solver, index) => {
      const stats = solver.calculateStats(solver.optimizeCutsBest(stock, pieces, 0.125, 0));
      totals[index].sheets += stats.sheets;
      totals[index].area += stats.total;
      totals[index].unplaced += stats.unplaced;
      return stats;
    });
    const diff = b.unplaced - a.unplaced || b.sheets - a.sheets || b.total - a.total;
    if (diff < 0) improved++;
    if (diff > 0) worse++;
  }
  console.log({ baseline: totals[0], current: totals[1], improved, tied: 500 - improved - worse, worse });
}

function repeated(solver: typeof current) {
  const ms = Array.from({ length: 3 }, () => {
    const start = performance.now();
    const result = solver.optimizeCutsBest([{ ...standard, qty: 100 }], [{ ...part, qty: 1200 }], 0.125);
    const elapsed = performance.now() - start;
    if (result.unplaced.length || result.sheets.length !== 34) throw Error('Unexpected repeated layout');
    return elapsed;
  });
  return ms.sort((a, b) => a - b)[1].toFixed(2);
}

async function run() {
  const source = execFileSync('git', ['show', 'f4c41fd:src/lib/cut-optimizer.ts']);
  // Keep the transient module under the repo so it resolves the same packages.
  const folder = mkdtempSync(join(process.cwd(), '.benchmark-'));
  try {
    const file = join(folder, 'baseline.ts');
    writeFileSync(file, source);
    const baseline = await import(pathToFileURL(file).href);
    console.log('Standard stock');
    compare(baseline, [standard]);
    console.log('Mixed stock');
    compare(baseline, mixed);
    console.log('Median milliseconds for 1,200 squares', { baseline: repeated(baseline), current: repeated(current) });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

void run();
