"""Local binding and delivery boundaries. No installed Pro package needed here."""
import asyncio
import json
from pathlib import Path
from zipfile import ZipFile

import pytest

import server
from scene_spec import SceneSpec
from scripts import ual_seat


@pytest.fixture
def scene():
    return json.loads((Path(__file__).parent / "fixtures/theater-seat.json").read_text())


def test_origin_is_required_on_create_and_reopen(tmp_path, monkeypatch, scene):
    monkeypatch.setenv("LOW_POLY_LIBRARY_DIR", str(tmp_path))
    query = server.list_low_poly_character_motions(check_seat_exit=True)["seat_exit"]
    assert not query["available"] and "License.txt" in query["reason"]
    assert query["clip"] == scene["objects"][-2]["actor"]["seat_exit"]["clip"]
    with pytest.raises(ValueError, match="Sitting_Exit.*ausente"):
        SceneSpec.model_validate(scene)
    with pytest.raises(server.Refusal, match="Sitting_Exit.*ausente"):
        server.get_low_poly_universal_asset("seat_exit")
    folder = tmp_path / "Universal Animation Library[Pro]"
    (folder / "Unreal-Godot").mkdir(parents=True)
    (folder / "License.txt").write_bytes(b"wrong")
    with pytest.raises(ValueError, match="divergente em License"):
        SceneSpec.model_validate(scene)
    # Let the isolated dummy license pass to exercise the source check.
    monkeypatch.setattr(ual_seat, "LICENSE", ual_seat.sha256(b"wrong").hexdigest())
    with pytest.raises(ValueError, match="UAL1.glb ausente"):
        SceneSpec.model_validate(scene)
    (folder / "Unreal-Godot/UAL1.glb").write_bytes(b"wrong")
    with pytest.raises(ValueError, match="divergente em UAL1.glb"):
        SceneSpec.model_validate(scene)
    assert "divergente em UAL1.glb" in ual_seat.availability()["reason"]


def test_model_pieces_and_interval_cannot_silently_fall_back(scene):
    actor = scene["objects"][-2]["actor"]
    action = actor["seat_exit"]
    for item, field, value in [(actor, "model", "universal_female"), (action, "clip", "ual1/Sitting_Exit"),
                               (action, "back", action["seat"]), (action, "last", action["first"]),
                               (action, "first", 0), (action, "last", 181)]:
        before = item[field]
        item[field] = value
        with pytest.raises(ValueError, match="Sitting_Exit|first"):
            SceneSpec.model_validate(scene)
        item[field] = before


@pytest.mark.parametrize("compact", ["0", "1"])
def test_private_viewer_and_cached_export(tmp_path, monkeypatch, scene, compact):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_LIBRARY_DIR", str(tmp_path / "absent"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    monkeypatch.setenv("LOW_POLY_RENDER_CACHE_MIB", "64")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")

    def fake_viewer(script, *args, timeout):
        assert script == "build-preview.mjs"
        Path(args[args.index("--out") + 1], "scene.html").write_text("local")

    with monkeypatch.context() as setup:
        setup.setattr(server, "run_node", fake_viewer)
        setup.setattr(ual_seat, "read_exit", lambda: b"test")
        saved = server.build_revision("default", "seat", SceneSpec.model_validate(scene))
        assert saved["viewer_local_only"] and "viewer" not in saved["artifacts"]
    rev = saved["revision"]
    root = server.revision_path("default", "seat", rev)
    for action in (
        lambda: server.get_low_poly_director_state("default", "seat"),
        lambda: server.open_low_poly_director("default", "seat"),
        lambda: asyncio.run(server.preview_low_poly_scene("seat", rev)),
        lambda: asyncio.run(server.start_low_poly_render("seat", rev)),
        lambda: asyncio.run(server.export_low_poly_scene("seat", rev)),
        lambda: asyncio.run(server.export_low_poly_depth("seat", rev)),
        lambda: asyncio.run(server.export_low_poly_depth("seat", rev, frame=132)),
        lambda: asyncio.run(server.export_low_poly_depth("seat", rev, video=True)),
    ):
        with pytest.raises(server.Refusal, match="^Sitting_Exit: License.txt ausente") as caught:
            action()
        assert str(tmp_path) not in str(caught.value) and "input_value" not in str(caught.value)
    (root / "video").mkdir(parents=True)
    (root / "video/scene.mp4").write_bytes(b"mp4")
    (root / "video/preview.png").write_bytes(b"png")
    with pytest.raises(server.Refusal, match="Sitting_Exit"):
        asyncio.run(server.export_low_poly_scene("seat", rev))
    with pytest.raises(ValueError, match="disponível"):
        asyncio.run(server.read_low_poly_artifact("seat", rev, "viewer-html"))
    downloads = asyncio.run(server.get_low_poly_downloads("seat", rev, include_project=True))
    ids = {d["artifact_id"] for d in downloads.structured_content["downloads"]}
    assert {"scene-json", "video-mp4", "video-preview-png", "project-zip"} <= ids
    assert "viewer-html" not in ids
    with ZipFile(root / "downloads/project.zip") as archive:
        assert "scene.html" not in archive.namelist()


def test_flight_requires_an_unbound_object(monkeypatch, scene):
    monkeypatch.setattr(ual_seat, "read_exit", lambda: b"test")
    for key in ["ele", "assento", "encosto", "braco-esq", "braco-dir", "piso"]:
        scene["flight"] = {"object_id": key, "velocity": [1, 0, 0]}
        with pytest.raises(ValueError, match="Sitting_Exit.*voo"):
            SceneSpec.model_validate(scene)
    scene["flight"]["object_id"] = "faixa"
    assert SceneSpec.model_validate(scene).flight.object_id == "faixa"


@pytest.mark.parametrize("compact", ["0", "1"])
def test_bound_actor_edits_and_rejected_reuse(tmp_path, monkeypatch, scene, compact):
    import project_library
    import scene_continuity

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setattr(ual_seat, "read_exit", lambda: b"test")

    def fake_viewer(script, *args, timeout):
        assert script == "build-preview.mjs"
        Path(args[args.index("--out") + 1], "scene.html").write_text("test")

    monkeypatch.setattr(server, "run_node", fake_viewer)
    scene["objects"] = [o for o in scene["objects"] if o["id"] != "ela"]
    saved = server.build_revision("default", "seat", SceneSpec.model_validate(scene))
    rev = saved["revision"]
    with pytest.raises(server.Refusal, match="Sitting_Exit.*Duplicar"):
        scene_continuity._publish(server, "default", "seat", rev, 159, "video", "pose", None, None, None)
    with pytest.raises(ValueError, match="Sitting_Exit"):
        project_library.definition(scene["objects"][-1])

    def edit(parent, **actor):
        patch = server.ObjectChanges(id="ele", actor=actor)
        return asyncio.run(server.revise_low_poly_scene("seat", parent, upsert_objects=[patch]))

    def read(revision):
        root = server.revision_path("default", "seat", revision)
        return server.read_json(root / "scene.json")["objects"][-1]["actor"]

    old = read(rev)
    kept = edit(rev, color="#635241", model=old["model"])
    assert kept["viewer_local_only"] and "viewer" not in kept["artifacts"]
    cleared = edit(kept["revision"], seat_exit=None, color="#415263")
    assert not cleared.get("viewer_local_only") and "viewer" in cleared["artifacts"]
    assert read(rev) == old
    assert read(kept["revision"]) == {**old, "color": "#635241"}
    expected = {**old, "color": "#415263"}
    del expected["seat_exit"]
    assert read(cleared["revision"]) == expected
