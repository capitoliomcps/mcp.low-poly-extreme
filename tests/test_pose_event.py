"""Pose events: an absolute pose for a free static piece from a source frame on, saved and rehearsed without a revision."""

import asyncio
import copy
import inspect
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
from pydantic import ValidationError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from paths import round_half_up, source_frame, source_frame_at, source_instant  # noqa: E402
from scene_spec import (  # noqa: E402
    Animation, ObjectChanges, SceneChanges, SceneSpec, editable_motion_ids, editable_pose_ids, editable_prop_ids,
    pose_edit_blockers)

WINDOWS = [{"start": 1.0, "end": 2.0, "rate": 0.5}, {"start": 2.0, "end": 3.0, "rate": 0}]  # slow, then frozen at source 37
PIN = ["project", "scene_id", "base_revision", "object_id", "frame", "location", "rotation_z"]


def scene_data(windows=False, **extra) -> dict:
    data = {
        # Not a studio: the real impact physics only covers studio + edited cone + driven car (tests/test_impact_wiring.py).
        "name": "pose-event", "preset": "urban_street", "insertion_appearance": "clay",
        "animation": {"frames": 96, "fps": 24, **({"speed_windows": copy.deepcopy(WINDOWS)} if windows else {})},
        "camera": {"location": [6, -12, 6], "target": [4, 0, 1]},
        "objects": [
            {"id": "carro", "kind": "car", "variant": "sedan", "location": [0, 0, 0]},
            {"id": "onibus", "kind": "bus", "location": [0, 4, 0], "keyframes": [{"frame": 24, "location": [10, 4, 0]}]},
            {"id": "caixa", "kind": "cube", "location": [2, 6, 0], "rotation_z": 5},
            {"id": "cone", "kind": "cone", "location": [6, 1, 0]},
            {"id": "movel", "kind": "cube", "location": [0, 8, 0], "keyframes": [{"frame": 24, "location": [3, 8, 0]}]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {"carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]}},
    }
    data.update(extra)
    return data


def event(at, location=(1, 2, 0), rotation_z=0) -> dict:
    return {"at": at, "location": list(location), "rotation_z": rotation_z}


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


def pin(first: dict, object_id: str, frame, location=(1, 2, 0), rotation_z=0, base: str | None = None) -> dict:
    return asyncio.run(server.apply_low_poly_pose_event(
        "default", first["scene_id"], base or first["revision"], object_id, frame, list(location), rotation_z))


def rehearse(first: dict, object_id: str, frame, location=(1, 2, 0), rotation_z=0, base: str | None = None) -> dict:
    return asyncio.run(server.rehearse_low_poly_pose_event(
        "default", first["scene_id"], base or first["revision"], object_id, frame, list(location), rotation_z))


def saved(scene_id: str, revision: str) -> dict:
    return server.get_low_poly_scene(scene_id, revision)["scene"]


def revisions(scene_id: str) -> list[str]:
    return [item["revision"] for item in server.list_low_poly_scenes()["scenes"][0]["revisions"] if item["scene_id"] == scene_id]


def tree(root: Path) -> dict[str, int]:
    return {str(path.relative_to(root)): path.stat().st_size for path in sorted(root.rglob("*")) if path.is_file()}


# -------------------------------------------------------------------- the spec
def test_the_field_round_trips_and_an_empty_one_is_not_serialized():
    assert "pose_events" not in SceneSpec.model_validate(scene_data()).model_dump(mode="json")  # legacy scenes keep their bytes
    spec = SceneSpec.model_validate(scene_data(pose_events={"cone": [event(10), event(20.5, (3, 3, 0), 90)], "caixa": [event(1)]}))
    dumped = spec.model_dump(mode="json")["pose_events"]
    assert dumped["cone"] == [event(10), event(20.5, (3, 3, 0), 90)] and dumped["caixa"] == [event(1)]
    assert SceneSpec.model_validate(spec.model_dump(mode="json")) == spec
    assert SceneChanges(pose_events={"cone": [event(5)]}).pose_events["cone"][0].at == 5


@pytest.mark.parametrize("bad,match", [
    ({"cone": [event(10), event(10, (2, 2, 0))]}, "ordem estrita"),
    ({"cone": [event(20), event(10)]}, "ordem estrita"),
    ({"cone": [event(0.5)]}, ""),
    ({"cone": [event(10, (float("nan"), 0, 0))]}, ""),
    ({"cone": [event(10, (float("inf"), 0, 0))]}, ""),
    ({"cone": [event(10, (20000, 0, 0))]}, ""),
    ({"cone": [event(10, (1, 2))]}, ""),
    ({"cone": [event(10, rotation_z=4000)]}, ""),
    ({"cone": []}, ""),
    ({"cone": [event(i + 1) for i in range(17)]}, ""),
    ({"fantasma": [event(10)]}, "inexistente"),
    ({"movel": [event(10)]}, "keyframes"),
    ({"onibus": [event(10)]}, "keyframes"),
    ({"carro": [event(10)]}, "trajeto"),
    ({"piso": [event(10)]}, "Chão"),
])
def test_invalid_events_are_refused_with_a_reason(bad, match):
    with pytest.raises(ValidationError, match=match or None):
        SceneSpec.model_validate(scene_data(pose_events=bad))


def test_only_free_static_pieces_without_temporal_offsets_are_eligible():
    spec = SceneSpec.model_validate(scene_data())
    assert editable_pose_ids(spec) == ["caixa", "cone"] and editable_prop_ids(spec) == ["caixa", "cone"]
    assert editable_motion_ids(spec) == ["carro", "onibus", "caixa", "cone"]
    for example in ("extreme-queda", "extreme-transporte", "coreografia-porta", "coreografia-produto"):
        assert editable_pose_ids(SceneSpec.model_validate(json.loads((ROOT / "examples" / f"{example}.json").read_text()))) == [], example


def test_pose_events_and_temporal_offsets_exclude_each_other_and_the_whole_take_editor():
    with_events = SceneSpec.model_validate(scene_data(pose_events={"cone": [event(10)]}))
    assert editable_pose_ids(with_events) == ["caixa", "cone"]  # a piece with events stays eligible for more
    assert editable_prop_ids(with_events) == ["caixa"] and "eventos de pose" in server.prop_edit_blockers(with_events)["cone"]
    assert editable_motion_ids(with_events) == ["carro", "onibus", "caixa"]
    with_offsets = SceneSpec.model_validate(scene_data(motion_offsets={"cone": [{"start_frame": 10, "end_frame": 20, "offset": [1, 0]}]}))
    assert editable_pose_ids(with_offsets) == ["caixa"] and "ajustes temporais" in pose_edit_blockers(with_offsets)["cone"]
    with pytest.raises(ValidationError, match="eventos de pose"):  # the offsets validator runs first and names the events
        SceneSpec.model_validate(scene_data(pose_events={"cone": [event(10)]},
                                            motion_offsets={"cone": [{"start_frame": 10, "end_frame": 20, "offset": [1, 0]}]}))


# ------------------------------------------- the clock: parity with the browser
FRAMES = [1 + step / 7 for step in range(0, 95 * 7 + 1)] + [12.5, 36.5, 48.5, 49, 49.5, 60.5, 72.5, 73.5, 96]
ANIMATIONS = {
    "sem janelas": {"frames": 96, "fps": 24},
    "duas janelas": {"frames": 96, "fps": 24, "speed_windows": WINDOWS},
    "quatro janelas": {"frames": 120, "fps": 24, "speed_windows": [
        {"start": 0.5, "end": 1.25, "rate": 0.25}, {"start": 1.5, "end": 2.0, "rate": 4},
        {"start": 2.0, "end": 3.0, "rate": 0}, {"start": 3.5, "end": 4.75, "rate": 1.7}]},
    "30 fps": {"frames": 90, "fps": 30, "speed_windows": [{"start": 0.3, "end": 1.1, "rate": 0.37}, {"start": 1.1, "end": 2.9, "rate": 3.3}]},
}


def browser(script: str, payload: dict) -> list:
    out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, cwd=ROOT, timeout=120,
                         env={**os.environ, "CASE": json.dumps(payload)})
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


@pytest.mark.parametrize("name", list(ANIMATIONS))
def test_the_source_instant_is_the_exact_number_the_browser_computes(name):
    animation = Animation.model_validate(ANIMATIONS[name])
    frames = [frame for frame in FRAMES if frame <= animation.frames]
    rows = browser("""
        import { sourceFrameAt } from './web/motion-offsets.js';
        const { animation, frames } = JSON.parse(process.env.CASE);
        process.stdout.write(JSON.stringify(frames.map(frame => {
          const source = sourceFrameAt(frame, animation.fps, animation.speed_windows ?? []);
          return [source, Math.round(source * 1e9) / 1e9];
        })));
    """, {"animation": ANIMATIONS[name], "frames": frames})
    for frame, (source, moment) in zip(frames, rows):
        assert source_frame_at(frame, animation) == source, (name, frame)
        assert source_instant(frame, animation) == moment, (name, frame)


def test_halves_round_up_like_math_round_and_not_to_the_even_number():
    halves = [37 + (n + 0.5) / 1e9 for n in range(2, 400, 4)]  # the product with 1e9 lands exactly on .5
    assert all((value * 1e9) % 1 == 0.5 for value in halves)
    expected = browser("""
        const { values } = JSON.parse(process.env.CASE);
        process.stdout.write(JSON.stringify(values.map(value => Math.round(value * 1e9) / 1e9)));
    """, {"values": halves})
    assert [round_half_up(value) for value in halves] == expected
    assert any(round(value * 1e9) / 1e9 != js for value, js in zip(halves, expected))  # banker's rounding would differ
    assert [round_half_up(value, 0) for value in (0.5, 1.5, 2.5, 3.5)] == [1, 2, 3, 4]


def test_the_freeze_collapses_many_screen_frames_into_one_source_instant_and_the_range_is_checked():
    animation = Animation.model_validate(ANIMATIONS["duas janelas"])
    assert {source_instant(frame, animation) for frame in (49, 49.5, 55.5, 61, 73)} == {37.0}
    assert source_instant(1, animation) == 1.0 and source_instant(96, animation) == pytest.approx(60)
    for bad in (0.99, 96.01, 0, 1000):
        with pytest.raises(ValueError, match="quadro de tela de 1 a 96"):
            source_instant(bad, animation)
    assert source_frame(61, animation) == pytest.approx(source_frame_at(61, animation))  # legacy path unchanged in value


# ------------------------------------------------------------------ the state
def test_the_state_lists_the_pose_ids_on_every_poll(both_workspaces):
    empty = server.director_state("default", None)
    assert empty["pose_editable_ids"] == []
    first = create()
    full = server.director_state("default", first["scene_id"])
    quiet = server.director_state("default", first["scene_id"], after_revision=first["revision"])
    assert full["pose_editable_ids"] == quiet["pose_editable_ids"] == ["caixa", "cone"] and "scene" not in quiet
    packed = server.panel_payload({**full, "scene": {**full["scene"], "padding": "x" * (600 * 1024)}})
    assert "scene" not in packed and packed["pose_editable_ids"] == ["caixa", "cone"]


def test_both_tools_take_exactly_the_contract_fields_and_are_app_only():
    tools = {item.name: item for item in asyncio.run(server.mcp.list_tools())}
    for name, function in (("apply_low_poly_pose_event", server.apply_low_poly_pose_event),
                           ("rehearse_low_poly_pose_event", server.rehearse_low_poly_pose_event)):
        tool = tools[name]
        assert tool.input_schema["required"] == PIN and set(tool.input_schema["properties"]) == set(PIN)
        assert tool.meta["ui"]["visibility"] == ["app"]
        assert list(inspect.signature(function).parameters) == PIN
    assert tools["rehearse_low_poly_pose_event"].annotations.read_only_hint is True


# ------------------------------------------------------------------ apply
def test_apply_saves_an_absolute_event_at_the_source_instant_and_changes_nothing_else(both_workspaces):
    first = create(scene_data(windows=True))
    before = saved(first["scene_id"], first["revision"])
    state = pin(first, "cone", 12.5, (4, -3, 0.2), 135)
    at = source_instant(12.5, SceneSpec.model_validate(before).animation)
    after = saved(first["scene_id"], state["revision"])
    assert after["pose_events"] == {"cone": [event(at, (4, -3, 0.2), 135)]}
    assert {key: value for key, value in after.items() if key != "pose_events"} == before
    assert state["revision"] != first["revision"] and state["pose_editable_ids"] == ["caixa", "cone"]
    assert state["prop_editable_ids"] == ["caixa"] and state["motion_editable_ids"] == ["carro", "onibus", "caixa"]
    assert server.get_low_poly_scene(first["scene_id"], state["revision"])["parent_revision"] == first["revision"]
    assert saved(first["scene_id"], first["revision"]) == before
    store = server.history("default")
    if store is not None:
        assert store.verify("default", first["scene_id"], deep=True).ok and store.head("default", first["scene_id"]) == state["revision"]


def test_events_are_kept_in_order_replaced_at_the_same_instant_and_a_repeat_is_a_no_op(workspace):
    first = create()
    one = pin(first, "cone", 40, (1, 1, 0), 10)
    same = pin(first, "cone", 40, (1, 1, 0), 10, base=one["revision"])
    assert same["revision"] == one["revision"]  # nothing changed: no new revision
    earlier = pin(first, "cone", 10, (2, 2, 0), 20, base=one["revision"])
    replaced = pin(first, "cone", 40, (9, 9, 0), 30, base=earlier["revision"])
    events = saved(first["scene_id"], replaced["revision"])["pose_events"]["cone"]
    assert [item["at"] for item in events] == [10.0, 40.0] and events[1] == event(40, (9, 9, 0), 30)
    assert revisions(first["scene_id"]) == [first["revision"], one["revision"], earlier["revision"], replaced["revision"]]


def test_a_pause_inside_the_freeze_saves_the_frozen_instant_and_a_second_pause_replaces_it(workspace):
    first = create(scene_data(windows=True))
    one = pin(first, "cone", 52.25, (1, 1, 0))
    two = pin(first, "cone", 70, (5, 5, 0), 45, base=one["revision"])  # another frame of the same freeze: same instant
    events = saved(first["scene_id"], two["revision"])["pose_events"]["cone"]
    assert events == [event(37.0, (5, 5, 0), 45)]


@pytest.mark.parametrize("object_id,frame,location,rotation,word", [
    ("movel", 10, (1, 1, 0), 0, "keyframes"), ("onibus", 10, (1, 1, 0), 0, "keyframes"), ("carro", 10, (1, 1, 0), 0, "trajeto"),
    ("piso", 10, (1, 1, 0), 0, "Chão"), ("fantasma", 10, (1, 1, 0), 0, "inexistente"),
    ("cone", 0.5, (1, 1, 0), 0, "quadro de tela de 1 a 96"), ("cone", 97, (1, 1, 0), 0, "quadro de tela de 1 a 96"),
    ("cone", 10, (float("nan"), 0, 0), 0, ""), ("cone", 10, (1e9, 0, 0), 0, ""), ("cone", 10, (0, 0, 0), 4000, "")])
def test_refusals_publish_nothing(workspace, object_id, frame, location, rotation, word):
    first = create()
    with pytest.raises(ValueError, match=word or None):
        pin(first, object_id, frame, location, rotation)
    assert revisions(first["scene_id"]) == [first["revision"]]


def test_a_piece_with_a_temporal_offset_or_a_physics_scene_takes_no_event(workspace):
    first = create()
    shifted = asyncio.run(server.apply_low_poly_motion_offset("default", first["scene_id"], first["revision"], "cone", 10, 30, (1, 1)))
    with pytest.raises(ValueError, match="ajustes temporais"):
        pin(first, "cone", 40, base=shifted["revision"])
    physics = create(json.loads((ROOT / "examples" / "extreme-queda.json").read_text()))
    assert server.director_state("default", physics["scene_id"])["pose_editable_ids"] == []
    with pytest.raises(ValueError, match="Cenas de física"):
        pin(physics, "caixa", 10)


def test_the_whole_take_editor_refuses_a_piece_that_has_events_and_takes_it_back_when_none_is_left(workspace):
    first = create()
    state = pin(first, "cone", 30, (3, 3, 0))
    with pytest.raises(ValueError, match="eventos de pose"):
        asyncio.run(server.apply_low_poly_prop_transform("default", first["scene_id"], state["revision"], "cone", [9, 9, 0], 45))
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]


def test_a_stale_base_is_refused_and_two_racing_pins_leave_one_child(both_workspaces):
    first = create()
    second = pin(first, "cone", 10)
    with pytest.raises(ValueError, match="outra revisão"):
        pin(first, "caixa", 10, base=first["revision"])
    assert revisions(first["scene_id"]) == [first["revision"], second["revision"]]

    async def race():
        return await asyncio.gather(
            server.apply_low_poly_pose_event("default", first["scene_id"], second["revision"], "cone", 20, [5, 5, 0], 0),
            server.apply_low_poly_pose_event("default", first["scene_id"], second["revision"], "caixa", 20, [6, 6, 0], 0),
            return_exceptions=True)

    failures = [item for item in asyncio.run(race()) if isinstance(item, Exception)]
    assert len(failures) == 1 and "outra revisão" in str(failures[0])
    assert len(revisions(first["scene_id"])) == 3
    head = saved(first["scene_id"], server.latest_revision("default", first["scene_id"]).name)["pose_events"]
    assert set(head) in ({"cone"}, {"cone", "caixa"}) and len(head["cone"]) in (1, 2)
    assert (len(head["cone"]) == 2) != ("caixa" in head)  # exactly one of the two racing edits was kept


# ---------------------------------------------------------------- rehearse
def test_rehearse_returns_the_draft_the_instant_and_the_full_contact_report_and_publishes_nothing(both_workspaces):
    first = create(scene_data(windows=True))
    workspace_files = tree(both_workspaces)
    store = server.history("default")
    stats = store.stats() if store else None
    draft = rehearse(first, "cone", 12.5, (4, -3, 0.2), 135)
    assert set(draft) == {"scene", "at", "contacts"}
    assert draft["at"] == source_instant(12.5, Animation.model_validate(draft["scene"]["animation"]))
    assert draft["scene"]["pose_events"] == {"cone": [event(draft["at"], (4, -3, 0.2), 135)]}
    contacts = draft["contacts"]
    assert {"contacts", "near_misses", "summary", "ok", "method", "fps", "frames", "checked"} <= set(contacts)
    assert contacts["ok"] is (not contacts["contacts"]) and "cone" in contacts["checked"] and contacts["summary"]
    assert revisions(first["scene_id"]) == [first["revision"]]
    assert server.latest_revision("default", first["scene_id"]).name == first["revision"]
    assert tree(both_workspaces) == workspace_files  # nothing was written, not even a temporary file left behind
    if store:
        assert store.stats() == stats


def test_the_draft_is_exactly_what_apply_saves_and_the_contacts_are_the_published_ones(both_workspaces):
    first = create(scene_data(windows=True))
    draft = rehearse(first, "cone", 36.5, (4, 0.5, 0), 90)
    state = pin(first, "cone", 36.5, (4, 0.5, 0), 90)
    assert saved(first["scene_id"], state["revision"]) == draft["scene"]
    published = server.contact_report(server.latest_revision("default", first["scene_id"]), 0)
    assert draft["contacts"] == published  # the same parser and the same words, not a second implementation


def test_rehearse_refuses_the_same_things_apply_refuses_and_a_repeat_still_returns_the_draft(workspace):
    first = create()
    state = pin(first, "cone", 30, (3, 3, 0))
    for args, word in (((first, "cone", 30), "outra revisão"), ((state, "movel", 30), "keyframes"), ((state, "fantasma", 30), "inexistente"),
                       ((state, "cone", 0.2), "quadro de tela")):
        with pytest.raises(ValueError, match=word):
            rehearse(*args)
    again = rehearse(state, "cone", 30, (3, 3, 0))  # nothing to change, but the panel still gets its draft
    assert again["scene"] == saved(first["scene_id"], state["revision"]) and again["at"] == 30.0
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]


# ----------------------------------------------------------------- revise
def test_revise_prunes_the_events_of_removed_objects_and_keeps_the_rest(both_workspaces):
    first = create()
    state = pin(first, "cone", 10)
    state = pin(first, "caixa", 10, (7, 7, 0), base=state["revision"])
    removed = asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], remove_objects=["cone"]))
    scene = saved(first["scene_id"], removed["revision"])
    assert set(scene["pose_events"]) == {"caixa"}
    touched = asyncio.run(server.revise_low_poly_scene(first["scene_id"], removed["revision"], changes=SceneChanges(lighting="overcast")))
    assert saved(first["scene_id"], touched["revision"])["pose_events"] == scene["pose_events"]
    cleared = asyncio.run(server.revise_low_poly_scene(first["scene_id"], touched["revision"], changes=SceneChanges(pose_events={})))
    assert "pose_events" not in saved(first["scene_id"], cleared["revision"])


def test_revise_cannot_make_a_piece_with_events_ineligible(workspace):
    first = create()
    state = pin(first, "cone", 10)
    animate = ObjectChanges(id="cone", keyframes=[{"frame": 12, "location": [4, 6, 0]}])
    with pytest.raises(ValueError, match="não aceita evento de pose"):
        asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], upsert_objects=[animate]))
    assert revisions(first["scene_id"]) == [first["revision"], state["revision"]]
