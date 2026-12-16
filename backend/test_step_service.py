"""End-to-end checks against generated STEP data, with no project files required."""
import io
import os
import time

import cadquery as cq
import ezdxf
import pytest
from fastapi.testclient import TestClient

import main
import session
import sheet_export
from dxf_export import edges_to_dxf


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(session, "SESSIONS_DIR", tmp_path / "sessions")
    main._models.clear()
    main._meshes.clear()
    with TestClient(main.app, headers={"X-Kerf-User": "test"}) as client:
        yield client


@pytest.fixture
def model(api, tmp_path):
    panel = cq.Workplane("XY").box(200, 100, 16).faces(">Z").workplane().center(30, 0).hole(30)
    sub = cq.Assembly(name="Cabinet")
    sub.add(panel, name="Panel", loc=cq.Location(cq.Vector(0, 50, 0)))
    root = cq.Assembly(name="Drawer")
    root.add(sub, loc=cq.Location(cq.Vector(350, 0, 0)))
    root.add(sub, name="Second", loc=cq.Location(cq.Vector(700, 0, 0)))
    path = tmp_path / "assembly.step"
    root.export(str(path))
    response = api.post("/session/upload", files={"file": (path.name, path.read_bytes())})
    assert response.status_code == 200
    return response.json()


def test_assembly_positions_faces_mesh_and_cache(api, model, monkeypatch):
    sid = model["session_id"]
    assert [b["folder_path"][-1] for b in model["bodies"]] == ["Cabinet", "Second"]
    url = f"/session/{sid}/mesh"
    mesh = api.get(url)
    assert mesh.status_code == 200
    for body, data, x in zip(model["bodies"], mesh.json()["bodies"], [350, 700], strict=True):
        assert body["name"] == "Panel"
        left = next(f for f in body["faces"] if f["normal"] == [-1, 0, 0])
        assert left["centroid"] == pytest.approx([x - 100, 50, 0])
        face = next(f for f in data["face_meshes"] if f["face_index"] == left["index"])
        assert set(face["vertices"][::3]) == {x - 100}
        req = {"session_id": sid, "body_index": body["index"], "face_index": left["index"]}
        # Old clients may send an approximate centroid. The picked face is authoritative.
        r = api.post("/preview", json={**req, "face_centroid": [x, 50, 8]}).json()
        assert r["face_dims_mm"] == [100, 16, 200]
        assert r["plane_normal"] == left["normal"]
        curved = next(f for f in body["faces"] if not f["is_planar"])
        assert api.post("/preview", json={**req, "face_index": curved["index"]}).status_code == 400
    monkeypatch.setattr(main, "tessellate_body", lambda *_: pytest.fail("mesh recomputed"))
    assert api.get(url).content == mesh.content
    main._models.clear()
    assert api.get(f"/session/{sid}/bodies").json()["bodies"] == model["bodies"]


def test_sheet_errors_are_not_silent_and_repeated_profiles_are_shared(api, model, monkeypatch):
    calls = []
    original = sheet_export.project_body_orthographic

    def count(*args, **kwargs):
        calls.append(args[1])
        return original(*args, **kwargs)

    monkeypatch.setattr(sheet_export, "project_body_orthographic", count)
    top = next(f for f in model["bodies"][0]["faces"] if f["normal"] == [0, 0, 1])
    p = dict(body_index=0, face_index=top["index"], body_name="Panel", x_mm=0, y_mm=0, w_mm=100, h_mm=200)
    req = dict(session_id=model["session_id"], sheet_width_mm=400, sheet_length_mm=400,
               placements=[p, {**p, "x_mm": 120, "rot": True, "w_mm": 200, "h_mm": 100}])
    for route in ("/export/sheet", "/export/sheet/preview"):
        calls.clear()
        res = api.post(route, json=req)
        assert res.status_code == 200
        assert calls == [top["index"]]
        if route.endswith("preview"):
            profiles = [e for e in res.json()["edges"] if e["layer"] == "PROFILE"]
            assert sheet_export._edge_bbox(profiles) == pytest.approx((0, 0, 320, 200))
        else:
            doc = ezdxf.read(io.StringIO(res.content.decode()))
            assert len(doc.modelspace().query("TEXT")) == 2
        for change, status in [({"session_id": "unknown"}, 410), ({"body_index": 8}, 422),
                               ({"face_index": -1}, 422), ({"h_mm": 127}, 422)]:
            bad = {**req, "placements": [p, {**p, **change}]}
            assert api.post(route, json=bad).status_code == status


def test_session_lifetime_owner_and_bad_upload_cleanup(api, model):
    sid = model["session_id"]
    url = f"/session/{sid}"
    assert api.head(url).status_code == 204
    assert api.delete(url, headers={"X-Kerf-User": "other"}).status_code == 404
    assert api.get(url + "/mesh", headers={"X-Kerf-User": "other"}).status_code == 404
    assert api.get(url + "/file").status_code == 200
    old = time.time() - session.SESSION_TTL_SECONDS - 1
    os.utime(session.session_dir(sid), (old, old))
    assert api.head(url).status_code == 404
    assert api.post("/session/upload", files={"file": ("broken.step", b"bad")}).status_code == 422
    assert not list(session.SESSIONS_DIR.iterdir())
    assert sid not in main._models


def test_curved_thickness_and_open_polyline(tmp_path):
    cylinder = cq.Workplane("XY").circle(15).extrude(100).val()
    assert main._body_extent_along(cylinder, [1, 0, 0]) == pytest.approx(30)
    path = tmp_path / "open.dxf"
    edges_to_dxf({"edges": [{"type": "polyline", "points": [[1, 2], [4, 3], [7, 0]]}]}, str(path), "open")
    assert not ezdxf.readfile(path).modelspace().query("LWPOLYLINE")[0].closed
