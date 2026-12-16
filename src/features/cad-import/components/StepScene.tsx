'use client';

import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import type { SessionData } from '../domain/step';
import type { BodyMeshData } from '../domain/mesh';
import type { StepRequests } from '../domain/requests';

const StepViewer3D = dynamic(
  () => import('@/components/step/StepViewer3D').then(m => m.StepViewer3D),
  { ssr: false, loading: () => <div className="grid h-full place-items-center text-sm text-neutral-500">Loading 3D…</div> },
);

interface Props {
  session: SessionData;
  requests: StepRequests;
  onSelectFace: (row: number, faceIdx: number) => void;
}

export function StepScene({ session, requests, onSelectFace }: Props) {
  const { sessionId, bodyStates, selectedBodyIdx } = session;
  const [mesh, setMesh] = useState<BodyMeshData[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void requests.mesh(sessionId, controller.signal)
      .then(data => { if (!controller.signal.aborted) setMesh(data); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Mesh unavailable'); });
    return () => controller.abort();
  }, [requests, sessionId, attempt]);

  if (mesh) return (
    <StepViewer3D
      meshData={mesh} bodyStates={bodyStates} selectedBodyIdx={selectedBodyIdx}
      onSelectFace={onSelectFace}
    />
  );

  return (
    <div className="grid h-full place-items-center px-3 text-center text-sm text-neutral-600">
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button className="mt-2 underline" onClick={() => { setError(''); setAttempt(n => n + 1); }}>Retry 3D preview</button>
        </div>
      ) : <span role="status" className="animate-pulse">Building 3D preview…</span>}
    </div>
  );
}
