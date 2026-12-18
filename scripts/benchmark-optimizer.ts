/** Compare with two git revisions. Pass --parity to skip the historical benchmark. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { optimizeCutsBest } from '@/lib/cut-optimizer';
import type { Cut, OptimizationResult, PinnedPlacement, Sheet, SheetAssignment, Stock } from '@/types';
import { demoLists } from './demo-data';

const release = '602954e0472873488adc9a2d2245f3117d841f64';
const historical = 'f4c41fd1b44e9220c5fa72ebb063c17ccccf6dd4';
const standard: Stock = { id: 1, name: 'A', w: 48, l: 96, t: 0.75, qty: 25, mat: 'ply' };
const part: Cut = { id: 1, label: 'A', w: 10, l: 10, t: 0.75, qty: 1, mat: 'ply' };
const mixed = [standard, { ...standard, id: 2, w: 30, l: 48, qty: 5 }, { ...standard, id: 3, w: 60, l: 60, qty: 3 }];
type Solver = typeof optimizeCutsBest;
type Job = Parameters<Solver>;
const eps = 1e-6;

// Preserve the exact original sequence across both sets of 500 jobs. Random
// jobs have >=16 pieces, outside the time-limited small-job search.
let seed = 789;
function random(n: number) {
  seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  return Math.floor(n * seed / 2 ** 32);
}

function originalJobs(stock: Stock[]): Job[] {
  return Array.from({ length: 500 }, () => {
    const pieces = Array.from({ length: 16 + random(35) }, (_, id) =>
      ({ ...part, id, label: String(id), w: 5 + random(25), l: 5 + random(44) }));
    return [stock, pieces, 0.125];
  });
}

function constrainedJobs(): Job[] {
  return Array.from({ length: 200 }, (_, i) => {
    const stock = [
      { ...standard, qty: 1 },
      { ...mixed[1], name: 'Thin', t: 0.5, qty: 2 },
      { ...mixed[2], name: 'MDF', mat: 'mdf', qty: 1 },
    ];
    const cuts = Array.from({ length: 16 + random(10) }, (_, id) => {
      const s = stock[random(stock.length)];
      return {
        ...part, id, dbId: 'row-' + id, w: 5 + random(20), l: 5 + random(30), qty: 1 + random(3),
        group: 'Group ' + (id % 3), t: id % 4 ? s.t : 0, mat: id % 5 ? s.mat : '',
      };
    });
    return [stock, cuts, [0, 0.125, 0.0625][i % 3], 0, [], [], i % 2 ? 0.5 : 0];
  });
}

// Generate in millimetres, including real-world offcuts and repeated pieces,
// then convert to the layout engine's units exactly as the UI does.
function metricJobs(): Job[] {
  const inch = (mm: number) => mm / 25.4;
  return Array.from({ length: 2000 }, (_, i) => {
    const stock = Array.from({ length: 1 + i % 4 }, (_, id) => ({
      ...standard, id, name: 'Stock ' + id, qty: id ? 1 + random(5) : 3 + random(9),
      w: inch(id ? 300 + random(1200) : 1220), l: inch(id ? 600 + random(2000) : 2440),
      t: inch(18),
    }));
    const pieces = Array.from({ length: 16 + random(16) }, (_, id) => ({
      ...part, id, label: 'Cut ' + id, w: inch(50 + random(660)), l: inch(80 + random(1490)),
      qty: 1 + random(3), t: inch(18),
    }));
    return [stock, pieces, inch([0, 1.8, 2.4, 3.2][random(4)]), 0, [], [], inch(random(23))];
  });
}

function fixtures(): Job[] {
  const sampleJobs = demoLists.map((list): Job => {
    const d = list.units === 'mm' ? 25.4 : 1;
    return [
      list.stocks.map(([name, qty, l, w, t, mat], id) => ({ id, name, qty, l: l / d, w: w / d, t: t / d, mat })),
      list.parts.map(([label, qty, l, w, t, mat, group], id) => ({ id, label, qty, l: l / d, w: w / d, t: t / d, mat, group })),
      list.kerf / d, 0, [], [], list.padding / d,
    ];
  });
  const stock = [{ ...standard, qty: 2 }];
  const repeated = { ...part, dbId: 'side', qty: 24, group: 'Frame', w: 9, l: 18, stepBodyIndex: 3, stepFaceIndex: 0 };
  const previous: Sheet[] = Array.from({ length: 2 }, () => ({ ...standard, cuts: [], rects: [] }));
  return [
    ...sampleJobs,
    [stock, [{ ...part, qty: 3, w: 95, l: 47 }], 0.125, 0, [], [], 0.5], // exact fit, rotated, short one sheet
    [[{ ...standard, w: 20.125, l: 10, qty: 1 }], [{ ...part, qty: 2 }], 0.125],
    [stock, [repeated], 0.125, 0.25,
      [{ sheetIndex: 0, cut: repeated, key: 'side-3', x: 8, y: 2, pw: 18, ph: 9, rot: true }],
      [{ sheetIndex: 1, cut: repeated, key: 'side-5' }], 0.5, previous],
    [[{ ...standard, qty: 100 }], [{ ...part, qty: 1200 }], 0.125],
  ];
}

// Audit input identities and physical constraints independently of each solver's statistics.
function validate(job: Job, result: OptimizationResult) {
  const [stock, cuts, kerf, padding = 0, pins = [], assignments = [], margin = 0, previous = []] = job;
  const edge = margin + padding - eps;
  const gap = kerf + padding * 2 - eps;
  const inventory = stock.map(s => ({ ...s }));
  const remaining = new Map<string, Cut>();
  for (const c of cuts) {
    for (let i = 0; i < c.qty; i++) remaining.set((c.dbId ?? c.id) + '-' + i, { ...c, qty: 1 });
  }
  function account(c: Cut & { instanceKey?: string }) {
    const key = c.instanceKey;
    assert(key && remaining.has(key), 'Duplicate or unknown piece ' + key);
    const original = remaining.get(key)!;
    for (const field of Object.keys(original) as (keyof Cut)[]) {
      assert.equal(c[field], original[field], key + ' changed ' + field);
    }
    remaining.delete(key);
  }
  result.unplaced.forEach(account);
  for (const sheet of result.sheets) {
    const source = inventory.find(s => s.qty > 0 && s.name === sheet.name && s.w === sheet.w && s.l === sheet.l &&
      (!s.mat || s.mat === sheet.mat) && (!s.t || s.t === sheet.t));
    assert(source && sheet.cuts.length, 'Invalid or exhausted stock ' + sheet.name);
    source.qty--;
    sheet.cuts.forEach((c, index) => {
      account(c);
      assert((!c.mat || c.mat === sheet.mat) && (!c.t || Math.abs(c.t - sheet.t) < 0.001), 'Wrong stock ' + c.instanceKey);
      assert(typeof c.rot === 'boolean' && c.pw === (c.rot ? c.l : c.w) && c.ph === (c.rot ? c.w : c.l),
        'Wrong footprint ' + c.instanceKey);
      assert(c.x >= edge && c.y >= edge && c.x + c.pw <= sheet.w - edge && c.y + c.ph <= sheet.l - edge,
        'Out of bounds ' + c.instanceKey);
      for (let j = 0; j < index; ++j) {
        const b = sheet.cuts[j];
        assert(c.x + c.pw + gap <= b.x || b.x + b.pw + gap <= c.x ||
          c.y + c.ph + gap <= b.y || b.y + b.ph + gap <= c.y, 'Clearance ' + c.instanceKey + ' / ' + b.instanceKey);
      }
    });
  }
  assert(!remaining.size, 'Missing pieces ' + [...remaining.keys()].join(', '));
  const locks: (PinnedPlacement | SheetAssignment)[] = [...pins, ...assignments];
  for (const lock of locks) {
    const sheet = result.sheets[lock.sheetIndex];
    const c = sheet?.cuts.find(c => c.instanceKey === lock.key);
    assert(c && sheet.name === previous[lock.sheetIndex].name, 'Lost sheet assignment ' + lock.key);
    if ('rot' in lock) {
      assert(c.x === lock.x && c.y === lock.y && c.rot === lock.rot, 'Moved pin ' + lock.key);
    }
  }
}

function score(result: OptimizationResult) {
  const area = result.sheets.reduce((sum, s) => sum + s.w * s.l, 0);
  const used = result.sheets.flatMap(s => s.cuts).reduce((sum, c) => sum + c.w * c.l, 0);
  return { unplaced: result.unplaced.length, sheets: result.sheets.length, area, used };
}

function compare(name: string, jobs: Job[], baseline: Solver, legacy?: Solver) {
  const solvers = { release: baseline, candidate: optimizeCutsBest, ...(legacy ? { historical: legacy } : {}) };
  const totals = Object.fromEntries(Object.keys(solvers).map(key =>
    [key, { sheets: 0, unplaced: 0, area: 0, ms: 0, improved: 0, worse: 0 }]));
  for (const [index, job] of jobs.entries()) {
    const scores = Object.fromEntries(Object.entries(solvers).map(([key, solve]) => {
      const input = structuredClone(job);
      const start = performance.now();
      const result = solve(...input);
      const row = totals[key];
      row.ms += performance.now() - start;
      if (key !== 'historical') {
        try { validate(job, result); }
        catch (error) { console.error(name, index, key, JSON.stringify(job)); throw error; }
      }
      const stats = score(result);
      row.sheets += stats.sheets;
      row.area += stats.area;
      row.unplaced += stats.unplaced;
      return [key, stats];
    }));
    const b = scores.candidate;
    for (const [key, a] of Object.entries(scores)) {
      if (key === 'candidate') continue;
      // Incomplete layouts can place different subsets. Prefer more used area
      // only after matching on unplaced count, sheet count and stock area.
      const diff = b.unplaced - a.unplaced || b.sheets - a.sheets ||
        (Math.abs(b.area - a.area) > eps ? b.area - a.area : a.used - b.used);
      if (diff < -eps) totals[key].improved++;
      if (diff > eps) {
        totals[key].worse++;
        if (key === 'release' && totals[key].worse <= 3) {
          console.error('Regression', name, index, { release: a, candidate: b }, JSON.stringify(job));
        }
      }
    }
  }
  console.log(name, jobs.length, 'jobs');
  for (const [key, row] of Object.entries(totals)) {
    const { ms, improved, worse, ...stats } = row;
    console.log(key, { ...stats, ms: Math.round(ms) });
    if (key !== 'candidate') console.log('Candidate vs ' + key, { improved, tied: jobs.length - improved - worse, worse });
  }
  return totals.release.worse;
}

function repeated(solver: Solver) {
  const ms = Array.from({ length: 3 }, () => {
    const start = performance.now();
    solver([{ ...standard, qty: 100 }], [{ ...part, qty: 1200 }], 0.125);
    return performance.now() - start;
  });
  return ms.sort((a, b) => a - b)[1].toFixed(2);
}

async function run() {
  // Keep transient modules under the repo so both revisions resolve the same packages.
  const folder = mkdtempSync(join(process.cwd(), '.benchmark-'));
  async function load(sha: string): Promise<Solver> {
    const file = join(folder, sha + '.ts');
    writeFileSync(file, execFileSync('git', ['show', sha + ':src/lib/cut-optimizer.ts']));
    return (await import(pathToFileURL(file).href)).optimizeCutsBest;
  }
  try {
    const baseline = await load(release);
    const legacy = process.argv.includes('--parity') ? undefined : await load(historical);
    console.log('Release', release.slice(0, 7), ...(legacy ? ['Historical', historical.slice(0, 7)] : []));
    const worse = compare('Standard stock', originalJobs([standard]), baseline, legacy)
      + compare('Mixed stock', originalJobs(mixed), baseline, legacy)
      + compare('Limited inventory', constrainedJobs(), baseline)
      + compare('Samples and edge cases', fixtures(), baseline)
      + (process.argv.includes('--extended') ? compare('Metric stock and offcuts', metricJobs(), baseline) : 0);
    console.log('Median milliseconds for 1,200 squares', {
      ...(legacy && { historical: repeated(legacy) }), release: repeated(baseline), candidate: repeated(optimizeCutsBest),
    });
    assert.equal(worse, 0, 'Jobs worse than release ' + release.slice(0, 7) + ': ' + worse);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

void run();
