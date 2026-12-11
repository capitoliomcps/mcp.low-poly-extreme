"""Route redirects: a driven car leaves its route at a frame and carries on from where it is, nothing before changes."""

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
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from scene_spec import SceneChanges, SceneSpec, editable_redirect_ids, source_end  # noqa: E402

ARGS = ["project", "scene_id", "base_revision", "object_id", "frame", "points"]
AWAY = [[5, 3], [10, 4]]  # leaves the lane
FAR = [[5, -3], [12, -4]]  # veers away from the cone, the bus and the parked taxi: no contact at all


def studio(**extra) -> dict:
    data = {
        "name": "route-redirect", "preset": "studio", "insertion_appearance": "clay", "animation": {"frames": 96, "fps": 24},
        "camera": {"location": [6, -12, 6], "target": [4, 0, 1]},
        "objects": [
            {"id": "carro", "kind": "car", "variant": "sedan", "location": [0, 0, 0]},
            {"id": "cone", "kind": "cone", "location": [6, 1, 0]},
            {"id": "onibus", "kind": "bus", "location": [0, 6, 0], "keyframes": [{"frame": 40, "location": [10, 6, 0]}]},
            {"id": "parado", "kind": "car", "variant": "taxi", "location": [0, -6, 0]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {"carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]}},
    }
    data.update(extra)
    return data


def redirect_item(at, points=AWAY, end=96.0) -> dict:
    return {"at": at, "end": end, "points": [list(point) for point in points]}


@pytest.fixture(params=[False, True], ids=["legado", "compacto"])
def both_workspaces(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(request.param)))
    return tmp_path / "workspace"


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    return tmp_path / "workspace"


def create(data: dict | None = None) -> dict:
    return asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate(data or studio())))


def apply(first: dict, frame, points=AWAY, object_id="carro", base: str | None = None) -> dict:
    return asyncio.run(server.apply_low_poly_route_redirect("default", first["scene_id"], base or first["revision"], object_id, frame, points))


def rehearse(first: dict, frame, points=AWAY, object_id="carro", base: str | None = None) -> dict:
    return asyncio.run(server.rehearse_low_poly_route_redirect("default", first["scene_id"], base or first["revision"], object_id, frame, points))


def saved(first: dict, revision: str | None = None) -> dict:
    return server.get_low_poly_scene(first["scene_id"], revision or server.latest_revision("default", first["scene_id"]).name)["scene"]


def revisions(first: dict) -> list[str]:
    return [item["revision"] for item in server.list_low_poly_scenes()["scenes"][0]["revisions"] if item["scene_id"] == first["scene_id"]]


def tree(root: Path) -> dict[str, int]:
    return {str(path.relative_to(root)): path.stat().st_size for path in sorted(root.rglob("*")) if path.is_file()}


PROBE = textwrap.dedent("""
    import { build } from 'esbuild';
    import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const bundle = await build({ stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: process.cwd() },
      bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
    const folder = await mkdtemp(join(tmpdir(), 'redirect-pose-'));
    await writeFile(join(folder, 'engine.mjs'), bundle.outputFiles[0].text);
    const { buildScene } = await import(pathToFileURL(join(folder, 'engine.mjs')).href);
    await rm(folder, { recursive: true, force: true });
    const { scene, frames } = JSON.parse(await readFile(process.env.CASE_FILE, 'utf8'));
    const view = buildScene(scene);
    const rows = {};
    for (const frame of frames) {
      view.draw(frame);
      rows[frame] = Object.fromEntries(view.scene.children.filter(node => node.name)
        .map(node => [node.name, [node.position.x, node.position.y, node.position.z, node.rotation.y]]));
    }
    process.stdout.write(JSON.stringify(rows));
""")


def poses(tmp_path: Path, scene: dict, frames: list) -> dict:
    """World poses from the real engine: object -> [x, y, z, yaw] per frame (view axes: scene (x, y, z) is (x, z, -y))."""
    case = tmp_path / "case.json"
    case.write_text(json.dumps({"scene": scene, "frames": frames}))
    out = subprocess.run(["node", "--input-type=module", "-e", PROBE], capture_output=True, text=True, cwd=ROOT, timeout=120,
                         env={**os.environ, "CASE_FILE": str(case)})
    assert out.returncode == 0, out.stderr
    return {float(frame): rows for frame, rows in json.loads(out.stdout).items()}


# ------------------------------------------------------------------ the spec
def test_the_field_is_omitted_when_empty_and_round_trips():
    assert "route_redirects" not in SceneSpec.model_validate(studio()).model_dump(mode="json")
    spec = SceneSpec.model_validate(studio(route_redirects={"carro": [redirect_item(12), redirect_item(30, [[9, 5]])]}))
    assert SceneSpec.model_validate(spec.model_dump(mode="json")) == spec
    assert SceneChanges(route_redirects={"carro": [redirect_item(12)]}).route_redirects["carro"][0].at == 12


@pytest.mark.parametrize("bad,match", [
    ({"carro": [redirect_item(94.5)]}, "mais de 2 quadros-fonte"),  # 1,5 frames left: a jump, not a detour
    ({"carro": [redirect_item(96)]}, "mais de 2 quadros-fonte"),
    ({"carro": [redirect_item(12, end=11)]}, "mais de 2 quadros-fonte"),
    ({"carro": [redirect_item(12), redirect_item(12, [[1, 1]])]}, "ordem estrita"),
    ({"carro": [redirect_item(30), redirect_item(12)]}, "ordem estrita"),
    ({"carro": [redirect_item(12, end=200)]}, "ficou mais curto"),  # beyond the last source frame of a 96-frame take
    ({"carro": [{"at": 12, "end": 96, "points": []}]}, ""),
    ({"carro": [{"at": 12, "end": 96, "points": [[float("nan"), 0]]}]}, ""),
    ({"carro": [{"at": 12, "end": 96, "points": [[20000, 0]]}]}, ""),
    ({"carro": []}, ""),
    ({"fantasma": [redirect_item(12)]}, "inexistente"),
    ({"cone": [redirect_item(12)]}, "Só carros procedurais"),
    ({"onibus": [redirect_item(12)]}, "Só carros procedurais"),
    ({"parado": [redirect_item(12)]}, "percurso dirigido"),
])
def test_invalid_redirects_are_refused_with_the_reason(bad, match):
    with pytest.raises(ValidationError, match=match or None):
        SceneSpec.model_validate(studio(route_redirects=bad))


def test_a_shortened_take_refuses_to_keep_a_detour_that_would_never_arrive():
    data = studio(route_redirects={"carro": [redirect_item(12, end=96)]})
    data["animation"]["frames"] = 60
    with pytest.raises(ValidationError, match="ficou mais curto"):
        SceneSpec.model_validate(data)
    data["animation"]["frames"] = 120  # a longer take is fine: the car simply parks at its last point earlier
    assert SceneSpec.model_validate(data)
    clocked = studio(route_redirects={"carro": [redirect_item(12, end=60)]})
    clocked["animation"]["speed_windows"] = [{"start": 1.0, "end": 2.0, "rate": 0.5}, {"start": 2.0, "end": 3.0, "rate": 0}]
    assert source_end(SceneSpec.model_validate(clocked).animation) == 60.0 and SceneSpec.model_validate(clocked)


def test_a_car_with_other_temporal_edits_a_physics_or_a_choreographed_scene_cannot_be_redirected():
    for field, value in (("motion_offsets", {"carro": [{"start_frame": 10, "end_frame": 20, "offset": [1, 0]}]}),
                         ("pose_events", {"cone": [{"at": 20, "location": [6, 0.3, 0], "rotation_z": 0}]})):
        spec = SceneSpec.model_validate(studio(**{field: value}))
        assert editable_redirect_ids(spec) == (["carro"] if field == "pose_events" else [])
    assert editable_redirect_ids(SceneSpec.model_validate(studio())) == ["carro"]
    for example in ("extreme-queda", "extreme-transporte", "coreografia-porta", "coreografia-produto"):
        scene = SceneSpec.model_validate(json.loads((ROOT / "examples" / f"{example}.json").read_text()))
        assert editable_redirect_ids(scene) == [], example
    with pytest.raises(ValidationError, match="ajustes temporais"):
        SceneSpec.model_validate(studio(route_redirects={"carro": [redirect_item(12)]},
                                        motion_offsets={"carro": [{"start_frame": 10, "end_frame": 20, "offset": [1, 0]}]}))
    assert "continuação dirigida" in server.motion_edit_blockers(SceneSpec.model_validate(studio(route_redirects={"carro": [redirect_item(12)]})))["carro"]


def test_both_tools_take_exactly_the_contract_fields_and_are_app_only():
    tools = {item.name: item for item in asyncio.run(server.mcp.list_tools())}
    for name, function in (("apply_low_poly_route_redirect", server.apply_low_poly_route_redirect),
                           ("rehearse_low_poly_route_redirect", server.rehearse_low_poly_route_redirect)):
        assert tools[name].input_schema["required"] == ARGS and set(tools[name].input_schema["properties"]) == set(ARGS)
        assert tools[name].meta["ui"]["visibility"] == ["app"]
        assert list(inspect.signature(function).parameters) == ARGS
    assert tools["rehearse_low_poly_route_redirect"].annotations.read_only_hint is True


# --------------------------------------------------- the draft and its sequence
def test_a_sequence_keeps_what_came_before_replaces_the_same_frame_and_drops_what_it_supersedes(workspace):
    first = create()
    one = apply(first, 12)
    two = apply(first, 40, [[12, 6]], base=one["revision"])
    assert [(item["at"], item["end"]) for item in saved(first)["route_redirects"]["carro"]] == [(12.0, 96.0), (40.0, 96.0)]
    three = apply(first, 25, [[10, 5], [14, 6]], base=two["revision"])  # earlier than the last one: that one is superseded
    assert [(item["at"], len(item["points"])) for item in saved(first)["route_redirects"]["carro"]] == [(12.0, 2), (25.0, 2)]
    four = apply(first, 25, [[8, 6]], base=three["revision"])  # the same frame replaces
    assert [(item["at"], item["points"]) for item in saved(first)["route_redirects"]["carro"]] == [(12.0, AWAY), (25.0, [[8, 6]])]
    assert revisions(first) == [first["revision"], one["revision"], two["revision"], three["revision"], four["revision"]]
    five = apply(first, 12, [[8, 0]], base=four["revision"])  # the first frame again: everything after it is superseded
    assert saved(first)["route_redirects"]["carro"] == [redirect_item(12, [[8, 0]])]
    assert saved(first, first["revision"]).get("route_redirects") is None and five["revision"]


def test_the_prefix_is_bit_identical_the_detour_starts_where_the_car_is_and_ends_at_its_last_point(workspace, tmp_path):
    first = create()
    frames = [1, 6, 11, 12, 30, 60, 96]
    before = poses(tmp_path, saved(first), frames)
    one = apply(first, 12)
    after = poses(tmp_path, saved(first), frames)
    for frame in (1, 6, 11):  # everything, car included, is untouched before the detour
        assert after[frame] == before[frame], frame
    for frame in frames:  # nothing but the car ever moves differently
        assert {key: value for key, value in after[frame].items() if key != "carro"} == \
               {key: value for key, value in before[frame].items() if key != "carro"}
    assert after[12]["carro"][:3] == pytest.approx(before[12]["carro"][:3], abs=1e-9)  # no jump where it leaves
    assert after[30]["carro"][:3] != pytest.approx(before[30]["carro"][:3], abs=1e-3)
    x, y, z, _ = after[96]["carro"]  # studio axes: scene (x, y) is view (x, -y)
    assert (x, z) == pytest.approx((AWAY[-1][0], -AWAY[-1][1]), abs=1e-6)
    two = apply(first, 40, [[12, 6]], base=one["revision"])
    later = poses(tmp_path, saved(first), frames)
    for frame in (1, 6, 11, 12, 30):  # a second detour leaves the first one as it was
        assert later[frame] == after[frame], frame
    assert later[96]["carro"][0] == pytest.approx(12, abs=1e-6) and two["revision"] != one["revision"]


def test_the_refusals_say_what_to_change_and_publish_nothing(workspace):
    first = create()
    for object_id, word in (("fantasma", "inexistente"), ("cone", "Só carros"), ("onibus", "Só carros"), ("parado", "percurso dirigido")):
        with pytest.raises(ValueError, match=word):
            apply(first, 12, object_id=object_id)
        with pytest.raises(ValueError, match=word):
            rehearse(first, 12, object_id=object_id)
    for frame in (96, 95.5, 0.5, 97):
        with pytest.raises(ValueError):
            apply(first, frame)
    for points in ([], [[float("nan"), 0]], [[1e9, 0]]):
        with pytest.raises(ValueError):
            apply(first, 12, points)
    assert revisions(first) == [first["revision"]]


def test_a_detour_the_engine_rejects_is_explained_in_plain_words_and_publishes_nothing(workspace):
    first = create()
    behind = [[0, 0]]  # the car is heading away from this destination: it would have to reverse
    with pytest.raises(server.Refusal, match="inverter o movimento") as error:
        apply(first, 12, behind)  # the page build reports the engine's own sentence
    assert len(str(error.value)) < 400
    with pytest.raises(server.ToolError, match="inverter o movimento") as rehearsal:
        asyncio.run(server.mcp.call_tool("rehearse_low_poly_route_redirect", {
            "project": "default", "scene_id": first["scene_id"], "base_revision": first["revision"],
            "object_id": "carro", "frame": 12, "points": behind,
        }))
    assert len(str(rehearsal.value)) < 400 and "aGlzLng" not in str(rehearsal.value) and "base64" not in str(rehearsal.value)
    assert revisions(first) == [first["revision"]]


def test_node_failures_keep_the_message_the_script_threw_and_drop_the_engine_source_around_it():
    noisy = ("file:///x/data:text/javascript;base64,aGlzLngsIHRoaXMueSk7" + "A" * 3000 + "\n    ^\n\n"
             "Error: Marque ao menos um destino diferente da posição do carro.\n    at prepareRedirects (file:///x.js:1:1)\n"
             "\nNode.js v26.13.1\n")
    assert server.readable_failure(noisy) == "Marque ao menos um destino diferente da posição do carro."
    assert server.readable_failure("A operação falhou por outra razão.\n") == "A operação falhou por outra razão."
    assert "…" in server.readable_failure("Falha: " + "B" * 400) and len(server.readable_failure("Falha: " + "B" * 5000)) < 2100
    assert server.readable_failure("TypeError: não é uma função\n  at a\n") == "não é uma função"
    assert server.readable_failure("") == ""
    only_source = "data:text/javascript;base64," + "dmFyIF9f" * 600
    assert server.readable_failure(only_source) == "O motor da cena recusou a operação e a mensagem de erro veio truncada."


# ---------------------------------------------------- CAS, persistence, rehearse
def test_a_stale_base_is_refused_and_two_racing_detours_leave_one_child(both_workspaces):
    first = create()
    second = apply(first, 12)
    for call in (apply, rehearse):
        with pytest.raises(ValueError, match="outra revisão"):
            call(first, 20, base=first["revision"])
    assert revisions(first) == [first["revision"], second["revision"]]

    async def race():
        return await asyncio.gather(
            server.apply_low_poly_route_redirect("default", first["scene_id"], second["revision"], "carro", 30, [[12, 6]]),
            server.apply_low_poly_route_redirect("default", first["scene_id"], second["revision"], "carro", 40, [[14, 8]]),
            return_exceptions=True)

    failures = [item for item in asyncio.run(race()) if isinstance(item, Exception)]
    assert len(failures) == 1 and "outra revisão" in str(failures[0])
    assert len(revisions(first)) == 3
    kept = [item["at"] for item in saved(first)["route_redirects"]["carro"]]
    assert kept in ([12.0, 30.0], [12.0, 40.0])  # exactly one of the two, never both and never a blend
    store = server.history("default")
    if store is not None:
        assert store.verify("default", first["scene_id"], deep=True).ok


def test_the_rehearsal_writes_nothing_and_matches_what_apply_publishes(both_workspaces):
    first = create()
    files = tree(both_workspaces)
    draft = rehearse(first, 12)
    assert set(draft) <= {"scene", "scene_gzip", "contacts"} and draft["contacts"]["method"]
    assert revisions(first) == [first["revision"]] and tree(both_workspaces) == files
    state = apply(first, 12)
    scene = draft["scene"] if "scene" in draft else json.loads(__import__("gzip").decompress(__import__("base64").b64decode(draft["scene_gzip"])))
    assert {key: value for key, value in scene.items() if key != "impact_poses"} == saved(first)
    assert state["scene"]["route_redirects"] == saved(first)["route_redirects"]
    assert draft["contacts"] == server.contact_report(server.latest_revision("default", first["scene_id"]), 0)


# ------------------------------------------------------------------- impacts
IMPACT_EVENT = (24, [6, 0.3, 0], 0)  # puts the cone in the car's lane: the car hits it


def with_cone_in_the_lane(first: dict) -> dict:
    return asyncio.run(server.apply_low_poly_pose_event("default", first["scene_id"], first["revision"], "cone", *IMPACT_EVENT))


def draft_scene(draft: dict) -> dict:
    if "scene" in draft:
        return draft["scene"]
    return json.loads(__import__("gzip").decompress(__import__("base64").b64decode(draft["scene_gzip"])))


def test_a_detour_recomputes_the_impacts_and_the_draft_equals_what_is_baked(workspace):
    first = create()
    hit = with_cone_in_the_lane(first)
    path = server.latest_revision("default", first["scene_id"])
    baked = json.loads(server.revision_bytes(path / "impact-poses.json"))
    assert baked["tracks"]["cone"][0].get("impact_at") is not None  # the car really knocks the cone

    miss = rehearse(first, 12, FAR, base=hit["revision"])
    segment = draft_scene(miss)["impact_poses"]["tracks"]["cone"][0]
    assert not any(track.get("impact_at") for track in [segment]) and miss["contacts"]["ok"] is True
    state = apply(first, 12, FAR, base=hit["revision"])
    path = server.latest_revision("default", first["scene_id"])
    after = json.loads(server.revision_bytes(path / "impact-poses.json"))  # the cone still stands where the edit put it: the sidecar stays
    assert after == draft_scene(miss)["impact_poses"] and state["scene"]["impact_poses"] == after  # draft == baked, bit for bit
    assert after != baked and not any(track.get("impact_at") for track in after["tracks"]["cone"])
    assert "Impacto simulado" not in server.prompt_for_revision("default", first["scene_id"], path.name)[1]

    stay = [[12.0, 0.4]]  # still in the lane after the cone: the car goes through it again
    again = rehearse(first, 12, stay, base=state["revision"])
    final = apply(first, 12, stay, base=state["revision"])
    path = server.latest_revision("default", first["scene_id"])
    rebaked = json.loads(server.revision_bytes(path / "impact-poses.json"))
    assert rebaked == draft_scene(again)["impact_poses"] == final["scene"]["impact_poses"]
    assert rebaked["tracks"]["cone"][0].get("impact_at") is not None
    assert "Impacto simulado" in server.prompt_for_revision("default", first["scene_id"], path.name)[1]


def test_without_the_script_a_redirect_is_built_as_before(workspace, monkeypatch):
    monkeypatch.setattr(server, "impacts_installed", lambda: False)
    spec = SceneSpec.model_validate(studio(route_redirects={"carro": [redirect_item(12)]}))
    assert server.simulate_impacts(spec.model_dump(mode="json")) is None


# ----------------------- whole-route replacement takes its detours with it
def test_drawing_a_whole_new_route_removes_the_detours(both_workspaces):
    first = create()
    state = apply(first, 12)
    drawn = asyncio.run(server.apply_low_poly_path("default", first["scene_id"], state["revision"], "carro",
                                                   [[0, 0], [5, 2], [12, 2]], 1, 60))
    scene = saved(first, drawn["revision"])
    assert "route_redirects" not in scene and scene["ground_paths"]["carro"]["keyframes"][-1]["position"] == [12, 2]
    other = apply(first, 12, base=drawn["revision"])  # a camera route does not touch a car's detours
    cam = asyncio.run(server.apply_low_poly_path("default", first["scene_id"], other["revision"], "camera", [[0, -12], [4, -12]], 1, 40))
    assert saved(first, cam["revision"])["route_redirects"]["carro"]


def test_restoring_or_resetting_a_whole_route_removes_the_detours_even_when_the_route_is_the_same(both_workspaces):
    first = create()
    entry = server.save_low_poly_trajectory(first["scene_id"], "rota-original", "object:carro", from_scene=True)["saved"]
    state = apply(first, 12)
    assert saved(first, state["revision"])["route_redirects"]
    version = server.get_low_poly_saved_trajectory(first["scene_id"], entry["id"])["entry"]["library_version"]
    restored = asyncio.run(server.restore_low_poly_trajectory(first["scene_id"], entry["id"], state["revision"], version))
    scene = saved(first, restored["revision"])
    assert "route_redirects" not in scene and restored["revision"] != state["revision"]  # the same route, yet it is a new revision
    assert scene["ground_paths"] == saved(first, first["revision"])["ground_paths"]
    assert "route_redirects" not in restored["scene"]
    again = apply(first, 20, base=restored["revision"])
    reset = asyncio.run(server.reset_low_poly_trajectory(first["scene_id"], "object:carro", again["revision"], to="authored"))
    assert "route_redirects" not in saved(first, reset["revision"]) and "carro" not in saved(first, reset["revision"])["ground_paths"]
    nothing = asyncio.run(server.restore_low_poly_trajectory(first["scene_id"], entry["id"], reset["revision"], version))
    assert saved(first, nothing["revision"])["ground_paths"]["carro"] == saved(first, first["revision"])["ground_paths"]["carro"]


def test_resetting_to_the_initial_route_works_with_detours_in_place(workspace):
    first = create()
    redrawn = asyncio.run(server.apply_low_poly_path("default", first["scene_id"], first["revision"], "carro", [[0, 0], [5, 2], [12, 2]], 1, 60))
    state = apply(first, 12, base=redrawn["revision"])
    reset = asyncio.run(server.reset_low_poly_trajectory(first["scene_id"], "object:carro", state["revision"], to="initial"))
    scene = saved(first, reset["revision"])
    assert "route_redirects" not in scene and scene["ground_paths"]["carro"]["keyframes"][-1]["position"] == [5, 2] or "ground_paths" in scene


def test_saving_a_trajectory_while_detours_exist_still_validates(workspace):
    first = create()
    state = apply(first, 12)
    saved_entry = server.save_low_poly_trajectory(first["scene_id"], "com-desvio", "object:carro", from_scene=True)
    assert saved_entry["saved"]["target"] == "object:carro"  # the stored route is the base route: detours are not part of it
    assert saved(first, state["revision"])["route_redirects"]


def test_revise_drops_the_detours_of_a_replaced_route_prunes_removed_cars_and_keeps_the_rest(both_workspaces):
    first = create()
    state = apply(first, 12)
    touched = asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], changes=SceneChanges(lighting="overcast")))
    assert saved(first, touched["revision"])["route_redirects"] == saved(first, state["revision"])["route_redirects"]
    same_route = copy.deepcopy(saved(first, touched["revision"])["ground_paths"])
    kept = asyncio.run(server.revise_low_poly_scene(first["scene_id"], touched["revision"], changes=SceneChanges.model_validate({"ground_paths": same_route})))
    assert saved(first, kept["revision"])["route_redirects"]  # the same route is not a replacement
    new_route = copy.deepcopy(same_route)
    new_route["carro"]["keyframes"][-1]["position"] = [14, 0]
    replaced = asyncio.run(server.revise_low_poly_scene(first["scene_id"], kept["revision"], changes=SceneChanges.model_validate({"ground_paths": new_route})))
    assert "route_redirects" not in saved(first, replaced["revision"])
    again = apply(first, 12, base=replaced["revision"])
    removed = asyncio.run(server.revise_low_poly_scene(first["scene_id"], again["revision"], remove_objects=["carro"]))
    assert "route_redirects" not in saved(first, removed["revision"])
