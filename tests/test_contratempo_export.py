"""Two fixed edits, one performance. Full package checks also run on the MCP control."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

import cinematic_timeline as timeline
import server
from take_plan import digest
from test_contratempo_take import proposed, request_data
from test_take_edits import PROJECT, invoke
from test_take_export import selected
from timeline_guides import seat_cues, shot_protection


def read(path):
    return json.loads(path.read_bytes())


CONTROL = read(Path(__file__).parent / "fixtures/contratempo-edits.json")


def compare_sources(a, b):
    """Compare actual render.json entries, before inter-frame prediction."""
    assert len(a) == len(b) == CONTROL["frames"]
    for q, (left, right) in enumerate(zip(a, b, strict=True), 1):
        switch = 37 <= q <= 72
        assert left["frame"] == right["frame"] == q, f"clock Q{q}"
        assert left["world"] == right["world"] and left["pass"] == right["pass"], f"world Q{q}"
        for field in ("sha256", "key", "camera", "pose"):
            assert (left[field] != right[field]) == switch, f"{field} Q{q}"


def test_edits_and_sentinel(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    scene = proposed(request_data())
    assert digest(scene) == CONTROL["scene_sha256"]
    spec = server.SceneSpec.model_validate(scene)
    clips = {}
    ref = dict(scene_id="test", revision="123456789abc")
    for cut, rows in CONTROL["edits"].items():
        assert len(rows) == 7
        angles = {c.id:c.lens for c in spec.cameras}
        assert all(angles[r["camera_id"]] == r["lens"] for r in rows)
        segments = [timeline.Clip(**ref, first=r["first"], last=r["last"], camera_id=r["camera_id"]) for r in rows]
        edit = timeline.plan(server, PROJECT, 0, segments, captured={("test",ref["revision"]):(spec,)})
        assert edit["frames"] == 336 and edit["fps"] == 24
        assert all(list(shot_protection(edit, c)) for c in edit["clips"])
        assert len(edit["coverage_pending"][0]["rules"]) == 12
        def seat(index):
            clip = edit["clips"][index]
            focus = {r["actor"] for r in shot_protection(edit, clip)}
            return list(seat_cues(spec, clip, focus))
        if cut == "A":
            assert seat(1) == [(0, "ele · Q37–72. Remain seated on assento.")]
        else:
            assert seat(1) == []
        assert seat(3)[1] == (8, "ele · Q129–159. Follow the forward weight shift and rise from assento in place.")
        assert not seat(4)
        clips[cut] = []
        for q in range(1,337):
            layer, = timeline.frame_sources(edit, q)
            assert layer["frame"] == q
            camera = layer["camera"]
            clips[cut].append({"frame":q, "camera":camera, "pose":angles[camera], "world":q,
                               "key":(camera,q), "sha256":digest([camera,q]), "pass":"color"})
    compare_sources(clips["A"], clips["B"])
    for q in (36, 37, 72, 73, 336):
        bad = deepcopy(clips["B"])
        bad[q-1]["sha256"] = clips["A"][q-1]["sha256"] if 37 <= q <= 72 else "0"*64
        with pytest.raises(AssertionError, match=f"sha256 Q{q}"):
            compare_sources(clips["A"], bad)


def test_mcp_modes_resume_and_seal(selected, tmp_path, monkeypatch):
    original = (selected/"scene.json").read_bytes()
    revisions = set(selected.parent.iterdir())
    stop = tmp_path/"control"
    stop.mkdir()
    run = server.run_node

    def interrupt(script, *args, **kwargs):
        result = run(script, *args, **kwargs)
        if script == "render.mjs":
            (stop/"cancel").touch()
        return result

    with monkeypatch.context() as m:
        m.setattr(server,"run_node",interrupt)
        with pytest.raises(server.Refusal, match="cancelada"):
            timeline.export(server, PROJECT, 1, mode="clay", control=stop)
    folder = server.workspace_path(PROJECT,"montagens")
    assert {p.name for p in folder.iterdir()} == {".frames-v1"}
    clay = invoke("export_low_poly_timeline", expected_version=1, mode="clay")
    assert clay["cache"]["image_hits"] == 8 and clay["cache"]["viewers"] == 0
    color = invoke("export_low_poly_timeline_guides", expected_version=1, mode="color")
    assert color["cache"]["image_hits"] == 0 and color["cache"]["world_restores"] == 8
    assert clay["edit_sha256"] == color["edit_sha256"]
    assert clay["export_sha256"] != color["export_sha256"]
    for result, mode in [(color, "color"), (clay, "clay")]:
        index = timeline.verify_delivery(result["folder"], result["index_sha256"])
        assert index["mode"] == mode and index["passes"] == [mode]
        assert result["export_sha256"] == index["export_sha256"]
    shot = read(Path(color["folder"])/"shot-001.json")
    assert shot["mode"] == "color" and shot["video"] == "shot-001.mp4"
    assert shot["sha256"] == read(Path(color["index"]))["hashes"][shot["video"]]
    assert shot["source"]["revision"] == selected.name and shot["source"]["active_camera"] == "dupla"
    assert set(selected.parent.iterdir()) == revisions and (selected/"scene.json").read_bytes() == original
    with pytest.raises(server.Refusal, match="color ou clay"):
        timeline.export(server, PROJECT, 1, mode="wire")
