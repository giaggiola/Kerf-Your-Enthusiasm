import { mmToIn } from '@/lib/unit-utils';
import type { UnitSystem } from '@/types';

export interface StepBody {
  index: number;
  name: string;
  folder_path: string[];
  face_count: number;
  faces: StepFace[];
  bbox_mm: [number, number, number] | null;
}

export interface StepFace {
  index: number;
  is_planar: boolean;
  normal: [number, number, number] | null;
  centroid: [number, number, number] | null;
  area: number;
  is_top_face?: boolean;
}

export interface BodyState {
  body: StepBody;
  name: string;
  included: boolean;
  confirmed: boolean;
  face?: StepFace;
}

export interface SessionData {
  stepFileId: string;
  sessionId: string;
  filename: string;
  bodyStates: BodyState[];
  selectedBodyIdx: number; // Row in this session, not the CAD body identifier
}

export interface StoredProjectStepFile {
  id: string;
  sessionId: string | null;
  filename: string;
  sortOrder: number;
  selectedBodyIndex: number;
  bodyState: Array<{
    bodyIndex: number;
    name: string;
    included: boolean;
    confirmed: boolean;
    selectedFaceIndex?: number;
  }>;
}

export function buildSession(seed: StoredProjectStepFile, bodies: StepBody[]): SessionData {
  if (!seed.sessionId || !bodies?.length) throw new Error('No solid bodies found.');
  const storedById = new Map(seed.bodyState.map(state => [state.bodyIndex, state]));
  const bodyStates = bodies.map(body => {
    const stored = storedById.get(body.index);
    const planar = body.faces.filter(face => face.is_planar);
    const selected = planar.find(face => face.index === stored?.selectedFaceIndex);
    const face = selected ?? planar.find(face => face.is_top_face) ?? planar[0];
    // A missing/curved saved face must never silently confirm another face.
    const valid = !!selected || (stored?.selectedFaceIndex === undefined && !!face);
    return {
      body,
      face,
      name: stored?.name || body.name,
      included: !!face && (stored?.included ?? true),
      confirmed: valid && !!stored?.confirmed,
    };
  });

  return {
    stepFileId: seed.id,
    sessionId: seed.sessionId,
    filename: seed.filename,
    bodyStates,
    selectedBodyIdx: Math.max(0, bodyStates.findIndex(bs => bs.body.index === seed.selectedBodyIndex)),
  };
}

export function serializeSession(session: SessionData) {
  return {
    selectedBodyIndex: session.bodyStates[session.selectedBodyIdx].body.index,
    bodyState: session.bodyStates.map(({ body, face, name, included, confirmed }) => ({
      bodyIndex: body.index,
      name,
      included,
      confirmed,
      selectedFaceIndex: face?.index,
    })),
  };
}

export function selectFace(session: SessionData, row: number, faceIndex: number): SessionData {
  const state = session.bodyStates[row];
  const face = state?.body.faces.find(f => f.index === faceIndex && f.is_planar);
  if (!state?.included || !face) return session;
  return {
    ...session,
    selectedBodyIdx: row,
    bodyStates: session.bodyStates.map((bs, i) => i === row ? { ...bs, face, confirmed: true } : bs),
  };
}

export function confirmIncluded(states: BodyState[]): BodyState[] {
  return states.map(bs => bs.included && bs.face ? { ...bs, confirmed: true } : bs);
}

export function openSource(session: SessionData, params: URLSearchParams): SessionData {
  if (session.stepFileId !== params.get('file') || !params.has('body')) return session;
  const row = session.bodyStates.findIndex(bs => bs.body.index === Number(params.get('body')));
  if (row < 0) return session;
  const next = { ...session, selectedBodyIdx: row };
  if (!params.has('face')) return next;
  const faceId = Number(params.get('face'));
  const state = session.bodyStates[row];
  const face = state.body.faces.find(f => f.is_planar && f.index === faceId);
  if (!face) return next;
  return {
    ...next,
    bodyStates: session.bodyStates.map((bs, i) => i === row ? { ...bs, face, confirmed: true } : bs),
  };
}

export function partForFace(stepFileId: string, bs: BodyState, dimensions: number[], units: UnitSystem) {
  if (!bs.face?.is_planar || !bs.included || !bs.confirmed ||
      dimensions?.length !== 3 || !dimensions.every(d => Number.isFinite(d) && d > 0)) {
    throw new Error(`Review the selected face and dimensions of ${bs.name}.`);
  }
  const [l, w, t] = units === 'mm' ? dimensions : dimensions.map(mmToIn);
  return {
    label: bs.name, l, w, t, qty: 1, mat: '',
    stepFileId, stepBodyIndex: bs.body.index, stepFaceIndex: bs.face.index,
  };
}

export function dxfFilename(name: string, used: Set<string>) {
  const base = name.replace(/[\\/*?:"<>|]/g, '_').replace(/[. ]+$/, '').trim() || 'Part';
  let file = `${base}.dxf`;
  for (let n = 2; used.has(file.toLowerCase()); n++) file = `${base} (${n}).dxf`;
  used.add(file.toLowerCase());
  return file;
}
