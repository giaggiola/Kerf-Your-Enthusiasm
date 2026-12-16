'use client';

import { use, useCallback, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { StepSidebar } from '@/components/step/StepSidebar';
import { StepPreviewPanel } from '@/components/step/StepPreviewPanel';
import { StepScene } from './StepScene';
import { useStepFiles } from './useStepFiles';
import { checked, mapBodies, StepRequests } from '../domain/requests';
import { confirmIncluded, dxfFilename, partForFace, selectFace, type SessionData } from '../domain/step';

export default function StepWorkspacePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <StepWorkspace key={id} id={id} />;
}

function StepWorkspace({ id }: { id: string }) {
  const router = useRouter();
  const {
    projectName, projectUnits, units, setUnits,
    sessions, setSessions, activeIdx, setActiveIdx, activeSession, updateActiveSession,
    restoring, restoreError, unavailable, saveError, save, upload, remove,
  } = useStepFiles(id);
  const [requests] = useState(() => new StepRequests());
  const fileInput = useRef<HTMLInputElement>(null);
  const [addingNew, setAddingNew] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [previewWidth, setPreviewWidth] = useState(340);
  const busy = !!progress;
  const projectUrl = `/projects/${id}`;

  const onSelectFace = useCallback((row: number, face: number) => {
    updateActiveSession(session => selectFace(session, row, face));
  }, [updateActiveSession]);

  async function run(message: string, operation: () => Promise<void>) {
    if (busy) return;
    setError('');
    setProgress(message);
    try {
      await operation();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Please try again.');
    } finally {
      setProgress('');
    }
  }

  function handleFiles(files: File[]) {
    if (!files.length) return;
    void run('Uploading…', async () => {
      const uploaded: SessionData[] = [];
      const issues: string[] = [];
      for (const [index, file] of files.entries()) {
        if (!/\.(step|stp)$/i.test(file.name)) {
          issues.push(`${file.name} requires a .step or .stp extension.`);
          continue;
        }
        setProgress(`Parsing ${index + 1} of ${files.length} · ${file.name}…`);
        try {
          uploaded.push(await upload(file));
        } catch (e) {
          issues.push(`${file.name} · ${e instanceof Error ? e.message : 'Upload failed'}`);
        }
      }
      if (uploaded.length) {
        setSessions(prev => [...prev, ...uploaded]);
        setActiveIdx(sessions.length + uploaded.length - 1);
        setAddingNew(false);
      }
      setError(issues.join(' '));
    });
  }

  function addParts() {
    void run('Preparing parts…', async () => {
      const { stepFileId, sessionId, bodyStates } = activeSession;
      const confirmed = bodyStates.filter(bs => bs.included && bs.confirmed);
      let prepared = 0;
      const cuts = await mapBodies(confirmed, async bs => {
        if (!bs.face) throw new Error(`Choose a flat face for ${bs.name}.`);
        const preview = await requests.preview(sessionId, bs.body.index, bs.face.index)
          .catch(() => { throw new Error(`Could not prepare ${bs.name}. Review its cut face and try again.`); });
        setProgress(`Prepared ${++prepared} of ${confirmed.length} parts…`);
        return partForFace(stepFileId, bs, preview.face_dims_mm, projectUnits);
      });
      if (!await save()) return;
      const res = await checked(await fetch(`/api/v1/projects/${id}/cuts`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cuts }),
      }), 'Could not add parts');
      const { added } = await res.json();
      if (!added) {
        setError('These parts are already in the cut list.');
        return;
      }
      router.push(projectUrl);
    });
  }

  function exportDxfs() {
    void run('Preparing DXFs…', async () => {
      const { sessionId, filename, bodyStates } = activeSession;
      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();
      const names = new Set<string>();
      const included = bodyStates.filter(bs => bs.included);
      for (const [index, bs] of included.entries()) {
        if (!bs.face) throw new Error(`Choose a flat face for ${bs.name}.`);
        setProgress(`Exporting DXF ${index + 1} of ${included.length}…`);
        const res = await checked(await fetch('/api/v1/step/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: sessionId, body_index: bs.body.index, body_name: bs.name, face_index: bs.face.index,
          }),
        }), `Could not export ${bs.name}`);
        zip.file(dxfFilename(bs.name, names), await res.blob());
      }
      const url = URL.createObjectURL(await zip.generateAsync({ type: 'blob' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${filename.replace(/\.(step|stp)$/i, '')}_dxfs.zip`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  if (restoring) return (
    <div className="grid h-full place-items-center text-sm text-neutral-600" role="status">Restoring your STEP workspace…</div>
  );

  const notices = (
    <div className="max-h-32 shrink-0 overflow-auto text-sm">
      {unavailable.length > 0 && (
        <div className="bg-amber-50 px-4 py-2 text-amber-950" role="alert">
          Could not open {unavailable.join(', ')}. Your saved files have been kept.{' '}
          <button className="underline" disabled={busy} onClick={async () => { if (await save()) window.location.reload(); }}>Retry</button>
        </div>
      )}
      {saveError && (
        <div className="bg-red-50 px-4 py-2 text-red-900" role="alert">
          {saveError} <button className="underline" disabled={busy} onClick={save}>Retry save</button>
        </div>
      )}
      {error && (
        <div className="break-words bg-amber-50 px-4 py-2 text-amber-950" role="alert">
          {error} <button className="underline" onClick={() => setError('')}>Dismiss</button>
        </div>
      )}
      {busy && <div className="truncate border-b border-neutral-200 bg-white px-4 py-2" role="status">{progress}</div>}
    </div>
  );

  const dropzone = (
    <div
      onDrop={e => { e.preventDefault(); setDragOver(false); handleFiles(Array.from(e.dataTransfer.files)); }}
      onDragOver={e => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
    >
      <button
        type="button" disabled={busy} aria-label="Choose STEP files"
        onClick={() => fileInput.current?.click()}
        className={`w-full border border-dashed px-6 py-14 text-center hover:border-black hover:bg-neutral-50 ${dragOver ? 'border-black bg-neutral-100' : 'border-neutral-400 bg-white'}`}
      >
        <span className="block font-medium">Drop STEP files here</span>
        <span className="mt-1 block text-sm text-neutral-600">or browse your computer · .step and .stp supported</span>
      </button>
      <input ref={fileInput} type="file" accept=".step,.stp" multiple hidden disabled={busy} onChange={e => {
        handleFiles(Array.from(e.target.files ?? []));
        e.target.value = '';
      }} />
    </div>
  );

  if (!activeSession) return (
    <div className="mx-auto max-w-3xl px-5 py-10 sm:py-14">
      <Link href={projectUrl} className="mb-8 inline-flex gap-2 text-sm text-neutral-600 hover:text-black">← {projectName}</Link>
      <p className="app-eyebrow">Import 3D</p>
      <h1 className="mt-2 text-3xl font-normal tracking-[-0.04em]">Choose your parts</h1>
      {restoreError ? (
        <p role="alert" className="mt-4 text-sm">
          {restoreError} <button className="underline" onClick={() => window.location.reload()}>Retry</button>
        </p>
      ) : (
        <>
          <p className="mb-8 mt-3 text-sm leading-6 text-neutral-600">
            Upload a STEP model, then confirm the flat face of each part.
          </p>
          {notices}
          {dropzone}
        </>
      )}
    </div>
  );

  const { bodyStates, selectedBodyIdx } = activeSession;
  const confirmed = bodyStates.filter(bs => bs.included && bs.confirmed).length;
  const part = bodyStates[selectedBodyIdx];

  function onToggle(row: number) {
    updateActiveSession(s => ({
      bodyStates: s.bodyStates.map((bs, i) => i === row && bs.face ? { ...bs, included: !bs.included } : bs),
    }));
  }

  return (
    <div className="flex h-full flex-col overflow-hidden" aria-busy={busy}>
      <div className="shrink-0 border-b border-[var(--line)]" inert={busy}>
        <div className="flex min-h-16 flex-wrap items-center justify-between gap-2 px-4 py-2 lg:px-6">
          <div className="flex min-w-0 flex-1 basis-full items-center gap-3 sm:basis-32">
            <button className="h-9 w-9 shrink-0 border border-[var(--line)] hover:bg-neutral-100" aria-label="Back to project"
              onClick={() => void run('Saving…', async () => { if (await save()) router.push(projectUrl); })}>←</button>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{projectName}</p>
              <p className="text-xs text-neutral-600">Import 3D</p>
            </div>
          </div>
          {addingNew ? (
            <button onClick={() => { setAddingNew(false); setError(''); }} className="app-button-secondary">Cancel upload</button>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={exportDxfs} disabled={!bodyStates.some(bs => bs.included)}
                className="app-button-secondary" title="Export every included part in this file">Export DXFs</button>
              <button onClick={addParts} disabled={!confirmed} className="app-button-primary">
                Add {confirmed || ''} part{confirmed === 1 ? '' : 's'} →
              </button>
            </div>
          )}
        </div>

        <div className="flex min-h-11 items-center gap-3 text-xs border-t border-[var(--line)] px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto py-1.5">
            {sessions.map((s, i) => (
              <div key={s.stepFileId} className={`flex shrink-0 items-center gap-1 border px-2 text-xs ${i === activeIdx && !addingNew ? 'border-black bg-black text-white' : 'border-neutral-300 text-neutral-600 hover:border-neutral-500'}`}>
                <button onClick={() => { setActiveIdx(i); setAddingNew(false); setError(''); }}
                  title={s.filename} aria-pressed={i === activeIdx && !addingNew} className="max-w-44 truncate py-1.5">
                  {s.filename}
                </button>
                <button aria-label={`Remove ${s.filename}`} title="Remove this STEP file" className="h-6 w-6 hover:bg-neutral-400/30"
                  onClick={() => { if (window.confirm(`Remove ${s.filename} from this project?`)) void run('Removing file…', () => remove(i)); }}>
                  ×
                </button>
              </div>
            ))}
          </div>
          <button onClick={() => { setAddingNew(true); setError(''); }} disabled={addingNew}
            className="shrink-0 border border-dashed border-neutral-400 px-2.5 py-1.5 text-xs hover:bg-neutral-100">
            + Add STEP
          </button>
        </div>
      </div>

      {notices}

      {addingNew ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="w-full max-w-xl">{dropzone}</div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden" inert={busy}>
          <div className="h-56 w-full shrink-0 overflow-hidden border-b border-[var(--line)] lg:h-auto lg:w-56 lg:border-b-0 lg:border-r xl:w-64">
            <StepSidebar
              key={activeSession.stepFileId}
              bodyStates={bodyStates} selectedIndex={selectedBodyIdx}
              onSelect={i => updateActiveSession({ selectedBodyIdx: i })}
              onConfirmAll={() => updateActiveSession(s => ({ bodyStates: confirmIncluded(s.bodyStates) }))}
              onToggle={onToggle}
              onRename={(row, name) => updateActiveSession(s => ({
                bodyStates: s.bodyStates.map((bs, i) => i === row ? { ...bs, name } : bs),
              }))}
            />
          </div>
          <div className="relative min-h-[360px] min-w-0 flex-1 bg-neutral-100 lg:min-h-0">
            <StepScene key={activeSession.sessionId} session={activeSession} requests={requests} onSelectFace={onSelectFace} />
          </div>
          <div
            className="hidden w-[5px] shrink-0 cursor-col-resize touch-none select-none bg-neutral-200 hover:bg-neutral-400 lg:block"
            onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={e => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                setPreviewWidth(Math.max(280, Math.min(640, window.innerWidth - e.clientX)));
              }
            }}
          />
          <div style={{ '--preview-width': `${previewWidth}px` } as React.CSSProperties}
            className="flex min-h-[460px] w-full shrink-0 flex-col overflow-y-auto border-t border-[var(--line)] p-4 lg:min-h-0 lg:w-[min(var(--preview-width),37%)] lg:border-t-0">
            <div className="mb-3 flex shrink-0 items-center justify-between gap-2">
              <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-neutral-600">Selected part</p>
              <div className="flex border border-neutral-300 text-xs">
                {(['mm', 'in'] as const).map(unit => (
                  <button key={unit} onClick={() => setUnits(unit)} aria-pressed={units === unit}
                    className="px-2.5 py-1.5 hover:bg-neutral-100 aria-pressed:bg-black aria-pressed:text-white">{unit}</button>
                ))}
              </div>
            </div>
            <p className="mb-3 truncate text-sm font-medium" title={part.name}>{part.name}</p>
            <div className="min-h-72 flex-1">
              <StepPreviewPanel requests={requests} sessionId={activeSession.sessionId} part={part} units={units}
                onFaceSelected={face => onSelectFace(selectedBodyIdx, face)} />
            </div>
            {part.face && (
              <div className="mt-3 flex shrink-0 items-center gap-2">
                {!part.included ? (
                  <button className="app-button-secondary w-full" onClick={() => onToggle(selectedBodyIdx)}>Include part</button>
                ) : part.confirmed ? (
                  <span className="flex h-9 w-full items-center justify-center gap-1 bg-neutral-100 text-xs">
                    ✓ Face confirmed
                  </span>
                ) : (
                  <button className="app-button-primary w-full" onClick={() => onSelectFace(selectedBodyIdx, part.face!.index)}>
                    Confirm face
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
