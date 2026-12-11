"""Individual rhythm: a clock of its own for one car or one standing actor, in source seconds of the global clock."""

import asyncio
import copy
import inspect
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from choreography import scene_story_prompt, video_seconds  # noqa: E402
from paths import source_frame_at  # noqa: E402
from scene_spec import (  # noqa: E402
    OBJECT_SPEED_MAX_OBJECTS, OBJECT_SPEED_MAX_WINDOWS, SceneChanges, SceneSpec, SpeedWindow, editable_motion_ids,
    editable_object_speed_ids, local_source_frame, motion_edit_blockers, object_speed_blockers, redirect_blockers, source_end)

PIN = ["project", "scene_id", "base_revision", "object_id", "windows"]
SLOW = {"start": 1.0, "end": 2.0, "rate": 0.5}
STOP = {"start": 2.5, "end": 3.0, "rate": 0}
GLOBAL = [{"start": 1.0, "end": 2.0, "rate": 0.5}]


def scene_data(**extra) -> dict:
    """A car, a bus and a walking actor on lanes four metres or more apart: nothing touches at the global clock."""
    data = {
        "name": "ritmo", "preset": "urban_street", "insertion_appearance": "clay",
        "animation": {"frames": 96, "fps": 24},
        "camera": {"location": [6, -12, 6], "target": [4, 0, 1]},
        "objects": [
            {"id": "carro", "kind": "car", "variant": "sedan", "location": [0, 0, 0]},
            {"id": "onibus", "kind": "bus", "location": [0, 5, 0], "keyframes": [{"frame": 90, "location": [10, 5, 0]}]},
            {"id": "ator", "kind": "actor", "actor": {"model": "male"}, "location": [0, -6, 0]},
            {"id": "caixa", "kind": "cube", "location": [2, 9, 0]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {
            "carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]},
            "ator": {"keyframes": [{"frame": 1, "position": [0, -6]}, {"frame": 90, "position": [6, -6]}]},
        },
    }
    data.update(extra)
    return data


def crossing(windows=None) -> dict:
    """Car A crosses the junction early, car B arrives late: only a stop of A at the junction makes them touch."""
    data = scene_data(
        objects=[{"id": "a", "kind": "car", "variant": "sedan", "location": [-10, 0, 0]},
                 {"id": "b", "kind": "car", "variant": "taxi", "location": [0, -30, 0], "rotation_z": 90},
                 {"id": "piso", "kind": "ground"}],
        ground_paths={"a": {"keyframes": [{"frame": 1, "position": [-10, 0]}, {"frame": 40, "position": [10, 0]}]},
                      "b": {"keyframes": [{"frame": 1, "position": [0, -30]}, {"frame": 80, "position": [0, 0]}]}})
    if windows:
        data["object_speed_windows"] = windows
    return data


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
    return asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate(data or scene_data())))


def rhythm(first: dict, object_id: str, windows, base: str | None = None) -> dict:
    return asyncio.run(server.apply_low_poly_object_speed(
        "default", first["scene_id"], base or first["revision"], object_id, [SpeedWindow(**item) for item in windows]))


def rehearse(first: dict, object_id: str, windows, base: str | None = None) -> dict:
    return asyncio.run(server.rehearse_low_poly_object_speed(
        "default", first["scene_id"], base or first["revision"], object_id, [SpeedWindow(**item) for item in windows]))


def saved(scene_id: str, revision: str) -> dict:
    return server.get_low_poly_scene(scene_id, revision)["scene"]


def revisions(scene_id: str) -> list[str]:
    return [item["revision"] for item in server.list_low_poly_scenes()["scenes"][0]["revisions"] if item["scene_id"] == scene_id]


def refusal(call, match: str):
    with pytest.raises(server.Refusal, match=match):
        call()


# -------------------------------------------------------------------- the spec
def test_the_field_round_trips_and_an_empty_one_is_not_serialized():
    assert "object_speed_windows" not in SceneSpec.model_validate(scene_data()).model_dump(mode="json")
    spec = SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [SLOW, STOP], "ator": [SLOW]}))
    assert spec.model_dump(mode="json")["object_speed_windows"] == {"carro": [SLOW, STOP], "ator": [SLOW]}
    assert SceneSpec.model_validate(spec.model_dump(mode="json")) == spec
    assert "object_speed_windows" not in SceneChanges.model_fields  # the field is saved by the rhythm tools and by whole scenes


@pytest.mark.parametrize("windows,match", [
    ([{"start": 2, "end": 3, "rate": 0.5}, {"start": 1, "end": 2.5, "rate": 0.5}], "em ordem, sem sobreposição"),
    ([{"start": 1, "end": 2, "rate": 0.5}, {"start": 1.5, "end": 2.5, "rate": 0.5}], "em ordem, sem sobreposição"),
    ([{"start": 1, "end": 1.02, "rate": 0.5}], "ao menos 1 quadro-fonte"),
    ([{"start": 3, "end": 4, "rate": 0.5}], "o último instante que o vídeo mostra"),  # 95/24 = 3.958 s is the last one shown
    ([{"start": 1, "end": 2, "rate": 5}], ""),
    ([{"start": 1, "end": 2, "rate": -1}], ""),
    ([{"start": -1, "end": 2, "rate": 0.5}], ""),
    ([{"start": 2, "end": 1, "rate": 0.5}], "ao menos 1 quadro-fonte"),
])
def test_windows_must_be_ordered_apart_visible_and_in_range(windows, match):
    with pytest.raises(ValidationError, match=match or None):
        SceneSpec.model_validate(scene_data(object_speed_windows={"carro": windows}))


def test_windows_may_touch_and_end_on_the_last_visible_second():
    last = (source_end(SceneSpec.model_validate(scene_data()).animation) - 1) / 24
    SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [
        {"start": 1, "end": 2, "rate": 0.5}, {"start": 2, "end": last, "rate": 2}]}))
    with pytest.raises(ValidationError, match="o último instante"):
        SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [{"start": 1, "end": last + 0.01, "rate": 2}]}))


def test_the_last_visible_second_follows_the_global_windows():
    spec = SceneSpec.model_validate(scene_data(animation={"frames": 96, "fps": 24, "speed_windows": [{"start": 1, "end": 2, "rate": 0}]}))
    last = (source_end(spec.animation) - 1) / 24
    assert last == pytest.approx(95 / 24 - 1)  # a one-second freeze removes one second of source
    with pytest.raises(ValidationError, match="o último instante"):
        SceneSpec.model_validate({**spec.model_dump(mode="json"), "object_speed_windows": {"carro": [{"start": 1, "end": 3, "rate": 0.5}]}})


def test_the_limits_per_object_and_per_scene():
    many = [{"start": i / 4, "end": i / 4 + 0.2, "rate": 0.5} for i in range(OBJECT_SPEED_MAX_WINDOWS + 1)]
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(scene_data(object_speed_windows={"carro": many}))
    SceneSpec.model_validate(scene_data(object_speed_windows={"carro": many[:OBJECT_SPEED_MAX_WINDOWS]}))
    crowd = [{"id": f"c{i}", "kind": "car", "location": [i * 6, 0, 0]} for i in range(OBJECT_SPEED_MAX_OBJECTS + 1)]
    paths = {f"c{i}": {"keyframes": [{"frame": 1, "position": [i * 6, 0]}, {"frame": 60, "position": [i * 6, 5]}]} for i in range(OBJECT_SPEED_MAX_OBJECTS + 1)}
    windows = {f"c{i}": [SLOW] for i in range(OBJECT_SPEED_MAX_OBJECTS + 1)}
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(scene_data(objects=crowd, ground_paths=paths, object_speed_windows=windows))
    SceneSpec.model_validate(scene_data(objects=crowd, ground_paths=paths, object_speed_windows=dict(list(windows.items())[:OBJECT_SPEED_MAX_OBJECTS])))


def test_an_unknown_object_is_refused():
    with pytest.raises(ValidationError, match="objeto inexistente: fantasma"):
        SceneSpec.model_validate(scene_data(object_speed_windows={"fantasma": [SLOW]}))


# ------------------------------------------------------- who can have a clock of its own
def actor(**fields) -> dict:
    return {"id": "ator", "kind": "actor", "actor": {"model": "male", **fields}, "location": [0, -6, 0]}


@pytest.mark.parametrize("change,eligible", [
    ({}, ["carro", "onibus", "ator"]),
    ({"objects": [actor(pose="seated")]}, []),
    ({"objects": [actor(pose="driving")]}, []),
    ({"objects": [actor(motion="Idle_Loop")]}, []),
    ({"objects": [actor(model="universal_male")]}, []),
    ({"objects": [{"id": "ator", "kind": "actor", "location": [0, -6, 0], "keyframes": [{"frame": 40, "location": [5, -6, 0]}]}]}, ["ator"]),  # the default actor is the original, standing
    ({"objects": [{"id": "moto", "kind": "motorcycle", "location": [0, 0, 0], "keyframes": [{"frame": 40, "location": [9, 0, 0]}]}]}, ["moto"]),
    ({"objects": [{"id": "moto", "kind": "motorcycle", "location": [0, 0, 0], "rider": {"model": "male"},
                   "keyframes": [{"frame": 40, "location": [9, 0, 0]}]}]}, []),
    ({"objects": [{"id": "parado", "kind": "car", "location": [0, 0, 0]}]}, []),  # nothing moves it
    ({"objects": [{"id": "gira", "kind": "car", "location": [0, 0, 0], "keyframes": [{"frame": 40, "location": [0, 0, 0], "rotation_z": 90}]}]}, []),
    ({"objects": [{"id": "caixa", "kind": "cube", "location": [0, 0, 0], "keyframes": [{"frame": 40, "location": [9, 0, 0]}]}]}, []),
])
def test_only_procedural_vehicles_and_standing_actors_that_travel_are_eligible(change, eligible):
    data = scene_data(**change)
    if "objects" in change:
        data["ground_paths"] = {}
    assert editable_object_speed_ids(SceneSpec.model_validate(data)) == eligible


def test_a_library_vehicle_and_a_recipe_are_not_eligible():
    library = {"id": "taxi", "kind": "library_vehicle", "library_asset": "vehicle:teste", "location": [0, 0, 0],
               "keyframes": [{"frame": 40, "location": [9, 0, 0]}]}
    spec = SceneSpec.model_validate(scene_data(objects=[library], ground_paths={}))
    assert "taxi" in object_speed_blockers(spec) and "biblioteca" in object_speed_blockers(spec)["taxi"]


@pytest.mark.parametrize("update,word", [
    ({"physics_drop": "caixa"}, "física"), ({"choreography": True}, "coreografia"),
    ({"route_redirects": {"carro": []}}, "física de impactos"), ({"world_profile": "realistic"}, "Realista"),
])
def test_a_scene_that_cannot_take_it_blocks_every_object(update, word):
    spec = SceneSpec.model_validate(scene_data()).model_copy(update=update)
    blocked = object_speed_blockers(spec)
    assert set(blocked) == {obj.id for obj in spec.objects} and all(word in reason for reason in blocked.values())
    assert editable_object_speed_ids(spec) == []


def test_a_scene_that_generates_impact_physics_cannot_hold_it_and_cannot_gain_it_later():
    studio = scene_data(preset="studio", objects=[
        {"id": "a", "kind": "car", "location": [0, 0, 0]}, {"id": "b", "kind": "car", "location": [0, 6, 0]},
        {"id": "ator", "kind": "actor", "location": [0, -6, 0]}, {"id": "piso", "kind": "ground"}],
        ground_paths={"a": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]},
                      "b": {"keyframes": [{"frame": 1, "position": [0, 6]}, {"frame": 60, "position": [12, 6]}]},
                      "ator": {"keyframes": [{"frame": 1, "position": [0, -6]}, {"frame": 60, "position": [6, -6]}]}})
    assert editable_object_speed_ids(SceneSpec.model_validate(studio)) == ["a", "b", "ator"]  # the bench: no reaction, no impacts
    with_reaction = {**studio, "vehicle_impact_response": True}
    assert editable_object_speed_ids(SceneSpec.model_validate(with_reaction)) == []
    with pytest.raises(ValidationError, match="física de impactos"):
        SceneSpec.model_validate({**with_reaction, "object_speed_windows": {"ator": [SLOW]}})
    solid = {**studio, "objects": [*studio["objects"], {"id": "cone", "kind": "cone", "location": [6, 0, 0]}],
             "pose_events": {"cone": [{"at": 10, "location": [6, 0, 0]}]}}
    with pytest.raises(ValidationError, match="física de impactos"):
        SceneSpec.model_validate({**solid, "object_speed_windows": {"ator": [SLOW]}})


def test_the_realistic_profile_has_one_clock_and_the_other_profiles_take_the_exception():
    for profile in ("studio", "cartoon", "fantasy"):
        spec = SceneSpec.model_validate(scene_data(world_profile=profile, object_speed_windows={"carro": [SLOW]}))
        assert "carro" in editable_object_speed_ids(spec)
    with pytest.raises(ValidationError, match="Realista usa um relógio comum.*Remova as janelas de ritmo ou escolha o perfil Cartunesco ou Fantástico"):
        SceneSpec.model_validate(scene_data(world_profile="realistic", object_speed_windows={"carro": [SLOW], "ator": [SLOW]}))
    assert editable_object_speed_ids(SceneSpec.model_validate(scene_data(world_profile="realistic"))) == []


def test_a_clock_of_its_own_excludes_temporal_offsets_pose_events_and_redirects():
    base = SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [SLOW]}))
    assert "carro" in motion_edit_blockers(base) and "ritmo individual" in motion_edit_blockers(base)["carro"]
    assert "carro" not in editable_motion_ids(base) and "carro" in redirect_blockers(base)
    with pytest.raises(ValidationError, match="ritmo individual"):
        SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [SLOW]},
                                            motion_offsets={"carro": [{"start_frame": 10, "end_frame": 30, "offset": [0, 1]}]}))


# ------------------------------------------------------------------ the clock itself
def test_the_local_clock_is_sourceFrameAt_applied_to_the_global_source_frame():
    spec = SceneSpec.model_validate(scene_data(animation={"frames": 96, "fps": 24, "speed_windows": GLOBAL},
                                               object_speed_windows={"carro": [SLOW, STOP]}))
    windows = spec.object_speed_windows["carro"]
    for screen in (1, 13, 25, 40, 61, 73, 96):
        glob = source_frame_at(screen, spec.animation)
        # half a source second of slow motion costs a quarter second: local = global − 12·0.5·… as the integral says
        expected = max(1, glob + 24 * sum(max(0, min((glob - 1) / 24, w.end) - w.start) * (w.rate - 1) for w in windows))
        assert local_source_frame(glob, 24, windows) == pytest.approx(expected, abs=1e-9)
    assert local_source_frame(1, 24, windows) == 1  # nothing before the first window changes
    assert local_source_frame(1 + 1.0 * 24, 24, windows) == 25  # the first window starts here
    assert local_source_frame(1 + 2.0 * 24, 24, windows) == pytest.approx(1 + 24 * 1.5)  # a second at half speed lost half of it


@pytest.mark.skipif(not shutil.which("node"), reason="node missing")
def test_the_local_clock_matches_the_browser_function():
    cases = [(frame / 4, [SLOW, STOP]) for frame in range(4, 380, 7)]
    script = ("import {sourceFrameAt} from %s;let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify("
              "JSON.parse(s).map(([f,w])=>sourceFrameAt(f,24,w)))));") % json.dumps((ROOT / "web/motion-offsets.js").as_uri())
    done = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(cases), text=True, capture_output=True, check=True)
    windows = [SpeedWindow(**item) for item in (SLOW, STOP)]
    for (frame, _), browser in zip(cases, json.loads(done.stdout)):
        assert local_source_frame(frame, 24, windows) == browser, frame  # bit for bit, as the global clock is


# ------------------------------------------------------------------ the state
def test_the_state_lists_the_ids_on_every_poll(both_workspaces):
    assert server.director_state("default", None)["object_speed_editable_ids"] == []
    first = create()
    full = server.director_state("default", first["scene_id"])
    quiet = server.director_state("default", first["scene_id"], after_revision=first["revision"])
    assert full["object_speed_editable_ids"] == quiet["object_speed_editable_ids"] == ["carro", "onibus", "ator"] and "scene" not in quiet
    packed = server.panel_payload({**full, "scene": {**full["scene"], "padding": "x" * (600 * 1024)}})
    assert "scene" not in packed and packed["object_speed_editable_ids"] == ["carro", "onibus", "ator"]


def test_both_tools_take_exactly_the_contract_fields_and_are_app_only():
    tools = {item.name: item for item in asyncio.run(server.mcp.list_tools())}
    for name, function in (("apply_low_poly_object_speed", server.apply_low_poly_object_speed),
                           ("rehearse_low_poly_object_speed", server.rehearse_low_poly_object_speed)):
        tool = tools[name]
        assert tool.input_schema["required"] == PIN and set(tool.input_schema["properties"]) == set(PIN)
        assert tool.meta["ui"]["visibility"] == ["app"]
        assert list(inspect.signature(function).parameters) == PIN
        assert tool.input_schema["properties"]["windows"]["maxItems"] == OBJECT_SPEED_MAX_WINDOWS
    assert tools["rehearse_low_poly_object_speed"].annotations.read_only_hint is True


# ------------------------------------------------------------------ apply and rehearse
def test_apply_saves_the_canonical_list_and_changes_nothing_else(both_workspaces):
    first = create()
    before = saved(first["scene_id"], first["revision"])
    state = rhythm(first, "carro", [{"start": 2.5, "end": 3.0000000004, "rate": 0}, {"start": 1.0, "end": 1.5, "rate": 1},
                                    {"start": 1.00000000049, "end": 2.0, "rate": 0.5}])
    after = saved(first["scene_id"], state["revision"])
    assert after["object_speed_windows"] == {"carro": [SLOW, {"start": 2.5, "end": 3.0, "rate": 0}]}  # sorted, rounded, normal dropped
    assert {key: value for key, value in after.items() if key != "object_speed_windows"} == before
    assert state["revision"] != first["revision"] and state["object_speed_editable_ids"] == ["carro", "onibus", "ator"]
    assert "scene" in state or "scene_gzip" in state
    assert server.get_low_poly_scene(first["scene_id"], state["revision"])["parent_revision"] == first["revision"]
    assert saved(first["scene_id"], first["revision"]) == before
    store = server.history("default")
    if store is not None:
        assert store.verify("default", first["scene_id"], deep=True).ok and store.head("default", first["scene_id"]) == state["revision"]


def test_the_same_list_is_not_a_new_revision_and_an_empty_one_clears(both_workspaces):
    first = create()
    one = rhythm(first, "carro", [SLOW])
    assert revisions(first["scene_id"]).count(one["revision"]) == 1
    count = len(revisions(first["scene_id"]))
    again = rhythm(first, "carro", [SLOW], base=one["revision"])
    assert again["revision"] == one["revision"] and len(revisions(first["scene_id"])) == count
    normal_only = rhythm(first, "ator", [{"start": 1, "end": 2, "rate": 1}], base=one["revision"])
    assert normal_only["revision"] == one["revision"]  # normal is the absence of a window: nothing to save
    cleared = rhythm(first, "carro", [], base=one["revision"])
    assert cleared["revision"] != one["revision"] and "object_speed_windows" not in saved(first["scene_id"], cleared["revision"])
    assert saved(first["scene_id"], cleared["revision"]) == saved(first["scene_id"], first["revision"])


def test_editing_one_object_keeps_the_windows_of_the_others(both_workspaces):
    first = create()
    one = rhythm(first, "carro", [SLOW])
    two = rhythm(first, "ator", [STOP], base=one["revision"])
    assert saved(first["scene_id"], two["revision"])["object_speed_windows"] == {"carro": [SLOW], "ator": [STOP]}
    three = rhythm(first, "carro", [SLOW, STOP], base=two["revision"])
    assert saved(first["scene_id"], three["revision"])["object_speed_windows"] == {"carro": [SLOW, STOP], "ator": [STOP]}
    four = rhythm(first, "carro", [], base=three["revision"])
    assert saved(first["scene_id"], four["revision"])["object_speed_windows"] == {"ator": [STOP]}


def test_rehearse_returns_the_draft_and_the_audit_and_publishes_nothing(both_workspaces):
    first = create()
    count = len(revisions(first["scene_id"]))
    draft = rehearse(first, "carro", [SLOW])
    assert draft["scene"]["object_speed_windows"] == {"carro": [SLOW]} and draft["contacts"]["ok"] and "summary" in draft["contacts"]
    assert len(revisions(first["scene_id"])) == count and "object_speed_windows" not in saved(first["scene_id"], first["revision"])
    assert set(draft) == {"scene", "contacts"}
    cleared = rehearse(first, "carro", [])
    assert "object_speed_windows" not in cleared["scene"]


def test_the_refusals_say_why(both_workspaces):
    first = create()
    one = rhythm(first, "carro", [SLOW])
    refusal(lambda: rhythm(first, "carro", [STOP], base=first["revision"]), "outra revisão")  # stale base
    refusal(lambda: rehearse(first, "carro", [STOP], base=first["revision"]), "outra revisão")
    refusal(lambda: rhythm(first, "fantasma", [SLOW], base=one["revision"]), "Objeto inexistente")
    refusal(lambda: rhythm(first, "caixa", [SLOW], base=one["revision"]), "Só veículos procedurais e atores em pé")
    refusal(lambda: rehearse(first, "piso", [SLOW], base=one["revision"]), "Só veículos procedurais e atores em pé")
    refusal(lambda: rhythm(first, "carro", [{"start": 1, "end": 2.5, "rate": 0.5}, {"start": 2, "end": 3, "rate": 0}], base=one["revision"]), "em ordem, sem sobreposição")
    refusal(lambda: rhythm(first, "carro", [{"start": 3, "end": 4, "rate": 0.5}], base=one["revision"]), "o último instante")
    assert revisions(first["scene_id"]).count(one["revision"]) == 1 and len(revisions(first["scene_id"])) == 2


# -------------------------------------------------- the contact audit: the proof of the rhythm
def test_the_cross_route_scene_has_no_contact_until_a_stop_makes_one(both_workspaces):
    first = create(crossing())
    assert rehearse(first, "a", [{"start": 0.2, "end": 0.6, "rate": 0.5}])["contacts"]["ok"]  # a slowdown that still clears the junction
    stop = [{"start": 0.8, "end": 3.0, "rate": 0}]  # A halts in the junction until B arrives
    count = len(revisions(first["scene_id"]))
    for call in (lambda: rehearse(first, "a", stop), lambda: rhythm(first, "a", stop)):
        with pytest.raises(server.Refusal) as caught:
            call()
        text = str(caught.value)
        assert text.startswith("Contato recusado: a (ritmo individual: parada total de 0.8 a 3 s do tempo-fonte global) encosta em b")
        assert "Regra: o ritmo individual vale para trajetórias sem contato entre objetos; o motor usa um único relógio para colisões" in text
        assert "Correção:" in text and "windows = []" in text
    assert len(revisions(first["scene_id"])) == count  # nothing was saved


def test_the_build_applies_the_rule_to_a_revision_that_arrives_by_another_path(both_workspaces):
    with pytest.raises(server.Refusal, match="Contato recusado: a \\(ritmo individual"):
        create(crossing({"a": [{"start": 0.8, "end": 3.0, "rate": 0}]}))
    first = create(crossing({"a": [{"start": 0.2, "end": 0.6, "rate": 0.5}]}))  # allowed: it clears the junction
    assert saved(first["scene_id"], first["revision"])["object_speed_windows"] == {"a": [{"start": 0.2, "end": 0.6, "rate": 0.5}]}
    count = len(revisions(first["scene_id"]))
    refusal(lambda: asyncio.run(server.revise_low_poly_scene(
        first["scene_id"], first["revision"], changes=SceneChanges(ground_paths={
            "a": {"keyframes": [{"frame": 1, "position": [-10, 0]}, {"frame": 40, "position": [10, 0]}]},
            "b": {"keyframes": [{"frame": 1, "position": [0, -30]}, {"frame": 30, "position": [0, 0]}]}}), require_current=True)), "Contato recusado")
    assert len(revisions(first["scene_id"])) == count


def test_the_audit_looks_at_every_local_target_and_ignores_near_misses_and_other_pairs(monkeypatch):
    spec = SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [SLOW], "ator": [STOP]}))
    contact = {"a": "onibus", "b": "caixa", "start_seconds": 1, "end_seconds": 2, "start_frame": 25, "end_frame": 49}
    near = {"a": "carro", "b": "onibus", "start_seconds": 1, "end_seconds": 2}
    report = {"contacts": [contact], "between_frames": [], "near_misses": [near]}
    monkeypatch.setattr(server, "draft_contact_report", lambda scene, clearance, impacts=None: report)
    assert server.audit_object_speed(spec) is report  # a contact between two objects with the global clock is not this rule's
    report = {"contacts": [], "between_frames": [], "near_misses": [near]}
    assert server.audit_object_speed(spec) is report
    for key, other in (("contacts", {**contact, "a": "ator", "b": "onibus"}), ("between_frames", {
            "a": "caixa", "b": "carro", "start_frame": 10, "end_frame": 11, "screen_frame": 10.5, "source_frame": 10.25})):
        report = {"contacts": [], "between_frames": [], "near_misses": [], key: [other]}
        with pytest.raises(server.Refusal, match="Contato recusado: (ator|carro) \\(ritmo individual"):
            server.audit_object_speed(spec)


# ------------------------------------------------------------------ later bindings
def test_switching_to_realistic_is_refused_and_keeps_the_revision(both_workspaces):
    first = create()
    one = rhythm(first, "carro", [SLOW])
    count = len(revisions(first["scene_id"]))
    call = lambda: asyncio.run(server.apply_low_poly_world_profile("default", first["scene_id"], one["revision"], "realistic"))
    refusal(call, "Realista usa um relógio comum.*em carro.*escolha o perfil Cartunesco ou Fantástico")
    refusal(lambda: asyncio.run(server.rehearse_low_poly_world_profile("default", first["scene_id"], one["revision"], "realistic")), "Realista")
    refusal(lambda: asyncio.run(server.revise_low_poly_scene(
        first["scene_id"], one["revision"], changes=SceneChanges(world_profile="realistic"), require_current=True)), "Realista")
    assert len(revisions(first["scene_id"])) == count and server.latest_revision("default", first["scene_id"]).name == one["revision"]
    cartoon = asyncio.run(server.apply_low_poly_world_profile("default", first["scene_id"], one["revision"], "cartoon"))
    assert saved(first["scene_id"], cartoon["revision"])["object_speed_windows"] == {"carro": [SLOW]}
    cleared = rhythm(first, "carro", [], base=cartoon["revision"])
    realistic = asyncio.run(server.apply_low_poly_world_profile("default", first["scene_id"], cleared["revision"], "realistic"))
    assert saved(first["scene_id"], realistic["revision"])["world_profile"] == "realistic" and realistic["object_speed_editable_ids"] == []
    refusal(lambda: rhythm(first, "carro", [SLOW], base=realistic["revision"]), "Realista usa um relógio comum")


def test_nothing_that_generates_impact_physics_can_be_added_to_a_scene_with_the_rhythm(both_workspaces):
    studio = scene_data(preset="studio", objects=[
        {"id": "a", "kind": "car", "location": [0, 0, 0]}, {"id": "b", "kind": "car", "location": [0, 8, 0]},
        {"id": "ator", "kind": "actor", "location": [0, -8, 0]}, {"id": "cone", "kind": "cone", "location": [30, 30, 0]},
        {"id": "piso", "kind": "ground"}],
        ground_paths={"a": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]},
                      "b": {"keyframes": [{"frame": 1, "position": [0, 8]}, {"frame": 60, "position": [12, 8]}]},
                      "ator": {"keyframes": [{"frame": 1, "position": [0, -8]}, {"frame": 60, "position": [6, -8]}]}})
    first = create(studio)
    one = rhythm(first, "ator", [SLOW])
    base = one["revision"]
    count = len(revisions(first["scene_id"]))
    refusal(lambda: asyncio.run(server.apply_low_poly_vehicle_response("default", first["scene_id"], base, True)), "ritmo individual")
    refusal(lambda: asyncio.run(server.apply_low_poly_pose_event("default", first["scene_id"], base, "cone", 10, [30, 30, 0], 0)), "física de impactos")
    refusal(lambda: asyncio.run(server.apply_low_poly_route_redirect("default", first["scene_id"], base, "a", 10, [[5, 3], [10, 4]])), "física de impactos")
    assert len(revisions(first["scene_id"])) == count


def test_removing_an_object_drops_its_windows(both_workspaces):
    first = create()
    one = rhythm(first, "carro", [SLOW])
    two = rhythm(first, "ator", [STOP], base=one["revision"])
    removed = asyncio.run(server.revise_low_poly_scene(first["scene_id"], two["revision"], remove_objects=["carro"], require_current=True))
    assert saved(first["scene_id"], removed["revision"])["object_speed_windows"] == {"ator": [STOP]}


# ------------------------------------------------------------------ the script
def test_the_script_names_the_targets_the_source_seconds_the_effect_and_the_world():
    spec = SceneSpec.model_validate(scene_data(object_speed_windows={"carro": [SLOW, STOP]}))
    text = scene_story_prompt(spec)
    assert "RITMO POR ELEMENTO" in text and "RELÓGIO GLOBAL" not in text
    assert "o resto do mundo (câmera e demais objetos) segue sempre o relógio global, sem janelas de velocidade." in text
    assert "- carro: 1–2 s-fonte: 50% da velocidade só nele (câmera lenta; fica 0.500 s atrás do mundo)." in text
    assert "- carro: 2.5–3 s-fonte: parada total (0×). carro fica congelado na pose enquanto o resto do mundo continua." in text
    assert "Depois da última janela, carro segue 1.000 s atrás do mundo, no mesmo ritmo global." in text
    assert "no vídeo" not in text  # without global windows the video seconds are the source seconds


def test_the_script_adds_the_video_seconds_when_the_world_has_global_windows():
    spec = SceneSpec.model_validate(scene_data(animation={"frames": 96, "fps": 24, "speed_windows": GLOBAL},
                                               object_speed_windows={"ator": [{"start": 2.5, "end": 3.0, "rate": 2}]}))
    text = scene_story_prompt(spec)
    start, end = (f"{video_seconds(1 + second * 24, spec.animation):.3f}" for second in (2.5, 3.0))
    assert f"- ator: 2.5–3 s-fonte (no vídeo: {start}–{end} s): 200% da velocidade só nele (acelerado; fica 0.500 s à frente do mundo)." in text
    assert "RELÓGIO GLOBAL" in text and "descrito em RELÓGIO GLOBAL." in text
    assert "Depois da última janela, ator segue 0.500 s à frente do mundo" in text


def test_a_scene_without_the_rhythm_reads_as_it_always_did():
    text = scene_story_prompt(SceneSpec.model_validate(scene_data()))
    assert "RITMO POR ELEMENTO" not in text and "relógio próprio" not in text
