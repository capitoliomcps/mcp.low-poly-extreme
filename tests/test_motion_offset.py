"""Temporary position corrections (motion_offsets): the spec, the clock conversion and the app tool."""

import asyncio
import copy
import inspect
import json
import math
from pathlib import Path
import sys

import pytest
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from crowd_spec import CrowdRecord  # noqa: E402
from paths import source_frame, source_instant, source_interval  # noqa: E402
from scene_spec import (  # noqa: E402
    MotionOffset, ObjectChanges, SceneChanges, SceneSpec, editable_motion_ids, editable_prop_ids, motion_edit_blockers,
    prop_edit_blockers)

WINDOWS = [{"start": 1.0, "end": 2.0, "rate": 0.5}, {"start": 2.0, "end": 3.0, "rate": 0}]  # slow, then frozen at source 37


def scene_data(windows=False, **extra) -> dict:
    data = {
        "name": "motion-offset", "preset": "studio", "insertion_appearance": "clay",
        "animation": {"frames": 96, "fps": 24, **({"speed_windows": copy.deepcopy(WINDOWS)} if windows else {})},
        "camera": {"location": [6, -12, 6], "target": [4, 0, 1]},
        "objects": [
            {"id": "carro", "kind": "car", "variant": "sedan", "location": [0, 0, 0]},
            {"id": "onibus", "kind": "bus", "location": [0, 4, 0], "keyframes": [{"frame": 24, "location": [10, 4, 0]}]},
            {"id": "caixa", "kind": "cube", "location": [2, 6, 0]},
            {"id": "giro", "kind": "car", "variant": "sedan", "location": [0, -4, 0],
             "keyframes": [{"frame": 24, "location": [0, -4, 0], "rotation_z": 90}]},  # turns on the spot: no displacement
            {"id": "movel", "kind": "cube", "location": [0, 8, 0], "keyframes": [{"frame": 24, "location": [3, 8, 0]}]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {"carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]}},
    }
    data.update(extra)
    return data


def span(start, end, offset=(1, 0)) -> dict:
    return {"start_frame": start, "end_frame": end, "offset": list(offset)}


def spec_with(offsets: dict, **extra) -> dict:
    return scene_data(motion_offsets=offsets, **extra)


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    return tmp_path / "workspace"


@pytest.fixture(params=[False, True], ids=["legado", "compacto"])
def both_workspaces(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(request.param)))
    return tmp_path / "workspace"


def create(data: dict | None = None) -> dict:
    return asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate(data or scene_data())))


def offset(first: dict, object_id: str, start, end, delta, base: str | None = None) -> dict:
    return asyncio.run(server.apply_low_poly_motion_offset(
        "default", first["scene_id"], base or first["revision"], object_id, start, end, delta))


def saved(scene_id: str, revision: str) -> dict:
    return server.get_low_poly_scene(scene_id, revision)["scene"]


def revisions(scene_id: str) -> list[str]:
    return [item["revision"] for item in server.list_low_poly_scenes()["scenes"][0]["revisions"] if item["scene_id"] == scene_id]


# -------------------------------------------------------------------- the spec
def test_a_valid_correction_round_trips_and_an_empty_field_is_not_serialized():
    plain = SceneSpec.model_validate(scene_data())
    assert "motion_offsets" not in plain.model_dump(mode="json")  # existing scenes keep their exact serialization
    spec = SceneSpec.model_validate(spec_with({"carro": [span(10, 20, (2, -1)), span(20, 30, (0, 3))], "onibus": [span(5, 9.5)]}))
    dumped = spec.model_dump(mode="json")["motion_offsets"]
    assert dumped["carro"][0] == span(10, 20, (2, -1)) and dumped["carro"][1]["start_frame"] == 20  # touching spans are fine
    assert SceneSpec.model_validate(spec.model_dump(mode="json")) == spec
    assert SceneChanges(motion_offsets={"carro": [MotionOffset(start_frame=3, end_frame=9, offset=(1, 1))]}).motion_offsets


@pytest.mark.parametrize("bad,match", [
    ({"carro": [span(10, 12)]}, "mais de 2 quadros-fonte"),  # exactly two frames is a jump, not a transition
    ({"carro": [span(10, 11)]}, "mais de 2 quadros-fonte"),
    ({"carro": [span(20, 10)]}, "mais de 2 quadros-fonte"),
    ({"carro": [span(10, 20, (float("nan"), 0))]}, ""),
    ({"carro": [span(10, 20, (float("inf"), 0))]}, ""),
    ({"carro": [span(10, 20, (1001, 0))]}, ""),
    ({"carro": [span(10, 20, (1, 2, 3))]}, ""),
    ({"carro": [span(0.5, 9)]}, ""),  # source frames start at 1
    ({"carro": [span(10, 20), span(15, 30)]}, "sem sobreposição"),
    ({"carro": [span(30, 40), span(10, 20)]}, "sem sobreposição"),
    ({"carro": []}, ""),
    ({"carro": [span(i * 5 + 1, i * 5 + 5) for i in range(17)]}, ""),
    ({"fantasma": [span(10, 20)]}, "inexistente"),
    ({"giro": [span(10, 20)]}, "keyframes"),  # a vehicle that only turns has no displacement to correct
    ({"movel": [span(10, 20)]}, "keyframes"),  # animated, but not a vehicle
    ({"piso": [span(10, 20)]}, "Chão"),
])
def test_invalid_corrections_are_refused_with_a_reason(bad, match):
    with pytest.raises(ValidationError, match=match or None):
        SceneSpec.model_validate(spec_with(bad))


def test_the_eligible_objects_are_static_pieces_and_vehicles_that_travel():
    spec = SceneSpec.model_validate(scene_data())
    assert editable_motion_ids(spec) == ["carro", "onibus", "caixa"]
    assert editable_prop_ids(spec) == ["caixa", ]  # the prop editor still refuses everything animated
    assert set(motion_edit_blockers(spec)) == {"giro", "movel", "piso"}


def test_actors_recipes_physics_and_choreography_never_take_a_correction():
    data = scene_data()
    data["objects"] += [{"id": "ator", "kind": "actor", "actor": {"model": "male"}, "location": [5, 5, 0]},
                        {"id": "pedestre", "kind": "car", "variant": "taxi", "location": [1, 1, 0]}]
    spec = SceneSpec.model_validate(data).model_copy(update={"crowds": {"multidao": CrowdRecord.model_construct(object_ids=["pedestre"])}})
    blocked = motion_edit_blockers(spec)
    assert "Atores" in blocked["ator"] and "receita" in blocked["pedestre"]
    assert editable_motion_ids(spec) == ["carro", "onibus", "caixa"]
    for example in ("extreme-queda", "extreme-transporte", "coreografia-porta", "coreografia-produto"):
        scene = SceneSpec.model_validate(json.loads((ROOT / "examples" / f"{example}.json").read_text()))
        assert editable_motion_ids(scene) == [], example


def test_a_library_vehicle_with_a_route_is_eligible():
    data = scene_data()
    data["objects"].append({"id": "frota", "kind": "library_vehicle", "library_asset": "vehicle:teste", "location": [0, 12, 0]})
    data["ground_paths"]["frota"] = {"keyframes": [{"frame": 1, "position": [0, 12]}, {"frame": 30, "position": [9, 12]}]}
    assert "frota" in editable_motion_ids(SceneSpec.model_validate(data))


# --------------------------------------------------------------- the clock
def test_screen_frames_become_source_frames_on_the_scene_clock():
    animation = SceneSpec.model_validate(scene_data(windows=True)).animation
    assert source_frame(1, animation) == 1 and source_frame(49, animation) == pytest.approx(37)
    assert [source_frame(frame, animation) for frame in (49, 55.5, 61, 73)] == pytest.approx([37] * 4)  # frozen: one source frame
    assert source_frame(96, animation) == pytest.approx(60)
    assert source_interval(12.5, 30.25, animation) == (
        source_instant(12.5, animation), source_instant(30.25, animation))
    start, end = source_interval(40, 80, animation)
    assert (start, end) == (pytest.approx(source_frame(40, animation)), pytest.approx(source_frame(80, animation)))
    assert len(repr(start).split(".")[1]) <= 9


def test_motion_offset_uses_the_same_half_up_rounding_as_pose_events():
    animation = SceneSpec.model_validate(scene_data(windows=True)).animation
    start, stop = 1.2000000005, 13.2000000005
    assert source_interval(start, stop, animation) == (1.200000001, source_instant(stop, animation))


@pytest.mark.parametrize("start,end", [(10, 10), (30, 20), (0.5, 10), (10, 97), (50, 70), (52.2, 70.9)])
def test_intervals_without_source_time_are_refused(start, end):
    animation = SceneSpec.model_validate(scene_data(windows=True)).animation
    if (start, end) in {(50, 70), (52.2, 70.9)}:  # both inside the 0x freeze (screen frames 49 to 73)
        with pytest.raises(ValueError, match="0×"):
            source_interval(start, end, animation)
    else:
        with pytest.raises(ValueError, match="quadros de tela"):
            source_interval(start, end, animation)


def test_a_two_frame_interval_is_refused_even_with_a_real_span_on_screen():
    animation = SceneSpec.model_validate(scene_data(windows=True)).animation
    with pytest.raises(ValueError, match="quadros-fonte"):
        source_interval(47, 49.9, animation)  # slow motion (0.5x) halves the source span and the freeze starts at 49


# ------------------------------------------------------------------ the state
def test_the_state_lists_the_correctable_ids_on_every_poll(both_workspaces):
    empty = server.director_state("default", None)
    assert empty["motion_editable_ids"] == [] and empty["prop_editable_ids"] == []
    first = create()
    full = server.director_state("default", first["scene_id"])
    quiet = server.director_state("default", first["scene_id"], after_revision=first["revision"])
    assert full["motion_editable_ids"] == quiet["motion_editable_ids"] == ["carro", "onibus", "caixa"]
    assert "scene" not in quiet and full["prop_editable_ids"] == quiet["prop_editable_ids"] == ["caixa"]
    packed = server.panel_payload({**full, "scene": {**full["scene"], "padding": "x" * (600 * 1024)}})
    assert "scene" not in packed and packed["motion_editable_ids"] == ["carro", "onibus", "caixa"]


def test_the_tool_takes_exactly_the_contract_fields_and_is_app_only():
    tool = next(item for item in asyncio.run(server.mcp.list_tools()) if item.name == "apply_low_poly_motion_offset")
    names = ["project", "scene_id", "base_revision", "object_id", "start_frame", "end_frame", "offset"]
    assert tool.input_schema["required"] == names and set(tool.input_schema["properties"]) == set(names)
    assert tool.meta["ui"]["visibility"] == ["app"]
    assert list(inspect.signature(server.apply_low_poly_motion_offset).parameters) == names


# ------------------------------------------------------------------ the edit
def test_the_edit_saves_source_frames_a_child_revision_and_nothing_else(both_workspaces):
    first = create(scene_data(windows=True))
    before = saved(first["scene_id"], first["revision"])
    state = offset(first, "carro", 12.5, 30.25, (2.5, -1))
    animation = SceneSpec.model_validate(before).animation
    start, end = source_interval(12.5, 30.25, animation)
    after = saved(first["scene_id"], state["revision"])
    assert after["motion_offsets"] == {"carro": [{"start_frame": start, "end_frame": end, "offset": [2.5, -1]}]}
    assert {key: value for key, value in after.items() if key != "motion_offsets"} == before
    assert state["revision"] != first["revision"] and state["motion_editable_ids"] == ["carro", "onibus", "caixa"]
    assert server.get_low_poly_scene(first["scene_id"], state["revision"])["parent_revision"] == first["revision"]
    assert saved(first["scene_id"], first["revision"]) == before and "scene" in state
    store = server.history("default")
    if store is not None:
        assert store.verify("default", first["scene_id"], deep=True).ok and store.head("default", first["scene_id"]) == state["revision"]


def test_the_same_interval_replaces_a_crossing_one_is_refused_and_zero_removes(workspace):
    first = create()
    one = offset(first, "carro", 10, 30, (1, 1))
    same = offset(first, "carro", 10, 30, (1, 1), base=one["revision"])
    assert same["revision"] == one["revision"]  # nothing changed: no new revision
    replaced = offset(first, "carro", 10, 30, (4, 2), base=one["revision"])
    assert saved(first["scene_id"], replaced["revision"])["motion_offsets"]["carro"] == [span(10, 30, (4, 2))]
    for start, end in ((20, 40), (5, 15), (12, 25), (5, 50)):
        with pytest.raises(ValueError, match="cruza um ajuste existente"):
            offset(first, "carro", start, end, (1, 1), base=replaced["revision"])
    assert server.latest_revision("default", first["scene_id"]).name == replaced["revision"]
    later = offset(first, "carro", 30, 45, (0, 5), base=replaced["revision"])  # touching the first interval is allowed
    earlier = offset(first, "carro", 2, 10, (3, 0), base=later["revision"])
    spans = saved(first["scene_id"], earlier["revision"])["motion_offsets"]["carro"]
    assert [item["start_frame"] for item in spans] == [pytest.approx(2.0), pytest.approx(10.0), pytest.approx(30.0)]
    cleared = offset(first, "carro", 10, 30, (0, 0), base=earlier["revision"])
    assert [item["start_frame"] for item in saved(first["scene_id"], cleared["revision"])["motion_offsets"]["carro"]] == [
        pytest.approx(2.0), pytest.approx(30.0)]
    nothing = offset(first, "carro", 50, 60, (0, 0), base=cleared["revision"])  # zero on a free interval: nothing to do
    assert nothing["revision"] == cleared["revision"]
    last = offset(first, "carro", 2, 10, (0, 0), base=cleared["revision"])
    final = offset(first, "carro", 30, 45, (0, 0), base=last["revision"])
    assert "motion_offsets" not in saved(first["scene_id"], final["revision"])  # the last one out removes the key


def test_a_pause_inside_the_freeze_works_when_the_interval_leaves_it(workspace):
    first = create(scene_data(windows=True))
    animation = SceneSpec.model_validate(scene_data(windows=True)).animation
    state = offset(first, "carro", 55.5, 90, (3, 0))  # starts on a frozen frame, ends after the thaw
    stored = saved(first["scene_id"], state["revision"])["motion_offsets"]["carro"][0]
    assert stored["start_frame"] == pytest.approx(37) and stored["end_frame"] == pytest.approx(source_frame(90, animation))
    with pytest.raises(ValueError, match="0×"):
        offset(first, "onibus", 52, 70, (1, 1), base=state["revision"])  # both ends inside the freeze: no source time
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]


@pytest.mark.parametrize("object_id,start,end,word", [
    ("movel", 10, 30, "keyframes"), ("giro", 10, 30, "keyframes"), ("piso", 10, 30, "Chão"), ("fantasma", 10, 30, "inexistente"),
    ("carro", 30, 10, "quadros de tela"), ("carro", 10, 10, "quadros de tela"), ("carro", 0.5, 10, "quadros de tela"),
    ("carro", 10, 200, "quadros de tela")])
def test_refusals_publish_nothing(workspace, object_id, start, end, word):
    first = create()
    with pytest.raises(ValueError, match=word):
        offset(first, object_id, start, end, (1, 1))
    assert revisions(first["scene_id"]) == [first["revision"]]


@pytest.mark.parametrize("delta", [(float("nan"), 0), (float("inf"), 0), (1e9, 0), (0, -1001)])
def test_offsets_outside_the_limits_publish_nothing(workspace, delta):
    first = create()
    with pytest.raises(ValueError):
        offset(first, "carro", 10, 30, delta)
    assert revisions(first["scene_id"]) == [first["revision"]]


def test_the_physics_scene_takes_no_correction(workspace):
    first = create(json.loads((ROOT / "examples" / "extreme-queda.json").read_text()))
    assert server.director_state("default", first["scene_id"])["motion_editable_ids"] == []
    with pytest.raises(ValueError, match="Cenas de física"):
        offset(first, "caixa", 10, 30, (1, 1))


def test_a_stale_base_is_refused_and_two_racing_edits_leave_one_child(both_workspaces):
    first = create()
    second = offset(first, "carro", 10, 30, (1, 1))
    with pytest.raises(ValueError, match="outra revisão"):
        offset(first, "onibus", 10, 30, (1, 1), base=first["revision"])
    assert revisions(first["scene_id"]) == [first["revision"], second["revision"]]

    async def race():
        return await asyncio.gather(
            server.apply_low_poly_motion_offset("default", first["scene_id"], second["revision"], "onibus", 10, 30, (1, 0)),
            server.apply_low_poly_motion_offset("default", first["scene_id"], second["revision"], "caixa", 10, 30, (0, 1)),
            return_exceptions=True)

    failures = [item for item in asyncio.run(race()) if isinstance(item, Exception)]
    assert len(failures) == 1 and "outra revisão" in str(failures[0])
    assert len(revisions(first["scene_id"])) == 3
    head = saved(first["scene_id"], server.latest_revision("default", first["scene_id"]).name)["motion_offsets"]
    assert set(head) in ({"carro", "onibus"}, {"carro", "caixa"})  # the loser left no trace


def test_a_piece_with_a_correction_leaves_the_whole_take_whitelist_but_stays_in_the_interval_one(workspace):
    first = create()
    assert server.director_state("default", first["scene_id"])["prop_editable_ids"] == ["caixa"]
    state = offset(first, "caixa", 10, 30, (1, 2))
    assert state["prop_editable_ids"] == [] and state["motion_editable_ids"] == ["carro", "onibus", "caixa"]
    quiet = server.director_state("default", first["scene_id"], after_revision=state["revision"])
    assert quiet["prop_editable_ids"] == [] and quiet["motion_editable_ids"] == ["carro", "onibus", "caixa"]
    with pytest.raises(ValueError, match="ajustes temporais"):
        asyncio.run(server.apply_low_poly_prop_transform("default", first["scene_id"], state["revision"], "caixa", [9, 9, 0], 45))
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]
    again = offset(first, "caixa", 40, 60, (0, 1), base=state["revision"])  # the interval editor keeps working on it
    assert len(saved(first["scene_id"], again["revision"])["motion_offsets"]["caixa"]) == 2
    removed = offset(first, "caixa", 10, 30, (0, 0), base=again["revision"])
    removed = offset(first, "caixa", 40, 60, (0, 0), base=removed["revision"])
    assert removed["prop_editable_ids"] == ["caixa"]  # with no correction left it is a whole-take prop again


def test_the_prop_whitelist_follows_the_corrections_in_the_spec():
    spec = SceneSpec.model_validate(spec_with({"caixa": [span(10, 20)], "carro": [span(10, 20)]}))
    assert editable_prop_ids(spec) == []
    assert editable_motion_ids(spec) == ["carro", "onibus", "caixa"]
    assert "ajustes temporais" in prop_edit_blockers(spec)["caixa"]


# ----------------------------------------------------- revising a scene with corrections
def test_revise_prunes_the_corrections_of_removed_objects_and_keeps_the_rest(both_workspaces):
    first = create()
    state = offset(first, "onibus", 10, 30, (1, 1))
    state = offset(first, "carro", 10, 30, (2, 2), base=state["revision"])
    removed = asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], remove_objects=["onibus"]))
    scene = saved(first["scene_id"], removed["revision"])
    assert set(scene["motion_offsets"]) == {"carro"} and [obj["id"] for obj in scene["objects"]].count("onibus") == 0
    touched = asyncio.run(server.revise_low_poly_scene(first["scene_id"], removed["revision"], changes=SceneChanges(lighting="overcast")))
    assert saved(first["scene_id"], touched["revision"])["motion_offsets"] == scene["motion_offsets"]
    cleared = asyncio.run(server.revise_low_poly_scene(first["scene_id"], touched["revision"], changes=SceneChanges(motion_offsets={})))
    assert "motion_offsets" not in saved(first["scene_id"], cleared["revision"])


def test_revise_cannot_make_a_corrected_piece_ineligible(workspace):
    first = create()
    state = offset(first, "caixa", 10, 30, (1, 1))
    animate = ObjectChanges(id="caixa", keyframes=[{"frame": 12, "location": [4, 6, 0]}])
    with pytest.raises(ValueError, match="não aceita ajuste temporal"):
        asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], upsert_objects=[animate]))
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]
