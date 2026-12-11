"""Exercise the compact history through the same revision API the director uses."""

import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

import server
from scene_spec import SceneChanges, SceneSpec


ROOT = Path(__file__).resolve().parents[1]


def test_compact_history_recovers_all_100_revisions(tmp_path, monkeypatch):
    def create(folder, compact):
        monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(folder))
        monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(compact)))

    def files_under(folder):
        return [path for path in folder.rglob("*") if path.is_file()]

    async def publish_series():
        scene = SceneSpec.model_validate_json((ROOT / "examples" / "extreme-queda.json").read_text())
        first = await server.create_low_poly_scene(scene)
        scene_id = first["scene_id"]
        records = [first]
        for index in range(1, 100):
            records.append(await server.revise_low_poly_scene(
                scene_id, records[-1]["revision"], changes=SceneChanges(seed=index), require_current=True))
        return scene_id, records

    legacy = tmp_path / "legacy workspace"
    compact = tmp_path / "compact workspace"
    create(legacy, False)
    start = time.monotonic()
    _, versions = asyncio.run(publish_series())
    legacy_time = time.monotonic() - start
    create(compact, True)
    start = time.monotonic()
    scene_id, records = asyncio.run(publish_series())
    compact_time = time.monotonic() - start
    with pytest.raises(ValueError, match="outra revisão"):
        asyncio.run(server.revise_low_poly_scene(
            scene_id, records[0]["revision"], changes=SceneChanges(seed=500), require_current=True))
    start = time.monotonic()
    listed = server.list_low_poly_scenes()["scenes"][0]["revisions"]
    list_time = time.monotonic() - start
    assert len(listed) == len(versions) == 100
    store = server.history("default")
    assert store.verify("default", scene_id, deep=True).ok
    assert [item.revision for item in store.lineage("default", scene_id, records[-1]["revision"])] == [
        item["revision"] for item in records]
    for index, revision in enumerate(records):
        saved = server.get_low_poly_scene(scene_id, revision["revision"])
        assert saved["scene"]["seed"] == max(index, 1)
    assert server.get_low_poly_director_state(scene_id=scene_id)["revision"] == records[-1]["revision"]
    assert server.get_low_poly_drop_poses(scene_id, records[-1]["revision"])["poses"]
    assert not list((compact / "default" / scene_id / "revisions").iterdir())
    baseline = files_under(legacy)
    measured = files_under(compact)
    assert len(measured) <= len(baseline) / 10
    print(json.dumps({
        "legacy_files": len(baseline), "compact_files": len(measured),
        "legacy_bytes": sum(path.stat().st_size for path in baseline),
        "compact_bytes": sum(path.stat().st_size for path in measured),
        "legacy_seconds": round(legacy_time, 3), "compact_seconds": round(compact_time, 3),
        "list_seconds": round(list_time, 3),
    }))


def test_migration_reopens_a_verified_copy_and_leaves_legacy_untouched(tmp_path, monkeypatch):
    original = tmp_path / "original workspace"
    workspace = tmp_path / "new workspace"
    workspace.mkdir()
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(original))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    spec = SceneSpec.model_validate_json((ROOT / "examples" / "extreme-queda.json").read_text())
    first = asyncio.run(server.create_low_poly_scene(spec))
    scene, parent = first["scene_id"], first["revision"]
    child = asyncio.run(server.revise_low_poly_scene(scene, parent, changes=SceneChanges(seed=15),
                                                   require_current=True))["revision"]
    source = original / "default"
    version = source / scene / "revisions" / parent
    # Copying the project must retain the head that the old monitor actually selected by mtime.
    os.utime(version / "revision.json", ns=(0, time.time_ns() + 1_000_000))
    before = {path.relative_to(source): (path.read_bytes(), path.stat().st_mtime_ns)
              for path in source.rglob("*") if path.is_file()}
    args = [sys.executable, str(ROOT / "scripts" / "migrate-history.py"), str(source), str(workspace / "default")]
    dry = subprocess.run([*args, "--dry-run"], capture_output=True, text=True, check=True)
    assert json.loads(dry.stdout)["stats"]["revisions"] == 2
    assert not (workspace / "default").exists()
    converted = subprocess.run(args, capture_output=True, text=True, check=True)
    assert json.loads(converted.stdout)["verify"][scene]["ok"]
    assert before == {path.relative_to(source): (path.read_bytes(), path.stat().st_mtime_ns)
                      for path in source.rglob("*") if path.is_file()}
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(workspace))
    assert server.get_low_poly_director_state(scene_id=scene)["revision"] == parent
    assert server.get_low_poly_scene(scene, child)["scene"]["seed"] == 15
    recovered = server.history("default").materialize("default", scene, parent, tmp_path / "restored")
    for name in ("scene.json", "scene.html", "physics-poses.json", "revision.json"):
        assert (recovered / name).read_bytes() == (version / name).read_bytes()


def test_render_input_cache_is_optional_and_never_trusts_a_changed_viewer(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "1")
    monkeypatch.setenv("LOW_POLY_RENDER_CACHE_MIB", "1")
    store = server.history("default", create=True)
    viewer = b"<title>Original scene</title>"
    revision = "000000000001"
    store.commit("default", "demo", revision, {"scene.html": viewer, "scene.json": b"{}"})
    path = server.revision_path("default", "demo", revision)
    with server.revision_inputs(path, "scene.html") as inputs:
        assert inputs.is_relative_to(store.root / "derived-cache")
        assert (inputs / "scene.html").read_bytes() == viewer
    (inputs / "scene.html").chmod(0o600)
    (inputs / "scene.html").write_bytes(b"<title>Changed! scene</title>")
    with server.revision_inputs(path, "scene.html") as clean:
        assert not clean.is_relative_to(store.root)
        assert (clean / "scene.html").read_bytes() == viewer
    assert not clean.exists()
    assert not path.exists()

    licensed = "000000000002"
    store.commit("default", "demo", licensed, {"scene.html": b"licensed viewer",
                 "scene.json": b'{"objects":[{"kind":"library_vehicle"}]}'}, parent=revision)
    path = server.revision_path("default", "demo", licensed)
    with server.revision_inputs(path, "scene.html") as scratch:
        assert not scratch.is_relative_to(store.root)
    assert not scratch.exists()
