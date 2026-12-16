'use client';

import { useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { UnitToggle } from '@/components/ui/UnitToggle';
import { parseDimension } from '@/features/cut-lists/domain/parts';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useSession } from '@/lib/auth-client';
import { createId } from '@/lib/id';
import { makeInstanceKey } from '@/lib/instance-key';
import { calculateStats } from '@/lib/cut-optimizer';
import { STOCK_PRESETS, MATERIALS, KERF_PRESETS, CUT_COLORS, stockMaterial } from '@/lib/constants';
import { csvCell, svgText } from '@/lib/export-text';
import type { Stock, Cut, OptimizationResult, UnitSystem, Sheet, StockPreset } from '@/types';
import { dimensionsFromLayout, layoutDimension } from '../domain/units';
import { checkInputs, savePlan } from '../domain/plan';
import { useOptimizer } from '../domain/useOptimizer';

const inputStyle = 'app-input min-w-0 w-full text-sm tabular-nums focus-visible:outline-offset-1';
const smallButton = 'text-xs underline underline-offset-4 disabled:opacity-40';

function format(inches: number, units: UnitSystem): string {
  if (!Number.isFinite(inches)) return '';
  return String(Number(layoutDimension(inches, 'in', units).toFixed(units === 'mm' ? 3 : 5)));
}

function NumberField({ label, value, units, allowZero = false, onChange }: {
  label: string; value: number; units?: UnitSystem; allowZero?: boolean; onChange: (n: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [issue, setIssue] = useState('');
  const formatted = units ? format(value, units) : String(value);

  return <input
    className={inputStyle + ' text-right aria-invalid:border-red-600 aria-invalid:bg-red-50'}
    aria-label={units ? label + ' (' + units + ')' : label}
    inputMode={units === 'in' ? 'text' : units ? 'decimal' : 'numeric'}
    aria-invalid={!!issue}
    title={issue || undefined}
    value={draft ?? formatted}
    onChange={event => {
      const raw = event.currentTarget.value;
      setDraft(raw);
      const mm = units ? parseDimension(raw, units) : null;
      const n = units ? (mm === null ? NaN : layoutDimension(mm, 'mm', 'in')) : Number(raw);
      const message = units
        ? Number.isFinite(n) && (allowZero ? n >= 0 : n > 0)
          ? '' : allowZero ? 'Enter zero or a positive dimension.' : 'Enter a dimension greater than zero.'
        : /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 && n <= 2147483647
          ? '' : 'Enter a positive whole quantity.';
      event.currentTarget.setCustomValidity(message);
      setIssue(message);
      if (!message && n !== value) onChange(n);
    }}
    onBlur={() => { if (!issue) setDraft(null); }}
    onKeyDown={event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (event.currentTarget.reportValidity()) event.currentTarget.blur();
      }
      if (event.key === 'Escape') {
        event.currentTarget.setCustomValidity('');
        setIssue('');
        setDraft(null);
      }
    }}
  />;
}

type Row = Stock | Cut;

function RowEditor<T extends Row>({ rows, units, detailed, update }: {
  rows: T[]; units: UnitSystem; detailed: boolean; update: (rows: T[]) => void;
}) {
  return rows.map((row, index) => {
    const stock = 'name' in row;
    const prefix = (stock ? 'Stock ' : 'Part ') + (index + 1);
    const change = (patch: Partial<Row>) => update(rows.map((item, i) => i === index ? { ...item, ...patch } : item));
    const caption = 'block text-xs text-[var(--muted)] mb-1 ' + (index ? 'sm:sr-only' : '');
    return (
      <div key={row.id} className="border-t border-[var(--line)] py-3 first:border-t-0 sm:py-2">
        <div className="grid grid-cols-[1fr_1fr_0.7fr_24px] items-end gap-1.5 sm:grid-cols-[1fr_76px_76px_54px_24px]">
          <label className="col-span-3 min-w-0 sm:col-span-1">
            <span className={caption}>{stock ? 'Stock name' : 'Part name'}</span>
            <input className={inputStyle} required pattern=".*\S.*" maxLength={200}
              aria-label={prefix + ' name'} value={stock ? row.name : row.label}
              onChange={event => change(stock ? { name: event.target.value } : { label: event.target.value })} />
          </label>
          <label className="min-w-0">
            <span className={caption}>Length</span>
            <NumberField label={prefix + ' length'} units={units} value={row.l} onChange={l => change({ l })} />
          </label>
          <label className="min-w-0">
            <span className={caption}>Width</span>
            <NumberField label={prefix + ' width'} units={units} value={row.w} onChange={w => change({ w })} />
          </label>
          <label className="min-w-0">
            <span className={caption}>Qty</span>
            <NumberField label={prefix + ' quantity'} value={row.qty} onChange={qty => change({ qty })} />
          </label>
          <button type="button" aria-label={'Remove ' + prefix.toLowerCase()}
            onClick={() => update(rows.filter((_, i) => i !== index))}
            className="col-start-4 row-start-1 h-9 text-lg text-[var(--muted)] hover:text-red-700 sm:col-start-5">×</button>
        </div>
        {detailed && <div className="mt-2 grid grid-cols-[1fr_100px] gap-2">
          <label className="min-w-0">
            <span className={caption}>Material</span>
            <select className={inputStyle} value={row.mat} aria-label={prefix + ' material'}
              onChange={event => change({ mat: event.target.value })}>
              <option value="">Any material</option>
              {MATERIALS.map(material => <option key={material}>{material}</option>)}
            </select>
          </label>
          <label className="min-w-0">
            <span className={caption}>Thickness</span>
            <NumberField label={prefix + ' thickness'} units={units} allowZero value={row.t ?? 0} onChange={t => change({ t })} />
          </label>
        </div>}
      </div>
    );
  });
}

function validate(stocks: Stock[], cuts: Cut[], kerf: number, margin: number) {
  if (!stocks.length) return 'Add at least one sheet of stock.';
  if (!cuts.length) return 'Add a part to calculate a layout.';
  if (![kerf, margin].every(n => Number.isFinite(n) && n >= 0)) return 'Kerf and sheet margin must be zero or greater.';
  if (stocks.some(s => !s.name.trim()) || cuts.some(c => !c.label.trim())) return 'Give every stock and part a name.';
  return checkInputs(stocks, cuts);
}

function download(name: string, body: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCSV(result: OptimizationResult, units: UnitSystem) {
  const dim = (value: number) => format(value, units);
  const rows = [['Sheet', 'Part', 'Length', 'Width', 'X', 'Y', 'Rotated', 'Units', 'Material', 'Thickness']];
  result.sheets.forEach((sheet, i) => {
    for (const c of sheet.cuts) {
      rows.push(['Sheet ' + (i + 1) + ' (' + sheet.name + ')', c.label, dim(c.l), dim(c.w), dim(c.x), dim(c.y),
        c.rot ? 'Yes' : 'No', units, sheet.mat, dim(sheet.t)]);
    }
  });
  for (const c of result.unplaced) {
    rows.push(['Unplaced', c.label, dim(c.l), dim(c.w), '', '', '', units, c.mat, dim(c.t ?? 0)]);
  }
  download('cut-list.csv', rows.map(row => row.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
}

function sheetTitle(sheet: Sheet, index: number, units: UnitSystem) {
  return 'Sheet ' + (index + 1) + ' · ' + sheet.name + ' · ' + format(sheet.w, units) + ' × ' + format(sheet.l, units) + ' ' + units;
}

function exportSVG(result: OptimizationResult, units: UnitSystem) {
  const maxDimension = Math.max(...result.sheets.map(s => Math.max(s.w, s.l)));
  const scale = 720 / maxDimension;
  const height = result.sheets.reduce((sum, s) => sum + s.l * scale + 100, 40);
  const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="820" height="' + height + '" font-family="sans-serif">'];
  let offset = 0;
  result.sheets.forEach((sheet, index) => {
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
      const label = c.label + ' · ' + format(c.l, units) + ' × ' + format(c.w, units) + (c.rot ? ' (R)' : '');
      svg.push('<g transform="translate(' + (c.x * scale) + ' ' + (c.y * scale) + ')">',
        '<title>' + svgText(label) + '</title><rect width="' + width + '" height="' + height +
          '" fill="' + CUT_COLORS[i % CUT_COLORS.length] + '" fill-opacity=".48" stroke="#333"/>',
        '<text x="' + (width / 2) + '" y="' + (height / 2) + '" text-anchor="middle" font-size="' +
          Math.min(15, width / label.length * 1.4, height / 2) + '">' + svgText(label) + '</text></g>');
    });
    svg.push('</g>');
    offset += sheet.l * scale + 100;
  });
  download('cut-layout.svg', svg.join('') + '</svg>', 'image/svg+xml');
}

async function exportPDF(result: OptimizationResult, units: UnitSystem) {
  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' });
  const stats = calculateStats(result);
  const dim = (value: number) => format(value, units);
  const width = pdf.internal.pageSize.getWidth();
  const bottom = pdf.internal.pageSize.getHeight() - 44;
  const scale = 350 / Math.max(1, ...result.sheets.map(sheet => Math.max(sheet.l, sheet.w)));
  pdf.setFontSize(16).text('Cut list · ' + units, 40, 46);
  pdf.setFontSize(10).text(stats.sheets + (stats.sheets === 1 ? ' sheet · ' : ' sheets · ') + stats.waste + '% waste · ' + stats.unplaced + ' unplaced', 40, 65);
  let y = 100;

  function page() {
    pdf.addPage();
    y = 48;
  }

  function table(title: string, parts: Cut[]) {
    function heading() {
      pdf.setFontSize(12);
      const firstLine = pdf.splitTextToSize(title, width - 90)[0];
      pdf.text(firstLine.length < title.length ? firstLine + '...' : title, 40, y);
      y += 20;
      pdf.setFontSize(10).text('Part', 40, y).text('Length (' + units + ')', 360, y)
        .text('Width (' + units + ')', 440, y).text('Rotated', 520, y);
      y += 16;
    }
    if (y + 50 > bottom) page();
    heading();
    for (const [index, part] of parts.entries()) {
      if (y > bottom) { page(); heading(); }
      const name = String(index + 1) + '. ' + part.label;
      const line = pdf.splitTextToSize(name, 308)[0];
      pdf.text(line.length < name.length ? line + '...' : name, 40, y);
      pdf.text(dim(part.l), 360, y);
      pdf.text(dim(part.w), 440, y);
      if ('rot' in part) pdf.text(part.rot ? 'Yes' : 'No', 520, y);
      y += 14;
    }
    y += 25;
  }

  for (const [index, sheet] of result.sheets.entries()) {
    if (y + sheet.l * scale + 90 > bottom) page();
    pdf.setDrawColor(48).rect(40, y, sheet.w * scale, sheet.l * scale);
    sheet.cuts.forEach((c, i) => {
      const x = 40 + c.x * scale;
      const cy = y + c.y * scale;
      const w = c.pw * scale;
      const h = c.ph * scale;
      pdf.setFillColor(CUT_COLORS[i % CUT_COLORS.length]).rect(x, cy, w, h, 'FD');
      const size = Math.min(10, h / 2, w / String(i + 1).length);
      if (size >= 4) pdf.setTextColor(255).setFontSize(size)
        .text(String(i + 1), x + w / 2, cy + h / 2 + size / 3, { align: 'center' });
    });
    pdf.setTextColor(0);
    y += sheet.l * scale + 20;
    table(sheetTitle(sheet, index, units), sheet.cuts);
  }
  if (result.unplaced.length) table('Unplaced parts', result.unplaced);
  pdf.save('cut-list.pdf');
}

function Results({ result, units, showLabels }: {
  result: OptimizationResult; units: UnitSystem; showLabels: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState(false);
  const sheet = result.sheets[index];
  const stats = useMemo(() => calculateStats(result), [result]);
  const dim = (n: number) => format(n, units);
  const unplaced = useMemo(() => {
    const counts = new Map<number, Cut>();
    for (const part of result.unplaced) {
      const existing = counts.get(part.id);
      if (existing) existing.qty++;
      else counts.set(part.id, { ...part, qty: 1 });
    }
    return [...counts.values()];
  }, [result]);

  return <section className="min-w-0 space-y-4" aria-label="Cut layout">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p role="status" className="text-sm">
        {stats.sheets} sheet{stats.sheets !== 1 ? 's' : ''}{stats.sheets > 0 && ' · ' + stats.waste + '% waste'}
        {stats.unplaced > 0 && <strong className="text-red-700"> · {stats.unplaced} unplaced</strong>}
      </p>
      <div className="flex gap-4">
        <button className={smallButton} disabled={pdfBusy} onClick={async () => {
          setPdfBusy(true);
          setPdfError(false);
          try { await exportPDF(result, units); }
          catch { setPdfError(true); }
          finally { setPdfBusy(false); }
        }}>{pdfBusy ? 'Preparing PDF…' : '↓ PDF'}</button>
        <button className={smallButton} onClick={() => exportCSV(result, units)}>↓ CSV</button>
        {sheet && <button className={smallButton} onClick={() => exportSVG(result, units)}>↓ SVG</button>}
      </div>
      {pdfError && <p className="text-sm text-red-700" role="alert">Couldn’t create the PDF. Try again or download the CSV.</p>}
    </div>
    {unplaced.length > 0 && <div className="border border-red-200 bg-red-50 p-4 text-sm text-red-900">
      <h2 className="font-semibold">{sheet ? 'Some parts did not fit' : 'No parts fit the available stock'}</h2>
      <p className="mt-1">Check the sheet quantity, dimensions, margin, material and thickness.</p>
      <ul className="mt-2 max-h-40 overflow-auto">
        {unplaced.map(part => <li key={part.id} className="break-words">
          {part.qty} × {part.label} · {dim(part.l)} × {dim(part.w)} {units}{part.mat && ' · ' + part.mat}
        </li>)}
      </ul>
    </div>}
    {sheet && <div className="app-card min-w-0 space-y-4 p-3 sm:p-5">
      {stats.sheets > 1 && <div className="flex items-center justify-between gap-2">
        <button className="app-button-secondary" disabled={!index} aria-label="Previous sheet"
          onClick={() => setIndex(index - 1)}>←</button>
        <select className="app-input min-w-0 text-sm" aria-label="Select sheet" value={index}
          onChange={event => setIndex(Number(event.target.value))}>
          {result.sheets.map((s, i) => <option key={i} value={i}>Sheet {i + 1} · {s.name}</option>)}
        </select>
        <button className="app-button-secondary" disabled={index + 1 === stats.sheets} aria-label="Next sheet"
          onClick={() => setIndex(index + 1)}>→</button>
      </div>}
      <h2 className="break-words text-sm font-medium">{sheetTitle(sheet, index, units)}</h2>
      {/* Keep the same top-left origin as the CSV, PDF and SVG exports. */}
      <svg viewBox={'0 0 ' + sheet.w + ' ' + sheet.l} role="img"
        aria-label={'Sheet ' + (index + 1) + ', ' + sheet.cuts.length + ' parts'}
        className="mx-auto block max-h-[48vh] w-full" style={{ aspectRatio: sheet.w / sheet.l }}
        onMouseLeave={() => setHovered(null)}>
        <rect width={sheet.w} height={sheet.l} fill="#f6f6f5" stroke="#888" vectorEffect="non-scaling-stroke" />
        {sheet.cuts.map((part, i) => {
          const active = hovered === part.instanceKey;
          const label = (i + 1) + ' · ' + part.label;
          const size = Math.min(part.pw / (label.length * 0.8), part.ph / 3, Math.max(sheet.w, sheet.l) / 35);
          return <g key={part.instanceKey} onMouseEnter={() => setHovered(part.instanceKey)}
            onClick={() => setHovered(part.instanceKey)}>
            <title>{label} · {dim(part.l)} × {dim(part.w)} {units}</title>
            <rect x={part.x} y={part.y} width={part.pw} height={part.ph}
              fill={active ? '#111' : CUT_COLORS[i % CUT_COLORS.length]} fillOpacity={active ? 1 : 0.5}
              stroke={active ? '#111' : '#667085'} vectorEffect="non-scaling-stroke" />
            {showLabels && <text x={part.x + part.pw / 2} y={part.y + part.ph / 2}
              fill={active ? '#fff' : '#111'} fontSize={size} textAnchor="middle" dominantBaseline="middle">{label}</text>}
          </g>;
        })}
      </svg>
      <div className="max-h-72 overflow-auto">
        <table className="w-full text-left text-xs tabular-nums">
          <thead className="sticky top-0 bg-white text-[var(--muted)]">
            <tr><th className="py-2 pr-2">Part</th><th className="text-right">Length</th>
              <th className="text-right">Width</th><th className="pl-2 text-right">Rotated</th></tr>
          </thead>
          <tbody>
            {sheet.cuts.map((part, i) => <tr key={part.instanceKey}
              className={'border-t border-[var(--line)] ' + (hovered === part.instanceKey ? 'bg-gray-100' : '')}
              onMouseEnter={() => setHovered(part.instanceKey)} onMouseLeave={() => setHovered(null)}>
              <td className="py-2 pr-2"><button className="break-all text-left"
                onFocus={() => setHovered(part.instanceKey)} onBlur={() => setHovered(null)}
                onClick={() => setHovered(part.instanceKey)}>{i + 1} · {part.label}</button></td>
              <td className="text-right">{dim(part.l)}</td><td className="pl-2 text-right">{dim(part.w)}</td>
              <td className="pl-2 text-right">{part.rot ? 'Yes' : 'No'}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </div>}
  </section>;
}

export default function QuickLayoutWorkspace() {
  const router = useRouter();
  const { data: session } = useSession();
  const { optimize, cancel, busy, error } = useOptimizer();
  const form = useRef<HTMLFormElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [projectName, setProjectName] = useState('');
  const [units, setUnits] = useLocalStorage<UnitSystem>('kerf-parts-display-unit', 'mm');
  const [storedStocks, setStocks] = useLocalStorage<Stock[]>('kerf-your-enthusiasm-stocks', [
    { id: 1, name: '4×8 Plywood', l: 96, w: 48, t: 0, qty: 1, mat: 'Plywood' },
  ]);
  const [storedCuts, setCuts] = useLocalStorage<Cut[]>('kerf-your-enthusiasm-cuts', [
    { id: 1, label: 'Shelf', l: 24, w: 12, t: 0, qty: 4, mat: '' },
    { id: 2, label: 'Side', l: 36, w: 18, t: 0, qty: 2, mat: '' },
    { id: 3, label: 'Top', l: 48, w: 24, t: 0, qty: 1, mat: '' },
  ]);
  // Older local drafts predate thickness and material matching.
  const stocks = useMemo(() => storedStocks.map(row => ({ ...row, t: row.t ?? 0, mat: row.mat ?? 'Plywood' })), [storedStocks]);
  const cuts = useMemo(() => storedCuts.map(row => ({ ...row, t: row.t ?? 0, mat: row.mat ?? '' })), [storedCuts]);
  const [kerf, setKerf] = useLocalStorage('kerf-quick-kerf', 0.125);
  const [margin, setMargin] = useLocalStorage('kerf-quick-sheet-margin', 0);
  const [kerfPreset, setKerfPreset] = useState(0);
  const [marginPreset, setMarginPreset] = useState(0);
  const [detailed, setDetailed] = useState(false);
  const [showLabels, setShowLabels] = useState(true);

  const inputs = useMemo(() => ({ stocks, cuts, kerf, margin }), [stocks, cuts, kerf, margin]);
  const [completed, setCompleted] = useState<{ inputs: typeof inputs; result: OptimizationResult } | null>(null);
  // An older response, including one from before a storage event in another
  // tab, must never become an exportable layout for edited inputs.
  const result = completed?.inputs === inputs ? completed.result : null;
  const issue = validate(stocks, cuts, kerf, margin);

  function addStock(preset?: StockPreset) {
    const s = preset ?? { name: 'Custom', length: 96, width: 48 };
    setStocks([...stocks, {
      id: Date.now(), name: s.name, l: s.length, w: s.width, t: s.thickness ?? 0,
      qty: 1, mat: stockMaterial(s.name),
    }]);
  }

  async function run() {
    if (issue || busy || !form.current?.reportValidity()) return;
    setCompleted(null);
    const output = await optimize(stocks, cuts, kerf, margin);
    if (output) setCompleted({ inputs, result: output });
  }

  function openSave() {
    if (issue || !form.current?.reportValidity()) return;
    if (!session) {
      router.push('/login?callbackUrl=/cut-list/layout');
      return;
    }
    setSaveError('');
    dialog.current?.showModal();
  }

  async function saveProject() {
    if (!projectName.trim() || issue || saving || !form.current?.reportValidity()) return;
    setSaving(true);
    setSaveError('');
    try {
      // Project rows receive durable ids. Map every instance in the exact
      // layout that was reviewed to its new key before saving it.
      const keyMap = new Map<string, string>();
      const savedCuts = cuts.map(c => {
        const id = createId();
        for (let index = 0; index < c.qty; index++) {
          keyMap.set(makeInstanceKey(c.dbId ?? c.id, index), makeInstanceKey(id, index));
        }
        return dimensionsFromLayout({
          id, label: c.label.trim(), l: c.l, w: c.w, t: c.t ?? 0, qty: c.qty, mat: c.mat,
        }, units);
      });
      const planInches = result && savePlan(result).map(sheet => ({
        ...sheet, name: sheet.name.trim(),
        cuts: sheet.cuts.map(c => ({ ...c, instanceKey: keyMap.get(c.instanceKey)! })),
      }));
      const res = await fetch('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: projectName.trim(),
          units,
          kerf: layoutDimension(kerf, 'in', units),
          layoutPadding: layoutDimension(margin, 'in', units),
          layoutHasActive: !!result,
          stocks: stocks.map(s => dimensionsFromLayout({
            name: s.name.trim(), l: s.l, w: s.w, t: s.t ?? 0, qty: s.qty, mat: s.mat,
          }, units)),
          cuts: savedCuts,
          planInches: planInches ?? undefined,
        }),
      });
      if (!res.ok) {
        setSaveError(res.status === 401 ? 'Your session expired. Sign in again to save.' :
          'Couldn’t save this project. Your draft is still here. Please try again.');
        return;
      }
      const project = await res.json();
      dialog.current?.close();
      router.push('/projects/' + project.id + (result ? '/layout' : ''));
    } catch {
      setSaveError('Couldn’t reach the server. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  }

  return <div className="py-6 sm:py-10">
    <dialog ref={dialog} aria-labelledby="save-title" className="app-card m-auto w-[min(90vw,380px)] p-6 backdrop:bg-black/40"
      onCancel={event => { if (saving) event.preventDefault(); }}>
      <form onSubmit={event => { event.preventDefault(); void saveProject(); }}>
        <h2 id="save-title" className="mb-4 text-lg font-semibold">Save this cut plan</h2>
        <label className="text-sm">Project name
          <input className="app-input mt-1 w-full" required maxLength={200} disabled={saving}
            value={projectName} onChange={event => setProjectName(event.target.value)} />
        </label>
        {(saveError || issue) && <p className="mt-3 text-sm text-red-700" role="alert">{saveError || issue}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button className="app-button-secondary" type="button" disabled={saving} onClick={() => dialog.current?.close()}>Cancel</button>
          <button className="app-button-primary" type="submit" disabled={!!issue || saving || !projectName.trim()}>
            {saving ? 'Saving…' : 'Save project'}
          </button>
        </div>
      </form>
    </dialog>
    <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div>
        <h1 className="text-3xl tracking-[-0.04em]">Quick layout</h1>
        <p className="mt-2 text-sm text-[var(--muted)]">Your stock, parts and settings stay in this browser until you save a project.</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <UnitToggle value={units} onChange={unit => { if (form.current?.reportValidity()) setUnits(unit); }} />
        <button type="button" disabled={!!issue || busy} onClick={openSave} className="app-button-secondary">
          {session ? 'Save as project' : 'Sign in to save'}
        </button>
      </div>
    </header>
    <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(400px,460px)_minmax(0,1fr)]">
      <form ref={form} onSubmit={event => { event.preventDefault(); void run(); }}
        className="min-w-0 space-y-4">
        <fieldset onInput={() => setCompleted(null)} disabled={busy} className="min-w-0 space-y-4 disabled:opacity-65">
          <section className="app-card p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">Stock <span className="text-xs font-normal text-[var(--muted)]">({units})</span></h2>
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <select aria-label="Add stock preset" defaultValue="" className="app-input min-w-0 max-w-full text-xs"
                  onChange={event => {
                    const preset = STOCK_PRESETS.find(p => p.name === event.target.value);
                    if (preset) addStock(preset);
                    event.target.value = '';
                  }}>
                  <option value="">+ Preset</option>
                  {STOCK_PRESETS.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
                </select>
                <button type="button" className={smallButton} onClick={() => addStock()}>+ Custom</button>
              </div>
            </div>
            <RowEditor rows={stocks} units={units} detailed={detailed} update={setStocks} />
          </section>
          <section className="app-card p-3 sm:p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">Parts <span className="text-xs font-normal text-[var(--muted)]">({units})</span></h2>
              <button type="button" className={smallButton}
                onClick={() => setCuts([...cuts, { id: Date.now(), label: 'Part ' + (cuts.length + 1),
                  l: 12, w: 12, t: 0, qty: 1, mat: '' }])}>+ Add part</button>
            </div>
            <RowEditor rows={cuts} units={units} detailed={detailed} update={setCuts} />
          </section>
          <section className="app-card space-y-3 p-3 sm:p-4">
            <h2 className="text-base font-semibold">Cut settings</h2>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <label className="min-w-0">Blade kerf ({units})
                <NumberField key={kerfPreset} units={units} allowZero value={kerf} label="Blade kerf" onChange={setKerf} />
              </label>
              <label className="min-w-0">Sheet margin ({units})
                <NumberField key={marginPreset} units={units} allowZero value={margin} label="Sheet margin" onChange={setMargin} />
              </label>
              <div className="flex flex-wrap gap-1.5">
                {KERF_PRESETS.map(k => <button type="button" key={k.value}
                  className="border border-[var(--line)] px-2 py-1 text-xs aria-pressed:bg-black aria-pressed:text-white"
                  aria-pressed={kerf === k.value} onClick={() => { setKerf(k.value); setKerfPreset(v => v + 1); }}>
                  {units === 'in' ? k.label : format(k.value, units)}
                </button>)}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[0, 0.25, 0.5, 0.75, 1].map(p => <button type="button" key={p}
                  className="border border-[var(--line)] px-2 py-1 text-xs aria-pressed:bg-black aria-pressed:text-white"
                  aria-pressed={margin === p} onClick={() => { setMargin(p); setMarginPreset(v => v + 1); }}>
                  {p ? format(p, units) : 'None'}
                </button>)}
              </div>
            </div>
            <p className="text-xs leading-5 text-[var(--muted)]">Kerf separates parts. The margin keeps all four edges clear.</p>
          </section>
        </fieldset>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={detailed}
            onChange={event => { if (event.target.checked || form.current?.reportValidity()) setDetailed(event.target.checked); }} />Material and thickness</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={showLabels}
            onChange={event => setShowLabels(event.target.checked)} />Show labels</label>
        </div>
        {detailed && <p className="text-xs text-[var(--muted)]">A thickness of zero accepts any thickness.</p>}
        {(issue || error) && <p role="alert" className="text-sm text-red-700">{issue || error}</p>}
        {busy
          ? <button type="button" className="app-button-secondary w-full" onClick={() => cancel()}>Cancel optimization</button>
          : <button type="submit" disabled={!!issue} className="app-button-primary w-full">Create cut layout</button>}
      </form>
      {result
        ? <Results result={result} units={units} showLabels={showLabels} />
        : <div className="flex min-h-48 items-center justify-center border border-dashed border-[var(--line)] bg-[var(--soft)] p-6 text-center lg:min-h-[480px]">
          <div className="max-w-xs" role="status">
            <h2 className="text-lg">{busy ? 'Calculating layout…' : 'Your layout will appear here'}</h2>
            <p className="mt-2 text-sm leading-6 text-[var(--muted)]">{busy
              ? 'Comparing ways to fit your parts on the available sheets.'
              : 'Create a layout to check fit, review each sheet and download a PDF, CSV or SVG.'}</p>
          </div>
        </div>}
    </div>
  </div>;
}
