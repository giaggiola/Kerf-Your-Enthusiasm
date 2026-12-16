import type { DxfEdge } from '@/components/step/DxfPreviewCanvas';
import type { BodyMeshData } from './mesh';
import { serializeSession, type SessionData } from './step';

export interface Projection {
  edges: DxfEdge[];
  face_dims_mm: [number, number, number];
}

export async function checked(response: Response, message: string) {
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const reason = error?.detail ?? error?.error;
    throw new Error(typeof reason === 'string' ? reason : `${message} (${response.status})`);
  }
  return response;
}

// Cache only successful responses, scoped to an open project. Never let an old,
// aborted tab request populate another tab or evict its geometry.
function remember<T>(cache: Map<string, T>, limit: number, key: string, value: T) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
  return value;
}

export class StepRequests {
  private meshes = new Map<string, BodyMeshData[]>();
  private previews = new Map<string, Projection>();

  async mesh(sid: string, signal: AbortSignal): Promise<BodyMeshData[]> {
    const cached = this.meshes.get(sid);
    if (cached) return cached;
    const response = await checked(await fetch(`/api/v1/step/${sid}/mesh`, { signal }), '3D preview failed');
    const { bodies }: { bodies: BodyMeshData[] } = await response.json();
    signal.throwIfAborted();
    if (!bodies?.some(body => body.face_meshes?.some(face => face.indices?.length))) {
      throw new Error('No triangles available for this model.');
    }
    return remember(this.meshes, 2, sid, bodies);
  }

  async preview(sid: string, body: number, face: number, signal?: AbortSignal): Promise<Projection> {
    const key = `${sid}:${body}:${face}`;
    const cached = this.previews.get(key);
    if (cached) return cached;
    // Meshes, previews, saved cuts and DXF export all use the exact OCC face ID.
    // Centroid matching is ambiguous for e.g. concentric coplanar faces.
    const response = await checked(await fetch(`/api/v1/step/${sid}/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body_index: body, face_index: face }),
      signal,
    }), 'Projection failed');
    const data: Projection = await response.json();
    signal?.throwIfAborted();
    if (!data.edges?.length || data.face_dims_mm?.length !== 3 ||
        !data.face_dims_mm.every(v => Number.isFinite(v) && v > 0)) {
      throw new Error('No usable cutting dimensions. Choose another flat face.');
    }
    return remember(this.previews, 32, key, data);
  }
}

// Multiple tabs here are STEP files. Persist only changed files, in order, so
// a slow autosave can never undo a newer selection or race the add operation.
export class WorkspaceSaves {
  private saved = new Map<string, SessionData>();
  private activeId?: string;
  private pending = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private projectId: string) {}

  restored(sessions: SessionData[], activeId?: string) {
    this.saved = new Map(sessions.map(session => [session.stepFileId, session]));
    this.activeId = activeId;
  }

  dirty(sessions: SessionData[], activeId?: string) {
    return !!this.pending || (!!activeId && this.activeId !== activeId) ||
      sessions.some(session => this.saved.get(session.stepFileId) !== session);
  }

  save(sessions: SessionData[], activeId?: string) {
    const url = `/api/v1/projects/${this.projectId}`;
    this.pending++;
    const job = this.tail.then(async () => {
      const headers = { 'Content-Type': 'application/json' };
      for (const session of sessions) {
        if (this.saved.get(session.stepFileId) === session) continue;
        await checked(await fetch(`${url}/step-files/${session.stepFileId}`, {
          method: 'PATCH', headers, body: JSON.stringify(serializeSession(session)),
        }), `Could not save ${session.filename}`);
        this.saved.set(session.stepFileId, session);
      }
      if (activeId && this.activeId !== activeId) {
        await checked(await fetch(url, {
          method: 'PUT', headers, body: JSON.stringify({ stepActiveFileId: activeId }),
        }), 'Could not save active file');
        this.activeId = activeId;
      }
    }).finally(() => { this.pending--; });
    this.tail = job.catch(() => {}); // Return failures to the caller but permit retries.
    return job;
  }
}

// Bound work sent to the CAD kernel while preserving the source order.
export async function mapBodies<T, R>(items: T[], task: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]);
      } catch (error) {
        next = items.length;
        throw error;
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(items.length, 3) }, worker));
  const failure = settled.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results;
}
