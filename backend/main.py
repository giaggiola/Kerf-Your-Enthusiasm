"""Private STEP service. The authenticated Next.js proxy supplies the owner."""
from __future__ import annotations

import json
import logging
import shutil
import tempfile
import threading
from collections import OrderedDict
from contextlib import asynccontextmanager
from functools import wraps
from pathlib import Path
from typing import Annotated
from urllib.parse import quote

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field, FiniteFloat

import session as sessions
from dxf_export import _safe_filename, export_body_face
from projection import collapse_closed_line_loops, project_body_orthographic
from sheet_export import _edge_bbox, build_sheet_dxf, build_sheet_preview
from step_loader import load_bodies
from tessellate import tessellate_body

logger = logging.getLogger(__name__)
Owner = Annotated[str, Header(alias="X-Kerf-User", min_length=1)]
MAX_CACHED_MODELS = 8
MAX_CACHED_MESH_BYTES = 32 * 1024 * 1024
_models: OrderedDict[str, list[dict]] = OrderedDict()
_meshes: OrderedDict[str, bytes] = OrderedDict()
_geometry_lock = threading.Lock()


@asynccontextmanager
async def lifespan(app: FastAPI):
    sessions.cleanup_old_sessions()
    yield


app = FastAPI(title="STEP-to-DXF CNC Workflow", lifespan=lifespan)


def geometry_job(fn):
    """Run in FastAPI's worker pool. Never mesh and project the same OCC shape concurrently."""
    @wraps(fn)
    def run(*args, **kwargs):
        with _geometry_lock:
            return fn(*args, **kwargs)
    return run


def _require_session(sid: str, owner: str, status: int = 404):
    if not sessions.available(sid, owner):
        raise HTTPException(status, "STEP session unavailable. Reopen the project to restore the file.")


def _bodies(sid: str, owner: str) -> list[dict]:
    _require_session(sid, owner)
    if sid in _models:
        _models.move_to_end(sid)
        return _models[sid]
    try:
        bodies = load_bodies(str(sessions.session_step_path(sid)))
    except Exception as exc:
        logger.exception("STEP parse failed")
        raise HTTPException(422, "Could not read this STEP file. Check the file and try again.") from exc
    if not bodies:
        raise HTTPException(422, "No solid bodies found. Export a STEP file containing solids.")
    _models[sid] = bodies
    while len(_models) > MAX_CACHED_MODELS:
        _models.popitem(last=False)
    return bodies


def _metadata(bodies: list[dict]) -> list[dict]:
    return [
        {
            "index": b["index"], "name": b["name"], "folder_path": b.get("folder_path", []),
            "face_count": len(b["faces"]), "faces": b["faces"], "bbox_mm": b.get("bbox_mm"),
        } for b in bodies
    ]


def _evict(sid: str):
    _models.pop(sid, None)
    _meshes.pop(sid, None)


@app.post("/session/upload")
@geometry_job
def upload_step(owner: Owner, file: UploadFile = File(...)):
    if not (file.filename or "").lower().endswith((".step", ".stp")):
        raise HTTPException(400, "File must be a .step or .stp file")
    for expired in sessions.cleanup_old_sessions():
        _evict(expired)
    sid = sessions.create_session(owner)
    try:
        with sessions.session_step_path(sid).open("wb") as out:
            shutil.copyfileobj(file.file, out)
        return JSONResponse({"session_id": sid, "bodies": _metadata(_bodies(sid, owner))})
    except Exception:
        _evict(sid)
        shutil.rmtree(sessions.session_dir(sid), ignore_errors=True)
        raise


@app.head("/session/{session_id}")
def check_session(session_id: str, owner: Owner):
    _require_session(session_id, owner)
    return Response(status_code=204)


@app.get("/session/{session_id}/bodies")
@geometry_job
def get_bodies(session_id: str, owner: Owner):
    return JSONResponse({"bodies": _metadata(_bodies(session_id, owner))})


@app.get("/session/{session_id}/file")
def get_session_file(session_id: str, owner: Owner):
    _require_session(session_id, owner)
    return FileResponse(sessions.session_step_path(session_id), media_type="application/octet-stream",
                        filename=f"{session_id}.step")


@app.delete("/session/{session_id}")
@geometry_job
def delete_session(session_id: str, owner: Owner):
    _require_session(session_id, owner)
    _evict(session_id)
    shutil.rmtree(sessions.session_dir(session_id))
    return {"status": "deleted"}


class PreviewRequest(BaseModel):
    session_id: str
    body_index: int
    face_index: int
    face_centroid: tuple[FiniteFloat, FiniteFloat, FiniteFloat] | None = None


class ExportRequest(PreviewRequest):
    body_name: str
    layer_style: str | None = None


def _resolve_face(req: PreviewRequest, owner: str):
    bodies = _bodies(req.session_id, owner)
    body = next((b for b in bodies if b["index"] == req.body_index), None)
    if body is None:
        raise HTTPException(404, "STEP body not found.")
    # Mesh, preview and export all use Faces() order. Two distinct faces may
    # share a centroid, so a nearest-centroid search can select the wrong one.
    if not 0 <= req.face_index < len(body["faces"]):
        raise HTTPException(400, "Face index out of range.")
    face = body["faces"][req.face_index]
    if not face["is_planar"]:
        raise HTTPException(400, "Select a flat face.")
    return body["shape"]


def _dxf_response(path: str):
    filename = quote(Path(path).name, safe="")
    return Response(Path(path).read_bytes(), media_type="application/dxf",
                    headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}"})


@app.post("/export")
@geometry_job
def export_dxf(req: ExportRequest, owner: Owner):
    shape = _resolve_face(req, owner)
    with tempfile.TemporaryDirectory() as directory:
        return _dxf_response(export_body_face(
            shape, req.face_index, directory, req.body_name, layer_style=req.layer_style or "default"
        ))


def _body_extent_along(shape, normal: list[float]) -> float:
    """Bound the entire solid along the chosen normal, including curved extrema."""
    import cadquery as cq
    from OCP.BRepBndLib import BRepBndLib
    from OCP.Bnd import Bnd_Box

    plane = cq.Plane((0, 0, 0), normal=tuple(normal))
    aligned = shape.moved(plane.location.inverse)
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(aligned.wrapped, box, False, False)
    _, _, low, _, _, high = box.Get()
    return high - low


@app.post("/preview")
@geometry_job
def preview_projection(req: PreviewRequest, owner: Owner):
    shape = _resolve_face(req, owner)
    projection = project_body_orthographic(shape, req.face_index, reference_mode="selected")
    edges = collapse_closed_line_loops(projection["edges"])
    if not edges:
        raise HTTPException(422, "No projected geometry. Select another flat face.")
    u, v, end_u, end_v = _edge_bbox(edges)
    dims = sorted([end_u - u, end_v - v], reverse=True)
    dims.append(_body_extent_along(shape, projection["plane_normal"]))
    return JSONResponse({**projection, "edges": edges, "face_dims_mm": [round(d, 6) for d in dims]})


PositiveDimension = Annotated[FiniteFloat, Field(gt=0)]


class SheetPlacement(BaseModel):
    body_index: int
    face_index: int
    body_name: str
    x_mm: FiniteFloat
    y_mm: FiniteFloat
    w_mm: PositiveDimension | None = None
    h_mm: PositiveDimension | None = None
    rot: bool = False
    session_id: str = ""


class RectPlacement(BaseModel):
    body_name: str
    x_mm: FiniteFloat
    y_mm: FiniteFloat
    w_mm: PositiveDimension
    h_mm: PositiveDimension


class SheetExportRequest(BaseModel):
    session_id: str
    sheet_width_mm: PositiveDimension
    sheet_length_mm: PositiveDimension
    sheet_name: str = "Sheet"
    placements: list[SheetPlacement]
    rect_placements: list[RectPlacement] = Field(default_factory=list)
    layer_style: str | None = None


def _sheet(req: SheetExportRequest, owner: str, *, preview: bool):
    by_session = {}
    placements = []
    for p in req.placements:
        sid = p.session_id or req.session_id
        if sid not in by_session:
            _require_session(sid, owner, 410)
            by_session[sid] = _bodies(sid, owner)
        placements.append({**p.model_dump(), "session_id": sid})
    options = {} if preview else {"sheet_name": req.sheet_name}
    try:
        build = build_sheet_preview if preview else build_sheet_dxf
        return build(
            bodies_by_session=by_session, sheet_width_mm=req.sheet_width_mm,
            sheet_length_mm=req.sheet_length_mm, placements=placements,
            rect_placements=[p.model_dump() for p in req.rect_placements],
            layer_style=req.layer_style or "default", **options,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@app.post("/export/sheet")
@geometry_job
def export_sheet_dxf(req: SheetExportRequest, owner: Owner):
    from ezdxf import appsettings, zoom

    doc = _sheet(req, owner, preview=False)
    extents = appsettings.update_extents(doc)
    if extents.has_data:
        zoom.center(doc.modelspace(), extents.center, extents.size)
    with tempfile.TemporaryDirectory() as directory:
        path = str(Path(directory) / f"Sheet_{_safe_filename(req.sheet_name)}.dxf")
        doc.saveas(path)
        return _dxf_response(path)


@app.post("/export/sheet/preview")
@geometry_job
def preview_sheet(req: SheetExportRequest, owner: Owner):
    return JSONResponse(_sheet(req, owner, preview=True))


@app.get("/session/{session_id}/mesh")
@geometry_job
def get_mesh(session_id: str, owner: Owner):
    _require_session(session_id, owner)
    if session_id in _meshes:
        _meshes.move_to_end(session_id)
        data = _meshes[session_id]
    else:
        data = json.dumps({"bodies": [
            {"body_index": b["index"], "face_meshes": tessellate_body(b["shape"])}
            for b in _bodies(session_id, owner)
        ]}, separators=(",", ":"), allow_nan=False).encode()
        if len(data) <= MAX_CACHED_MESH_BYTES:
            _meshes[session_id] = data
            while sum(map(len, _meshes.values())) > MAX_CACHED_MESH_BYTES:
                _meshes.popitem(last=False)
    return Response(data, media_type="application/json")


@app.get("/health")
async def health():
    return {"status": "ok"}
