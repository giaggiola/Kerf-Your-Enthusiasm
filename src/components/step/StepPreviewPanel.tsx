'use client';

import { useState, useEffect } from 'react';
import { SvgPreview } from './SvgPreview';
import { MM_PER_INCH, mmToIn } from '@/lib/unit-utils';
import type { UnitSystem } from '@/types';
import type { BodyState } from '@/features/cad-import/domain/step';
import type { Projection, StepRequests } from '@/features/cad-import/domain/requests';

interface Props {
  requests: StepRequests;
  sessionId: string;
  part: BodyState;
  units: UnitSystem;
  onFaceSelected: (faceIndex: number) => void;
}

function fmt(value: number, units: UnitSystem): string {
  return units === 'mm' ? value.toFixed(1) : mmToIn(value).toFixed(3);
}

function area(mm2: number, units: UnitSystem) {
  return units === 'mm' ? `${(mm2 / 100).toFixed(1)} cm²` : `${(mm2 / (MM_PER_INCH ** 2)).toFixed(2)} in²`;
}

// The parent keys this result by file, body and face. A delayed result can
// never appear beneath a different face's label, including during a tab switch.
function ProjectionView({ sessionId, requests, body, face, units }: Pick<Props, 'sessionId' | 'requests' | 'units'> & {
  body: number;
  face: number;
}) {
  const [data, setData] = useState<Projection | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void requests.preview(sessionId, body, face, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Preview failed'); });
    return () => controller.abort();
  }, [sessionId, requests, body, face, attempt]);

  return (
    <>
      <div className="flex min-h-32 flex-1 items-center justify-center overflow-hidden border border-[var(--line)] bg-[#fafafa] p-2">
        {error ? (
          <div className="text-center text-xs text-neutral-600" role="alert">
            {error}
            <button className="mx-auto mt-1 block underline" onClick={() => { setError(''); setAttempt(n => n + 1); }}>Retry preview</button>
          </div>
        ) : data ? (
          <SvgPreview edgeData={data} />
        ) : (
          <span className="text-sm text-[var(--muted)]" role="status">Projecting face…</span>
        )}
      </div>
      <dl className="grid shrink-0 grid-cols-3 gap-px border border-[var(--line)] bg-[var(--line)] text-xs" aria-live="polite">
        {['Length', 'Width', 'Thickness'].map((label, i) => (
          <div key={label} className="bg-white px-2 py-2.5">
            <dt className="text-[11px] text-[var(--muted)]">{label}</dt>
            <dd className="mt-1 tabular-nums">{data ? `${fmt(data.face_dims_mm[i], units)} ${units}` : '—'}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function StepPreviewPanel({ sessionId, requests, part, units, onFaceSelected }: Props) {
  const { body, face } = part;
  if (!face) {
    return <p className="text-sm text-[var(--muted)]">This solid has no flat faces. It cannot be cut from sheet stock.</p>;
  }
  const planar = body.faces.filter(f => f.is_planar);
  const position = planar.findIndex(f => f.index === face.index);
  const largest = planar.find(f => f.is_top_face);
  const small = largest && face.index !== largest.index && face.area < largest.area * 0.25;
  const step = (delta: number) => onFaceSelected(planar[(position + delta + planar.length) % planar.length].index);
  const disableStep = planar.length <= 1 || !part.included;

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex shrink-0 items-center gap-1.5 text-xs">
        <button
          type="button" onClick={() => step(-1)} disabled={disableStep}
          aria-label="Previous planar face" title="Previous planar face"
          className="h-9 w-9 shrink-0 border border-[var(--line)] hover:bg-neutral-100 disabled:opacity-40"
        >←</button>
        <select
          value={face.index} onChange={e => onFaceSelected(Number(e.target.value))}
          aria-label="Cut face" disabled={disableStep}
          className="h-9 min-w-0 flex-1 border border-[var(--line)] bg-white px-2"
        >
          {planar.map((item, i) => (
            <option key={item.index} value={item.index}>
              Face {i + 1} of {planar.length} · {area(item.area, units)}{item.is_top_face ? ' · Largest' : ''}
            </option>
          ))}
        </select>
        <button
          type="button" onClick={() => step(1)} disabled={disableStep}
          aria-label="Next planar face" title="Next planar face"
          className="h-9 w-9 shrink-0 border border-[var(--line)] hover:bg-neutral-100 disabled:opacity-40"
        >→</button>
      </div>
      {small && part.included && (
        <div className="flex flex-wrap items-center justify-between gap-1 border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
          <span>This may be a small end face.</span>
          <button type="button" onClick={() => onFaceSelected(largest.index)} className="font-medium underline">
            Use largest face
          </button>
        </div>
      )}
      <ProjectionView
        key={`${sessionId}:${body.index}:${face.index}`}
        sessionId={sessionId} requests={requests} body={body.index} face={face.index} units={units}
      />
    </div>
  );
}
