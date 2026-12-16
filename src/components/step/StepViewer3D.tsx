'use client';

import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { mergeBody, triangleFace, type BodyMeshData, type FaceRange } from '@/features/cad-import/domain/mesh';
import type { BodyState } from '@/features/cad-import/domain/step';

interface Selection {
  bodyStates: BodyState[];
  selectedBodyIdx: number;
  onSelectFace: (row: number, faceIdx: number) => void;
}

interface Props extends Selection {
  meshData: BodyMeshData[];
}

function surface(color: number, offset = 0) {
  return new THREE.MeshPhongMaterial({
    color, side: THREE.DoubleSide, shininess: 15,
    polygonOffset: !!offset, polygonOffsetFactor: offset, polygonOffsetUnits: offset,
  });
}

function makeSolid(body: BodyMeshData) {
  const buffers = mergeBody(body);
  if (!buffers) return null;
  const { vertices, indices, ranges, origin } = buffers;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  geometry.computeVertexNormals();
  const base = new THREE.Mesh(geometry, surface(0xc8ced2));
  base.position.fromArray(origin);

  // Overlay draw ranges share the solid's buffers. No per-vertex work on hover.
  function overlay(color: number, offset: number) {
    const part = new THREE.BufferGeometry();
    part.setAttribute('position', geometry.attributes.position);
    part.setAttribute('normal', geometry.attributes.normal);
    part.setIndex(geometry.index);
    part.boundingSphere = geometry.boundingSphere;
    const mesh = new THREE.Mesh(part, surface(color, offset));
    mesh.visible = false;
    base.add(mesh);
    return mesh;
  }

  const selected = overlay(0xe89443, -1);
  const hover = overlay(0x47a7d7, -2);
  return { id: body.body_index, base, selected, hover, ranges };
}

type Solid = NonNullable<ReturnType<typeof makeSolid>>;

function createViewer(container: HTMLDivElement, meshData: BodyMeshData[], report: (message: string) => void) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0xf5f5f5);
  const canvas = renderer.domElement;
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  const key = new THREE.DirectionalLight(0xffffff, 1.5);
  key.position.set(1, 2, 1.5);
  const fill = new THREE.DirectionalLight(0xffffff, 0.65);
  fill.position.set(-1, -1, -1);
  scene.add(new THREE.AmbientLight(0xffffff, 1.2), key, fill);
  const camera = new THREE.PerspectiveCamera(40);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.14;

  const solids = new Map<THREE.Object3D, Solid>();
  for (const body of meshData) {
    const solid = makeSolid(body);
    if (!solid) continue;
    scene.add(solid.base);
    solids.set(solid.base, solid);
  }

  let selection: Selection;
  const rows = new Map<number, number>();
  const visible: THREE.Mesh[] = [];
  let isolatedId: number | undefined;
  let framed = false;

  function fit(faceOn = false) {
    if (!visible.length) return;
    const box = new THREE.Box3();
    const direction = new THREE.Vector3(0.55, 0.65, 1);
    for (const mesh of visible) {
      if (faceOn) {
        const solid = solids.get(mesh)!;
        if (rows.get(solid.id) !== selection.selectedBodyIdx || !solid.selected.visible) continue;
        const index = mesh.geometry.index!.getX(solid.selected.geometry.drawRange.start);
        // Tessellation winding includes the CAD face orientation. Plane-axis
        // metadata alone cannot distinguish opposing sides of the same sheet.
        direction.fromBufferAttribute(mesh.geometry.attributes.normal, index);
        if (direction.lengthSq() === 0) direction.set(0.55, 0.65, 1);
      }
      box.union(mesh.geometry.boundingBox!.clone().translate(mesh.position));
    }
    if (box.isEmpty()) {
      report('This face is unavailable in the 3D mesh');
      return;
    }
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1e-5);
    const angle = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.min(camera.aspect, 1));
    const distance = 1.06 * radius / Math.sin(angle);
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = true;
    camera.position.copy(direction.normalize()).multiplyScalar(distance).add(center);
    camera.near = radius / 1000;
    camera.far = distance * 50;
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.minDistance = radius / 50;
    controls.maxDistance = distance * 20;
    controls.update();
    framed = true;
    schedule();
  }

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  function pick(event: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    pointer.set(
      2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height,
    );
    camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    // Do not raycast through a curved surface to a flat face on the far side.
    const hit = raycaster.intersectObjects(visible, false)[0];
    if (hit?.faceIndex == null) return;
    const solid = solids.get(hit.object)!;
    const row = rows.get(solid.id);
    const range = triangleFace(solid.ranges, hit.faceIndex);
    if (!range || row === undefined) return;
    const face = selection.bodyStates[row].body.faces.find(f => f.index === range.faceIndex);
    return { row, solid, range, planar: !!face?.is_planar };
  }

  let hovered: { solid: Solid; range: FaceRange } | undefined;
  let pendingHover: PointerEvent | undefined;
  function clearHover() {
    pendingHover = undefined;
    if (hovered) {
      hovered.solid.hover.visible = false;
      hovered = undefined;
      canvas.style.cursor = 'grab';
      report('');
      schedule();
    }
  }

  function hover(event: PointerEvent) {
    const hit = pick(event);
    if (hit?.range === hovered?.range) return;
    clearHover();
    if (!hit) return;
    const { row, solid, range, planar } = hit;
    solid.hover.geometry.setDrawRange(range.start, range.count);
    solid.hover.material.color.setHex(planar ? 0x47a7d7 : 0xcf6a63);
    solid.hover.visible = true;
    canvas.style.cursor = planar ? 'pointer' : 'not-allowed';
    hovered = hit;
    report(planar ? selection.bodyStates[row].name : 'Curved surface · choose a flat face');
  }

  // Render only while orbit damping, resizing, pointer or selection changes need it.
  let frame = 0;
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      controls.update();
      if (pendingHover) {
        const event = pendingHover;
        pendingHover = undefined;
        hover(event);
      }
      renderer.render(scene, camera);
    });
  }
  function onCameraChange() {
    clearHover();
    schedule();
  }

  function update(next: Selection, isolate: boolean, faceOn = false) {
    clearHover();
    report('');
    selection = next;
    const { bodyStates, selectedBodyIdx } = next;
    rows.clear();
    bodyStates.forEach((bs, row) => rows.set(bs.body.index, row));
    const focus = isolate ? bodyStates[selectedBodyIdx]?.body.index : undefined;
    visible.length = 0;
    for (const solid of solids.values()) {
      const row = rows.get(solid.id);
      const state = row === undefined ? undefined : bodyStates[row];
      solid.base.visible = !!state?.included && (focus === undefined || focus === solid.id);
      if (!solid.base.visible || !state) continue;
      visible.push(solid.base);
      const active = row === selectedBodyIdx;
      solid.base.material.color.setHex(active ? 0xc6cdd2 : 0xb7bbbe);
      const range = solid.ranges.find(r => r.faceIndex === state.face?.index);
      solid.selected.visible = !!range && (active || state.confirmed);
      if (range) {
        solid.selected.geometry.setDrawRange(range.start, range.count);
        solid.selected.material.color.setHex(active ? 0xe89443 : 0x809d97);
      }
    }
    if (!visible.length) {
      report('Include a part to show it here');
      framed = false;
    } else if (faceOn) fit(true);
    else if (!framed || focus !== isolatedId) fit();
    isolatedId = focus;
    schedule();
  }

  let down: PointerEvent | undefined;
  function onDown(event: PointerEvent) {
    clearHover();
    report('');
    down = event.button === 0 && event.isPrimary && !event.shiftKey && !event.ctrlKey && !event.metaKey
      ? event : undefined;
  }
  function isDrag(event: PointerEvent) {
    return !down || down.pointerId !== event.pointerId ||
      Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 5;
  }
  function onMove(event: PointerEvent) {
    if (isDrag(event)) down = undefined;
    if (event.buttons || event.pointerType === 'touch') return;
    pendingHover = event;
    schedule();
  }
  function onCancel() {
    down = undefined;
    clearHover();
  }
  function onUp(event: PointerEvent) {
    const click = !isDrag(event);
    down = undefined;
    if (!click) return;
    const hit = pick(event);
    if (!hit) return;
    if (!hit.planar) {
      report('Curved surface · choose a flat face');
      return;
    }
    selection.onSelectFace(hit.row, hit.range.faceIndex);
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = container;
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height);
    schedule();
  }

  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  controls.addEventListener('change', onCameraChange);
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onCancel);
  canvas.addEventListener('pointerleave', clearHover);

  function dispose() {
    cancelAnimationFrame(frame);
    observer.disconnect();
    controls.removeEventListener('change', onCameraChange);
    controls.dispose();
    canvas.removeEventListener('pointerdown', onDown);
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerup', onUp);
    canvas.removeEventListener('pointercancel', onCancel);
    canvas.removeEventListener('pointerleave', clearHover);
    for (const { base, selected, hover } of solids.values()) {
      for (const mesh of [base, selected, hover]) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    }
    renderer.dispose();
    canvas.remove();
  }
  return { update, fit, dispose };
}

export function StepViewer3D({ meshData, bodyStates, selectedBodyIdx, onSelectFace }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const viewer = useRef<ReturnType<typeof createViewer> | null>(null);
  const selection = useRef<Selection>({ bodyStates, selectedBodyIdx, onSelectFace });
  const [isolating, setIsolating] = useState(false);
  const [status, setStatus] = useState('');
  const [failed, setFailed] = useState(false);
  const included = bodyStates[selectedBodyIdx]?.included;
  const isolated = isolating && included;
  const isolation = useRef(isolated);
  const alignNext = useRef(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!container.current) return;
      try {
        viewer.current = createViewer(container.current, meshData, setStatus);
        viewer.current.update(selection.current, isolation.current);
      } catch {
        setFailed(true);
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      viewer.current?.dispose();
      viewer.current = null;
    };
  }, [meshData]);

  useEffect(() => {
    selection.current = { bodyStates, selectedBodyIdx, onSelectFace };
    isolation.current = isolated;
    viewer.current?.update(selection.current, isolated, alignNext.current);
    alignNext.current = false;
  }, [bodyStates, selectedBodyIdx, onSelectFace, isolated, meshData]);

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center px-5 text-center text-sm text-neutral-600" role="status">
        3D rendering unavailable. Choose a part in the list and use the face controls in the preview.
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div className="absolute inset-0 cursor-grab" ref={container} />
      <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap justify-between gap-2 text-xs">
        <div className="pointer-events-auto flex flex-wrap gap-1">
          <button type="button" onClick={() => viewer.current?.fit()} className="border border-neutral-300 bg-white px-3 py-2 hover:bg-neutral-100">
            Fit view
          </button>
          <button type="button" disabled={!included} title="Look straight at the selected face"
            onClick={() => {
              if (bodyStates.length > 1 && !isolated) {
                alignNext.current = true;
                setIsolating(true);
              } else viewer.current?.fit(true);
            }}
            className="border border-neutral-300 bg-white px-3 py-2 hover:bg-neutral-100 disabled:opacity-50">
            View face
          </button>
          <button type="button" disabled={!included} aria-pressed={isolated} onClick={() => setIsolating(!isolated)}
            className="border border-neutral-300 bg-white px-3 py-2 hover:bg-neutral-100 disabled:opacity-50 aria-pressed:bg-black aria-pressed:text-white">
            {isolated ? 'Show all' : 'Isolate part'}
          </button>
        </div>
        <span className="pointer-events-none flex items-center gap-1.5 px-1 text-neutral-600">
          <span className="h-2.5 w-2.5 bg-[#e89443]" /> Cut face
        </span>
      </div>
      <div className="pointer-events-none absolute inset-x-3 bottom-3 text-center text-xs text-neutral-600">
        <span className="inline-block max-w-full truncate bg-white/90 px-3 py-1.5">
          {status || 'Drag to orbit · Shift-drag to pan · Pick a flat face'}
        </span>
      </div>
    </div>
  );
}
