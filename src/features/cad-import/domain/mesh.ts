export interface FaceMeshData {
  face_index: number;
  vertices: number[];
  indices: number[];
}

export interface BodyMeshData {
  body_index: number;
  face_meshes: FaceMeshData[];
}

export interface FaceRange {
  faceIndex: number;
  start: number;
  count: number;
}

// Keep vertices distinct across CAD faces for sharp edges. One indexed mesh
// per solid gives the raycaster a bounding box and shares draw calls across faces.
export function mergeBody(body: BodyMeshData) {
  const faces = body.face_meshes.filter(face => face.indices.length > 0);
  if (!faces.length) return null;
  const vertices = new Float32Array(faces.reduce((sum, face) => sum + face.vertices.length, 0));
  const indices = new Uint32Array(faces.reduce((sum, face) => sum + face.indices.length, 0));
  const ranges: FaceRange[] = [];
  // Subtract the body origin before narrowing CAD world coordinates to Float32.
  const origin = faces[0].vertices.slice(0, 3);
  let offset = 0;
  let start = 0;
  for (const face of faces) {
    for (let i = 0; i < face.vertices.length; i++) {
      vertices[offset + i] = face.vertices[i] - origin[i % 3];
    }
    for (let i = 0; i < face.indices.length; i++) {
      indices[start + i] = face.indices[i] + offset / 3;
    }
    ranges.push({ faceIndex: face.face_index, start, count: face.indices.length });
    start += face.indices.length;
    offset += face.vertices.length;
  }
  return { vertices, indices, ranges, origin };
}

// THREE.Intersection.faceIndex counts triangles, drawRange counts indices.
export function triangleFace(ranges: FaceRange[], triangle: number) {
  const offset = triangle * 3;
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (offset < range.start) hi = mid - 1;
    else if (offset >= range.start + range.count) lo = mid + 1;
    else return range;
  }
  return null;
}
