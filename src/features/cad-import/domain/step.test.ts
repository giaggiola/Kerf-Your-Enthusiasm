import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSession, confirmIncluded, dxfFilename, openSource, partForFace, selectFace, serializeSession,
  type StepBody, type StepFace,
} from './step';
import { mergeBody, triangleFace } from './mesh';
import { mapBodies, StepRequests, WorkspaceSaves } from './requests';

const faces: StepFace[] = [
  { index: 17, is_planar: false, normal: null, centroid: null, area: 2 },
  { index: 21, is_planar: true, normal: null, centroid: null, area: 5, is_top_face: true },
  { index: 0, is_planar: true, normal: null, centroid: null, area: 4 },
];
function body(index: number, allFaces = faces): StepBody {
  return { index, name: 'Shelf', folder_path: [], bbox_mm: null, faces: allFaces, face_count: allFaces.length };
}
const seed = {
  id: 'file', filename: 'cabinet.step', sessionId: 'session', sortOrder: 1, selectedBodyIndex: 12,
  bodyState: [
    { bodyIndex: 12, name: 'Rail', included: true, confirmed: true, selectedFaceIndex: 0 },
    { bodyIndex: 5, name: 'Shelf', included: true, confirmed: true, selectedFaceIndex: 17 },
    { bodyIndex: 8, name: 'Other', included: false, confirmed: false },
  ],
};
const session = buildSession(seed, [body(8), body(5), body(1, [faces[0]]), body(12)]);

test('restore uses CAD IDs, retains face zero, and never confirms a curved or stale stored face', () => {
  assert.equal(session.selectedBodyIdx, 3);
  assert.equal(session.bodyStates[3].face?.index, 0);
  assert.equal(session.bodyStates[3].name, 'Rail');
  assert.equal(session.bodyStates[1].face?.index, 21);
  assert.equal(session.bodyStates[1].confirmed, false);
  assert.deepEqual(session.bodyStates.map(s => s.included), [false, true, false, true]);
  assert.deepEqual(confirmIncluded(session.bodyStates).map(s => s.confirmed), [false, true, false, true]);
  assert.equal(selectFace(session, 1, 17), session);
  assert.equal(selectFace(session, 0, 21), session);
  assert.equal(selectFace(session, 3, 40), session);
  const updated = serializeSession(selectFace(session, 1, 0));
  assert.equal(updated.selectedBodyIndex, 5);
  assert.equal(updated.bodyState[1].selectedFaceIndex, 0);
  assert.equal(updated.bodyState[1].confirmed, true);
});

test('source links, display units and sparse IDs preserve exact cut provenance', () => {
  const reopened = openSource(session, new URLSearchParams('file=file&body=5&face=0'));
  assert.equal(reopened.selectedBodyIdx, 1);
  const selected = reopened.bodyStates[1];
  const cut = partForFace('file', selected, [50.8, 25.4, 12.7], 'in');
  assert.deepEqual([cut.l, cut.w, cut.t], [2, 1, 0.5]);
  assert.deepEqual([cut.stepFileId, cut.stepBodyIndex, cut.stepFaceIndex], ['file', 5, 0]);
  assert.equal(partForFace('file', selected, [50.8, 25.4, 12.7], 'mm').l, 50.8);
  for (const dims of [[1, 2], [3, 2, NaN], [3, 2, 0]]) {
    assert.throws(() => partForFace('file', selected, dims, 'in'));
  }
});

test('merged body retains triangle-to-face mapping across skipped faces and far world origins', () => {
  const far = 10 ** 9;
  const merged = mergeBody({ body_index: 12, face_meshes: [
    { face_index: 21, vertices: [far,0,0, far+1,0,0, far+1,1,0, far,1,0], indices: [0,1,2,0,2,3] },
    { face_index: 4, vertices: [], indices: [] },
    { face_index: 0, vertices: [far,0,0, far+1,0,0, far,1,0], indices: [0,1,2] },
  ] })!;
  assert.equal(merged.vertices[3], 1);
  assert.deepEqual(Array.from(merged.indices), [0,1,2,0,2,3,4,5,6]);
  assert.deepEqual([0,1,2,3].map(i => triangleFace(merged.ranges, i)?.faceIndex), [21,21,0,undefined]);
});

test('duplicate and path-like DXF labels never overwrite archive entries or create folders', () => {
  const names = new Set<string>();
  assert.deepEqual(
    ['Side', 'Side (2)', 'SIDE', 'Cabinet/Side', 'Cabinet\\Side'].map(name => dxfFilename(name, names)),
    ['Side.dxf', 'Side (2).dxf', 'SIDE (3).dxf', 'Cabinet_Side.dxf', 'Cabinet_Side (2).dxf'],
  );
});

test('preview cache keys include session, body and exact face and exclude aborted or unusable results', async t => {
  const requests = new StepRequests();
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls++;
    assert.deepEqual(Object.keys(JSON.parse(init.body as string)), ['body_index', 'face_index']);
    if (calls === 1) controller.abort();
    return Response.json({ edges: [{}], face_dims_mm: calls === 2 ? null : [5, 3, 1] });
  });
  await assert.rejects(requests.preview('s', 3, 0, controller.signal), /abort/i);
  await assert.rejects(requests.preview('s', 3, 0), /dimensions/);
  await requests.preview('s', 3, 0);
  await requests.preview('s', 3, 0);
  await requests.preview('s', 3, 1);
  await requests.preview('s', 2, 1);
  await requests.preview('other', 2, 1);
  assert.equal(calls, 6);
});

test('failed meshes can retry and successful tab switches reuse geometry', async t => {
  const requests = new StepRequests();
  const signal = new AbortController().signal;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1
    ? Response.json({ detail: 'Unavailable' }, { status: 503 })
    : Response.json({ bodies: [{ face_meshes: [{ indices: [0,1,2] }] }] }));
  await assert.rejects(requests.mesh('a', signal), /Unavailable/);
  await requests.mesh('a', signal);
  await requests.mesh('b', signal);
  await requests.mesh('a', signal);
  assert.equal(calls, 3);
});

test('workspace saves serialize edits, skip unchanged files, report failures and allow retry', async t => {
  const saves = new WorkspaceSaves('project');
  const other = { ...session, stepFileId: 'other' };
  const first = selectFace(session, 3, 21);
  const second = selectFace(first, 3, 0);
  saves.restored([session, other], 'file');
  const writes: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.match(url, /step-files\/file$/);
    const value = JSON.parse(init.body as string).bodyState[3].selectedFaceIndex;
    if (value === 21) await new Promise(resolve => setTimeout(resolve, 5));
    writes.push(value);
    return Response.json({}, { status: writes.length === 2 ? 503 : 200 });
  });
  await saves.save([session, other], 'file');
  await assert.rejects(Promise.all([saves.save([first, other], 'file'), saves.save([second, other], 'file')]));
  assert.equal(saves.dirty([second, other], 'file'), true);
  await saves.save([second, other], 'file');
  assert.equal(saves.dirty([second, other], 'file'), false);
  assert.deepEqual(writes, [21, 0, 0]);
});

test('assembly preparation preserves source order and caps concurrent requests', async () => {
  let running = 0, max = 0;
  const values = [6, 5, 4, 3, 2, 1];
  const results = await mapBodies(values, async delay => {
    max = Math.max(max, ++running);
    await new Promise(resolve => setTimeout(resolve, delay));
    running--;
    return delay;
  });
  assert.equal(max, 3);
  assert.deepEqual(results, values);
});
