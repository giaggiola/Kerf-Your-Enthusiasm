'use client';

import { useState } from 'react';
import { UnitToggle } from '@/components/ui/UnitToggle';
import { MM_PER_INCH } from '@/lib/unit-utils';
import { Result } from '@/components/ui/Card';
import {
  toFraction, solveTriangle, type AngleMode,
  calculateFraction,
  calculateShelfSpacing,
  calculateTaperPerSide,
  calculateTaperAngle,
  calculateBoardFeet,
  estimateWoodMovement,
} from '@/lib/fraction-utils';
import { FRACTION_REFERENCE } from '@/lib/constants';
import {
  FractionState, UnitSystem,
  BoardFeetState,
  AngleState,
  ShelfState,
  TaperState,
} from '@/types';

const inputCls =
  'app-input w-full min-w-0 text-base sm:text-sm';
const PHI = (1 + Math.sqrt(5)) / 2;

const calculators = [
  { id: 'board-feet', name: 'Board Feet', desc: 'Calculate lumber volume and cost' },
  { id: 'fraction', name: 'Fraction Math', desc: 'Add, subtract, multiply, divide fractions' },
  { id: 'golden', name: 'Golden Ratio', desc: 'Find proportional dimensions using φ' },
  { id: 'angle', name: 'Angle & Slope', desc: 'Use rise and run or an angle and one side' },
  { id: 'shelf', name: 'Shelf Spacing', desc: 'Even shelf placement in a cabinet' },
  { id: 'taper', name: 'Taper Jig', desc: 'Calculate taper cuts for legs' },
  { id: 'reference', name: 'Fraction Reference', desc: 'Quick decimal-to-fraction lookup' },
  { id: 'movement', name: 'Wood Movement', desc: 'Estimate seasonal expansion' },
] as const;

type CalculatorId = (typeof calculators)[number]['id'];

function Field({ label, value, scale = 1, onChange }: {
  label: string; value: number; scale?: number; onChange: (n: number) => void;
}) {
  return (
    <label className="block min-w-0 text-xs text-slate-600">
      {label}
      <input type="number" step="any" className={inputCls + ' mt-1'}
        value={Number.isFinite(value) ? Number((value * scale).toPrecision(14)) : ''}
        onChange={e => onChange(e.currentTarget.valueAsNumber / scale)} />
    </label>
  );
}

function Warning({ children }: { children: string }) {
  return <p role="status" className="text-sm text-amber-900">{children}</p>;
}

export default function CalculatorsPage() {
  const [units, setUnits] = useState<UnitSystem>('in');
  const scale = units === 'mm' ? MM_PER_INCH : 1;
  const length = (n: number) => `${Number((n * scale).toFixed(3))} ${units}`;
  const dimension = (label: string, value: number, onChange: (n: number) => void) =>
    <Field label={`${label} (${units})`} value={value} scale={scale} onChange={onChange} />;
  const [active, setActive] = useState<CalculatorId>('board-feet');
  const [bf, setBf] = useState<BoardFeetState>({ t: 1, w: 6, l: 8, p: 8 });
  const [frac, setFrac] = useState<FractionState>({
    w1: 0,
    n1: 1,
    d1: 2,
    op: '+',
    w2: 0,
    n2: 1,
    d2: 4,
  });
  const [gold, setGold] = useState(100);
  const [angle, setAngle] = useState<AngleState>({ rise: 6, run: 12 });
  const [angleMode, setAngleMode] = useState<AngleMode>('rise-run');
  const [angleDegInput, setAngleDegInput] = useState(26.57);
  const [hypInput, setHypInput] = useState(13.42);
  const [shelf, setShelf] = useState<ShelfState>({ h: 72, n: 5, t: 0.75 });
  const [taper, setTaper] = useState<TaperState>({ top: 2, bot: 4, len: 24 });
  const [mvWidth, setMvWidth] = useState(12);
  const [mvMoisture, setMvMoisture] = useState(4);

  const bfVal = calculateBoardFeet(bf.t, bf.w, bf.l);
  const fracVal = calculateFraction(frac);
  const shelfSpace = calculateShelfSpacing(shelf.h, shelf.n, shelf.t);
  const taperSide = calculateTaperPerSide(taper.top, taper.bot);
  const taperAng = calculateTaperAngle(taper.top, taper.bot, taper.len);
  const woodMovement = estimateWoodMovement(mvWidth, mvMoisture);

  const triangle = solveTriangle(angleMode, angle.rise, angle.run, angleDegInput, hypInput);
  const activeCalc = calculators.find((c) => c.id === active)!;

  return (
    <div className="pt-6 flex flex-col lg:flex-row gap-6">
      {/* Sidebar Navigation */}
      <select className={inputCls + ' lg:hidden'} aria-label="Calculator" value={active}
        onChange={e => setActive(e.target.value as CalculatorId)}>
        {calculators.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <nav className="hidden lg:block lg:w-64 flex-shrink-0" aria-label="Calculators">
        <div className="bg-white rounded-md p-2 shadow-sm border border-slate-200 space-y-1">
          {calculators.map((calc) => (
            <button
              key={calc.id} aria-pressed={active === calc.id}
              onClick={() => setActive(calc.id)}
              className={`w-full text-left px-3 py-2.5 rounded transition-colors ${
                active === calc.id
                  ? 'bg-slate-100 text-slate-800 border-l-2 border-slate-600'
                  : 'text-slate-600 hover:bg-slate-50 hover:text-slate-800'
              }`}
            >
              <div className="font-medium text-sm">{calc.name}</div>
              <div className="text-xs text-slate-500 mt-0.5">{calc.desc}</div>
            </button>
          ))}
        </div>
      </nav>

      {/* Main Calculator Area */}
      <div className="flex-1 min-w-0 max-w-xl">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-medium">{activeCalc.name}</h1>
          {active !== 'fraction' && active !== 'reference' &&
            <UnitToggle value={units} onChange={setUnits} />}
        </div>
        <div className="app-card p-4 sm:p-6 space-y-4">
          <p className="text-sm text-slate-600">{activeCalc.desc}</p>
          {active === 'board-feet' && (
            <>
              <div className="grid grid-cols-2 gap-3">
                {dimension('Thickness', bf.t, t => setBf({ ...bf, t }))}
                {dimension('Width', bf.w, w => setBf({ ...bf, w }))}
                <Field label={units === 'mm' ? 'Length (mm)' : 'Length (ft)'} value={bf.l}
                  scale={units === 'mm' ? 12 * scale : 1} onChange={l => setBf({ ...bf, l })} />
                <Field label="Price ($/BF)" value={bf.p} onChange={p => setBf({ ...bf, p })} />
              </div>
              {bf.t > 0 && bf.w > 0 && bf.l > 0 && bf.p >= 0 && Number.isFinite(bfVal * bf.p) ? (
                <>
                  <Result label="Board feet" value={`${bfVal.toFixed(2)} BF`} />
                  <Result label="Total cost" value={`$${(bfVal * bf.p).toFixed(2)}`} />
                </>
              ) : <Warning>Enter positive dimensions and a price of zero or more.</Warning>}
            </>
          )}

          {active === 'fraction' && (
            <>
              {([1, 2] as const).map(i => (
                <div key={i}>
                  {i === 2 && (
                    <select aria-label="Operation" className={inputCls + ' mb-4'} value={frac.op}
                      onChange={e => setFrac({ ...frac, op: e.target.value as FractionState['op'] })}>
                      <option value="+">+ Add</option>
                      <option value="-">− Subtract</option>
                      <option value="×">× Multiply</option>
                      <option value="÷">÷ Divide</option>
                    </select>
                  )}
                  <fieldset className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    <legend className="sr-only">Number {i}</legend>
                    <Field label="Whole" value={frac[`w${i}`]} onChange={v => setFrac({ ...frac, [`w${i}`]: v })} />
                    <Field label="Numerator" value={frac[`n${i}`]} onChange={v => setFrac({ ...frac, [`n${i}`]: v })} />
                    <Field label="Denominator" value={frac[`d${i}`]} onChange={v => setFrac({ ...frac, [`d${i}`]: v })} />
                  </fieldset>
                </div>
              ))}
              {Number.isFinite(fracVal) ? (
                <>
                  <Result label="Nearest 1/32" value={toFraction(fracVal)} />
                  <Result label="Decimal" value={Number(fracVal.toFixed(6))} />
                </>
              ) : frac.op === '÷' && frac.w2 === 0 && frac.n2 === 0
                ? <Warning>Cannot divide by zero.</Warning>
                : <Warning>Use integers with positive denominators. Put the minus sign on the whole number for mixed fractions.</Warning>}
            </>
          )}

          {active === 'golden' && (
            <>
              {dimension('Known dimension', gold, setGold)}
              {gold > 0 && Number.isFinite(gold * PHI * scale) ? (
                <>
                  <Result label="Larger (× φ)" value={length(gold * PHI)} />
                  <Result label="Smaller (÷ φ)" value={length(gold / PHI)} />
                </>
              ) : <Warning>Enter a positive dimension.</Warning>}
            </>
          )}

          {active === 'angle' && (
            <>
              <select aria-label="Known measurements" className={inputCls} value={angleMode}
                onChange={e => setAngleMode(e.target.value as AngleMode)}>
                <option value="rise-run">Rise and run</option>
                <option value="angle-rise">Angle and rise</option>
                <option value="angle-run">Angle and run</option>
                <option value="angle-hyp">Angle and hypotenuse</option>
              </select>
              <div className="grid grid-cols-2 gap-3">
                {angleMode !== 'rise-run' && <Field label="Angle (°)" value={angleDegInput} onChange={setAngleDegInput} />}
                {(angleMode === 'rise-run' || angleMode === 'angle-rise') &&
                  dimension('Rise', angle.rise, rise => setAngle({ ...angle, rise }))}
                {(angleMode === 'rise-run' || angleMode === 'angle-run') &&
                  dimension('Run', angle.run, run => setAngle({ ...angle, run }))}
                {angleMode === 'angle-hyp' && dimension('Hypotenuse', hypInput, setHypInput)}
              </div>
              {triangle ? (
                <>
                  {angleMode === 'rise-run' && <Result label="Angle" value={`${triangle.angle.toFixed(2)}°`} />}
                  {angleMode !== 'rise-run' && angleMode !== 'angle-rise' && <Result label="Rise" value={length(triangle.rise)} />}
                  {angleMode !== 'rise-run' && angleMode !== 'angle-run' && <Result label="Run" value={length(triangle.run)} />}
                  {angleMode !== 'angle-hyp' && <Result label="Hypotenuse" value={length(triangle.hyp)} />}
                </>
              ) : <Warning>Enter positive sides and an angle strictly between 0° and 90°.</Warning>}
            </>
          )}

          {active === 'shelf' && (
            <>
              {dimension('Inside height', shelf.h, h => setShelf({ ...shelf, h }))}
              <Field label="Number of shelves" value={shelf.n} onChange={n => setShelf({ ...shelf, n })} />
              {dimension('Shelf thickness', shelf.t, t => setShelf({ ...shelf, t }))}
              {Number.isFinite(shelfSpace)
                ? <Result label={`Each of ${shelf.n + 1} openings`} value={length(shelfSpace)} />
                : <Warning>Use a positive whole shelf count and leave room for openings after subtracting shelf thickness.</Warning>}
            </>
          )}

          {active === 'taper' && (
            <>
              {dimension('Top width', taper.top, top => setTaper({ ...taper, top }))}
              {dimension('Bottom width', taper.bot, bot => setTaper({ ...taper, bot }))}
              {dimension('Length', taper.len, len => setTaper({ ...taper, len }))}
              {taper.top > 0 && taper.bot > 0 && taper.len > 0 ? (
                <>
                  <Result label="Taper per side" value={length(Math.abs(taperSide))} />
                  <Result label="Taper angle" value={`${Math.abs(taperAng).toFixed(2)}°`} />
                </>
              ) : <Warning>Enter positive widths and length.</Warning>}
            </>
          )}

          {active === 'reference' && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
              {FRACTION_REFERENCE.map(([f, d]) => (
                <div key={f} className="flex flex-wrap justify-between gap-1 bg-slate-50 p-2">
                  <span>{f}</span><span className="text-slate-600">{d}</span>
                </div>
              ))}
            </div>
          )}

          {active === 'movement' && (
            <>
              <p className="text-sm text-slate-600">Flat-sawn estimate using 0.25% movement per percentage point of moisture change. Actual movement varies by species and grain.</p>
              {dimension('Board width', mvWidth, setMvWidth)}
              <Field label="Moisture change (percentage points)" value={mvMoisture} onChange={setMvMoisture} />
              {mvWidth > 0 && Number.isFinite(woodMovement)
                ? <Result label="Estimated change" value={length(woodMovement)} />
                : <Warning>Enter a positive width and a moisture change.</Warning>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
