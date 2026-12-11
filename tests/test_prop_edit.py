"""The visual editor's first cut: move and turn a static prop from frame 1, through the same revision API."""

import asyncio
import copy
import inspect
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import textwrap

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from crowd_spec import CrowdRecord  # noqa: E402
from architecture_spec import ArchitectureRecord  # noqa: E402
from scene_spec import SceneSpec  # noqa: E402

MESH = {"vertices": [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], "faces": [[0, 1, 2], [0, 1, 3], [0, 2, 3], [1, 2, 3]]}


def scene_data(**extra) -> dict:
    data = {
        "name": "prop-edit", "preset": "studio", "insertion_appearance": "clay", "animation": {"frames": 24, "fps": 24},
        "camera": {"location": [6, -8, 4], "target": [0, 0, 1]},
        "objects": [
            {"id": "caixa", "kind": "cube", "location": [1, 2, 0], "rotation_z": 10, "scale": [1, 2, 1], "color": "#d79135"},
            {"id": "arvore", "kind": "tree", "location": [-3, 1, 0]},
            {"id": "movel", "kind": "cube", "location": [0, 0, 0],
             "keyframes": [{"frame": 12, "location": [3, 3, 0]}]},
            {"id": "trilha", "kind": "cube", "location": [0, 5, 0]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {"trilha": {"keyframes": [{"frame": 1, "position": [0, 5]}, {"frame": 12, "position": [4, 5]}]}},
    }
    data.update(extra)
    return data


@pytest.fixture(params=[False, True], ids=["legado", "compacto"])
def workspace(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(request.param)))
    return tmp_path / "workspace"


def create(data: dict | None = None) -> dict:
    return asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate(data or scene_data())))


def transform(first: dict, object_id: str, location, rotation_z, base: str | None = None, project: str = "default") -> dict:
    return asyncio.run(server.apply_low_poly_prop_transform(
        project, first["scene_id"], base or first["revision"], object_id, location, rotation_z))


def saved(scene_id: str, revision: str) -> dict:
    return server.get_low_poly_scene(scene_id, revision)["scene"]


def revisions(scene_id: str) -> list[str]:
    return [item["revision"] for item in server.list_low_poly_scenes()["scenes"][0]["revisions"]
            if item["scene_id"] == scene_id]


# ------------------------------------------------------------------ whitelist
def test_the_whitelist_offers_only_pieces_placed_once_for_the_whole_take():
    mesa = {"id": "mesa", "kind": "mesh", "parts": [MESH]}
    data = scene_data(objects=[
        {"id": "caixa", "kind": "cube"},
        {"id": "arvore", "kind": "tree", "location": [2, 0, 0]},
        {"id": "moto", "kind": "motorcycle", "rider": {"model": "male"}},  # a rider moves with its bike
        {"id": "movel", "kind": "cube", "keyframes": [{"frame": 8, "location": [1, 0, 0]}]},
        {"id": "trilha", "kind": "cube"},
        {"id": "piso", "kind": "ground"},
        {"id": "mar", "kind": "water"},
        {"id": "ator", "kind": "actor", "actor": {"model": "male"}},
        {"id": "sentado", "kind": "actor",
         "actor": {"model": "male", "pose": "seated", "seated_action": {
             "prop": "mesa", "turn_start": 0, "aim_at": 1, "shot_at": 2, "recover_at": 3, "end": 4}}},
        mesa,
        {"id": "porta", "kind": "mesh", "parts": [MESH],
         "articulations": [{"id": "folha", "parts": [0], "pivot": [0, 0, 0]}]},
        {"id": "pedestre", "kind": "cube"},
        {"id": "predio", "kind": "cube"},
    ], ground_paths={"trilha": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 9, "position": [3, 0]}]}})
    spec = SceneSpec.model_validate(data)
    spec = spec.model_copy(update={
        "crowds": {"multidao": CrowdRecord.model_construct(object_ids=["pedestre"])},
        "architecture": ArchitectureRecord.model_construct(object_ids=["predio"]),
    })
    blocked = server.prop_edit_blockers(spec)
    assert [obj.id for obj in spec.objects if obj.id not in blocked] == ["caixa", "arvore", "moto"]
    assert blocked["movel"].startswith("O objeto tem keyframes")
    assert "trajeto" in blocked["trilha"] and "Chão" in blocked["piso"] and "Chão" in blocked["mar"]
    assert "Atores" in blocked["ator"] and "Atores" in blocked["sentado"]
    assert "adereço" in blocked["mesa"] and "articuladas" in blocked["porta"]
    assert "receita" in blocked["pedestre"] and "receita" in blocked["predio"]


@pytest.mark.parametrize("example", ["extreme-queda", "extreme-transporte", "coreografia-porta", "coreografia-produto"])
def test_physics_and_choreography_scenes_offer_nothing(example):
    scene = json.loads((ROOT / "examples" / f"{example}.json").read_text())
    assert server.prop_editable_ids(scene) == []
    assert set(server.prop_edit_blockers(SceneSpec.model_validate(scene))) == {obj["id"] for obj in scene["objects"]}


def test_an_unreadable_scene_offers_nothing():
    assert server.prop_editable_ids({"name": "x", "objects": "quebrado"}) == []


def test_director_state_sends_the_ids_on_every_poll_with_or_without_the_scene(workspace):
    empty = server.director_state("default", None)
    assert empty["revision"] is None and empty["prop_editable_ids"] == []
    first = create()
    state = server.director_state("default", first["scene_id"])
    assert state["prop_editable_ids"] == ["caixa", "arvore"] and state["scene"]["objects"][0]["id"] == "caixa"
    quiet = server.director_state("default", first["scene_id"], after_revision=first["revision"])
    assert "scene" not in quiet and quiet["revision"] == first["revision"] and quiet["prop_editable_ids"] == ["caixa", "arvore"]
    big = {**state, "scene": {**state["scene"], "padding": "x" * (600 * 1024)}}
    packed = server.panel_payload(big)
    assert "scene" not in packed and packed["scene_gzip"] and packed["prop_editable_ids"] == ["caixa", "arvore"]


def test_every_state_the_panel_can_receive_carries_the_ids_of_its_own_revision(workspace):
    first = create()
    moved = transform(first, "caixa", [4, 4, 0], 30)  # the tool's own answer
    assert moved["prop_editable_ids"] == ["caixa", "arvore"] and moved["revision"] != first["revision"]
    drawn = asyncio.run(server.apply_low_poly_path(
        "default", first["scene_id"], moved["revision"], "caixa", [[4, 4], [9, 4]]))  # an action that answers with a scene
    state = server.director_state("default", first["scene_id"], after_revision=drawn["revision"])
    assert "scene" not in state and state["revision"] == drawn["revision"]
    assert state["prop_editable_ids"] == ["arvore"]  # the drawn route takes the box out of the whitelist
    assert server.get_low_poly_director_state("default", first["scene_id"], drawn["revision"])["prop_editable_ids"] == ["arvore"]


def test_the_tool_takes_exactly_the_contract_fields_and_is_app_only():
    tool = next(item for item in asyncio.run(server.mcp.list_tools()) if item.name == "apply_low_poly_prop_transform")
    assert tool.input_schema["required"] == ["project", "scene_id", "base_revision", "object_id", "location", "rotation_z"]
    assert set(tool.input_schema["properties"]) == {"project", "scene_id", "base_revision", "object_id", "location", "rotation_z"}
    assert tool.meta["ui"]["visibility"] == ["app"]
    assert list(inspect.signature(server.apply_low_poly_prop_transform).parameters) == [
        "project", "scene_id", "base_revision", "object_id", "location", "rotation_z"]


# ----------------------------------------------------------------- the edit
def test_only_location_and_rotation_change_and_everything_else_is_preserved(workspace):
    first = create()
    before = saved(first["scene_id"], first["revision"])
    state = transform(first, "caixa", [4.5, -2, 0.25], 135)
    assert state["revision"] != first["revision"] and state["scene_id"] == first["scene_id"]
    assert state["scene"]["objects"][0]["location"] == [4.5, -2, 0.25] and state["scene"]["objects"][0]["rotation_z"] == 135
    assert state["prop_editable_ids"] == ["caixa", "arvore"]
    after = saved(first["scene_id"], state["revision"])
    expected = copy.deepcopy(before)
    expected["objects"][0].update(location=[4.5, -2, 0.25], rotation_z=135)
    assert after == expected  # nothing else moved, including the other pieces, camera, animation and paths
    assert server.get_low_poly_scene(first["scene_id"], state["revision"])["parent_revision"] == first["revision"]
    assert server.latest_revision("default", first["scene_id"]).name == state["revision"]
    assert saved(first["scene_id"], first["revision"]) == before  # the parent is untouched


def test_the_new_pose_holds_at_every_frame_of_the_take(workspace, tmp_path):
    first = create()
    state = transform(first, "arvore", [7, -3, 0.5], -45)
    script = textwrap.dedent("""
        import { build } from 'esbuild';
        import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
        import { tmpdir } from 'node:os';
        import { join } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: process.cwd() },
          bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
        const folder = await mkdtemp(join(tmpdir(), 'prop-pose-'));
        await writeFile(join(folder, 'engine.mjs'), bundle.outputFiles[0].text);
        const { buildScene } = await import(pathToFileURL(join(folder, 'engine.mjs')).href);
        await rm(folder, { recursive: true, force: true });
        const scene = JSON.parse(await readFile(process.env.SCENE_FILE, 'utf8'));
        const view = buildScene(scene);
        const rows = {};
        for (const frame of [1, 7.5, 12, 18, scene.animation.frames]) {
          view.draw(frame);
          rows[frame] = Object.fromEntries(view.scene.children.filter(node => node.name)
            .map(node => [node.name, [node.position.x, node.position.y, node.position.z, node.rotation.y]]));
        }
        process.stdout.write(JSON.stringify(rows));
    """)
    scene_file = tmp_path / "scene.json"
    scene_file.write_text(json.dumps(saved(first["scene_id"], state["revision"])))
    out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, cwd=ROOT,
                         timeout=120, env={**os.environ, "SCENE_FILE": str(scene_file)})
    assert out.returncode == 0, out.stderr
    rows = json.loads(out.stdout)
    assert len(rows) == 5
    for frame, poses in rows.items():
        x, y, z, yaw = poses["arvore"]  # studio axes: scene (x, y, z) is view (x, z, -y)
        assert (x, y, z) == pytest.approx((7, 0.5, 3), abs=1e-9) and yaw == pytest.approx(math.radians(-45), abs=1e-9), frame
    first_frame, last_frame = rows["1"], rows["24"]
    assert first_frame["arvore"] == last_frame["arvore"] and first_frame["caixa"] == last_frame["caixa"]  # still pieces stay still
    assert first_frame["movel"] != last_frame["movel"]  # the moving ones keep moving: only the prop was edited


def test_the_same_pose_creates_no_revision(workspace):
    first = create()
    state = transform(first, "caixa", [1, 2, 0], 10)
    assert state["revision"] == first["revision"] and revisions(first["scene_id"]) == [first["revision"]]
    assert state["prop_editable_ids"] == ["caixa", "arvore"]


# --------------------------------------------------------------- refusals
@pytest.mark.parametrize("object_id,word", [
    ("movel", "keyframes"), ("trilha", "trajeto"), ("piso", "Chão"), ("inexistente", "inexistente")])
def test_blocked_or_unknown_objects_are_refused_and_nothing_is_published(workspace, object_id, word):
    first = create()
    with pytest.raises(ValueError, match=word):
        transform(first, object_id, [5, 5, 0], 90)
    assert revisions(first["scene_id"]) == [first["revision"]]
    assert server.latest_revision("default", first["scene_id"]).name == first["revision"]


@pytest.mark.parametrize("location,rotation", [
    ([float("nan"), 0, 0], 0), ([float("inf"), 0, 0], 0), ([1e9, 0, 0], 0), ([0, 0, 0], 4000), ([0, 0, 0], float("nan"))])
def test_values_outside_the_scene_limits_are_refused_without_a_revision(workspace, location, rotation):
    first = create()
    with pytest.raises(ValueError):
        transform(first, "caixa", location, rotation)
    assert revisions(first["scene_id"]) == [first["revision"]]


def test_a_stale_base_is_refused_and_the_current_head_is_kept(workspace):
    first = create()
    second = transform(first, "caixa", [9, 9, 0], 45)
    with pytest.raises(ValueError, match="outra revisão"):
        transform(first, "arvore", [0, 0, 0], 0, base=first["revision"])
    assert revisions(first["scene_id"]) == [first["revision"], second["revision"]]
    assert server.latest_revision("default", first["scene_id"]).name == second["revision"]
    assert saved(first["scene_id"], second["revision"])["objects"][1]["location"] == [-3, 1, 0]


def test_two_edits_from_the_same_base_produce_exactly_one_child(workspace):
    first = create()

    async def race():
        return await asyncio.gather(
            server.apply_low_poly_prop_transform("default", first["scene_id"], first["revision"], "caixa", [5, 5, 0], 5),
            server.apply_low_poly_prop_transform("default", first["scene_id"], first["revision"], "arvore", [6, 6, 0], 6),
            return_exceptions=True)

    results = asyncio.run(race())
    failures = [item for item in results if isinstance(item, Exception)]
    assert len(failures) == 1 and "outra revisão" in str(failures[0])
    assert len(revisions(first["scene_id"])) == 2
    head = server.latest_revision("default", first["scene_id"]).name
    changed = saved(first["scene_id"], head)["objects"]
    assert sum(obj["location"] in ([5, 5, 0], [6, 6, 0]) for obj in changed[:2]) == 1  # one edit won, the other left no trace


def test_the_physics_scene_is_closed_to_prop_edits(workspace):
    physics = json.loads((ROOT / "examples" / "extreme-queda.json").read_text())
    first = create(physics)
    state = server.director_state("default", first["scene_id"])
    assert state["prop_editable_ids"] == []
    with pytest.raises(ValueError, match="Cenas de física"):
        transform(first, "caixa", [1, 1, 1], 0)
    assert revisions(first["scene_id"]) == [first["revision"]]


# ------------------------------------------------------- persistence (both formats)
def test_the_edit_persists_in_both_history_formats_and_chains(workspace):
    first = create()
    second = transform(first, "caixa", [4, 4, 0], 30)
    third = transform(second, "caixa", [5, 5, 0], 60)
    assert revisions(first["scene_id"]) == [first["revision"], second["revision"], third["revision"]]
    assert [saved(first["scene_id"], revision)["objects"][0]["location"] for revision in revisions(first["scene_id"])] == [
        [1, 2, 0], [4, 4, 0], [5, 5, 0]]
    reopened = server.director_state("default", first["scene_id"])
    assert reopened["revision"] == third["revision"] and reopened["scene"]["objects"][0]["rotation_z"] == 60
    store = server.history("default")
    if store is None:  # legacy workspace: the revisions are plain folders
        assert (workspace / "default" / first["scene_id"] / "revisions" / third["revision"] / "scene.json").is_file()
    else:  # compact workspace: nothing but the history database holds them
        assert not list((workspace / "default" / first["scene_id"] / "revisions").glob("*"))
        assert store.head("default", first["scene_id"]) == third["revision"]
        assert store.verify("default", first["scene_id"], deep=True).ok
        assert [item.revision for item in store.lineage("default", first["scene_id"], third["revision"])] == revisions(first["scene_id"])
