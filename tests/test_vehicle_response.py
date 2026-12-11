"""The car's own reaction to an impact: an opt-in flag, an optional car track in the impact sidecar, and what it locks."""

import asyncio
import hashlib
import inspect
import json
from pathlib import Path

import pytest
from mcp.server.mcpserver.exceptions import ToolError, UnexpectedToolError
from pydantic import ValidationError

from test_impact_wiring import GOOD, create, head, pin as pin_pose, spec_of, studio, tree, workspace  # noqa: F401  (fixture)

import server
from scene_spec import SceneChanges

ARGS = ["project", "scene_id", "base_revision", "enabled"]
PIECE = {"cone": [{"at": 12, "location": [6, 0.3, 0], "rotation_z": 0}]}
CAR = {"carro": {"at": 30, "hz": 240, "poses": [[6, 0, 0, 0, 0, 0, 1], [6.1, 0, 0, 0, 0, 0, 1]]}}
LOCKED = "Escolha um quadro antes do impacto; depois dele o carro é simulado."
AHEAD = [[9, 2], [12, 3]]


@pytest.fixture
def handover(monkeypatch):
    """Stand in for the solver's car track, so the backend contract is checked on its own: whenever an opted-in scene
    is simulated or built, the car is handed to physics at source frame 30."""
    original = server.node_script

    def wrapper(script, *arguments, timeout):
        output = original(script, *arguments, timeout=timeout)
        if script == "simulate-impacts.mjs" and json.loads(Path(arguments[0]).read_text()).get("vehicle_impact_response"):
            return json.dumps({**json.loads(output), "vehicle_tracks": CAR})
        if script == "build-preview.mjs":
            stage = Path(arguments[arguments.index("--out") + 1])
            sidecar = stage / "impact-poses.json"
            if sidecar.is_file() and json.loads((stage / "scene.json").read_text()).get("vehicle_impact_response"):
                sidecar.write_text(json.dumps({**json.loads(sidecar.read_text()), "vehicle_tracks": CAR}))
        return output

    monkeypatch.setattr(server, "node_script", wrapper)


def toggle(first, enabled=True, base=None):
    return asyncio.run(server.apply_low_poly_vehicle_response("default", first["scene_id"], base or head(first).name, enabled))


def try_toggle(first, enabled=True, base=None):
    return asyncio.run(server.rehearse_low_poly_vehicle_response("default", first["scene_id"], base or head(first).name, enabled))


def state(first):
    return server.director_state("default", first["scene_id"])


def saved(first):
    return server.read_json(head(first) / "scene.json")


def revise(first, **changes):
    return asyncio.run(server.revise_low_poly_scene(first["scene_id"], head(first).name, changes=SceneChanges(**changes)))


def ready():
    first = create()
    pin(first)
    return first


def pin(first):
    event = PIECE["cone"][0]
    return pin_pose(first, event=(event["at"], event["location"], event["rotation_z"]))


def test_two_cars_can_rehearse_and_publish_a_collision_without_a_pose_event(workspace):
    first = create(studio(ground_paths={}, objects=[
        {"id": "azul", "kind": "car", "location": [-6, -.5, 0],
         "keyframes": [{"frame": 96, "location": [6, -.5, 0], "rotation_z": 0}]},
        {"id": "ambar", "kind": "car", "location": [6, .5, 0], "rotation_z": 180,
         "keyframes": [{"frame": 96, "location": [-6, .5, 0], "rotation_z": 180}]},
    ]))
    base = head(first)
    assert server.revision_impacts_path(base) is None
    assert state(first)["vehicle_response_available"]
    draft = try_toggle(first)["scene"]["impact_poses"]
    assert head(first) == base
    [event] = draft["vehicle_collisions"]
    assert event["a"] == "ambar" and event["b"] == "azul"
    assert set(draft["vehicle_tracks"]) == {"ambar", "azul"}
    assert all(track["at"] == event["at"] for track in draft["vehicle_tracks"].values())
    saved_revision = toggle(first)
    assert saved_revision["revision"] != base.name
    assert server.read_json(server.revision_impacts_path(head(first))) == draft
    assert f"Colisão simulada · quadro-fonte {event['at']:g} · ambar e azul" in "\n".join(server.impact_prompt_lines(head(first)))


def test_pinning_a_cone_inside_the_car_is_refused_without_saving(workspace):
    first = ready()
    toggle(first)
    base = head(first).name
    args = {"project": "default", "scene_id": first["scene_id"], "base_revision": base,
            "object_id": "cone", "frame": 24, "location": [12 * 23 / 59, 0, .4], "rotation_z": 0}
    for action in ("rehearse", "apply"):
        with pytest.raises(ToolError, match=r"começa dentro do carro.*quadro-fonte 24.*Mova a peça") as caught:
            asyncio.run(server.mcp.call_tool(f"{action}_low_poly_pose_event", args))
        assert not isinstance(caught.value, UnexpectedToolError)
        assert head(first).name == base
    outside = {**args, "location": [6, 2, 0]}
    assert asyncio.run(server.mcp.call_tool("apply_low_poly_pose_event", outside))
    assert head(first).name != base


def test_an_existing_overlap_can_stay_directed_but_cannot_enable_reaction(workspace):
    first = create()
    pin_pose(first, event=(24, [12 * 23 / 59, 0, .4], 0))
    base = head(first).name
    assert "vehicle_impact_response" not in saved(first)
    for change in (try_toggle, toggle):
        with pytest.raises(ToolError, match="começa dentro do carro"):
            change(first)
        assert head(first).name == base


def test_the_flag_is_opt_in_strict_and_omitted_while_off():
    assert "vehicle_impact_response" not in spec_of(studio()).model_dump(mode="json")
    assert "vehicle_impact_response" not in spec_of(studio(vehicle_impact_response=False)).model_dump(mode="json")
    assert spec_of(studio(vehicle_impact_response=True, preset="urban_street")).vehicle_impact_response  # inert, valid
    with pytest.raises(ValidationError):
        spec_of(studio(vehicle_impact_response="yes"))
    assert SceneChanges(vehicle_impact_response=False).model_dump(exclude_unset=True) == {"vehicle_impact_response": False}


def test_both_tools_are_app_only_and_take_the_same_arguments():
    tools = {tool.name: tool for tool in asyncio.run(server.mcp.list_tools())}
    for name in ("rehearse_low_poly_vehicle_response", "apply_low_poly_vehicle_response"):
        assert tools[name].meta["ui"]["visibility"] == ["app"]
        assert list(inspect.signature(getattr(server, name)).parameters) == ARGS
    assert tools["rehearse_low_poly_vehicle_response"].annotations.read_only_hint is True


@pytest.mark.parametrize("data,message", [
    (studio(), "evento de pose"),
    (studio(pose_events=PIECE, preset="urban_street"), "Estúdio"),
    (studio(pose_events=PIECE, ground_paths={}), "carro dirigido"),
])
def test_switching_on_needs_a_studio_an_edited_solid_and_a_driven_car(workspace, data, message):
    first = create(data)
    before = tree(workspace)
    assert state(first)["vehicle_response_available"] is False
    for call in (try_toggle, toggle):
        with pytest.raises(ValueError, match=message):
            call(first)
    assert tree(workspace) == before


def test_the_flag_survives_rearranging_the_scene_and_can_always_be_switched_off(workspace):
    first = ready()
    assert state(first)["vehicle_response_available"] is True
    toggle(first)
    revise(first, preset="urban_street")
    assert saved(first)["vehicle_impact_response"] is True and state(first)["vehicle_response_available"] is True
    current = head(first).name
    toggle(first, True)  # already on: nothing to publish, nothing to refuse
    assert head(first).name == current
    toggle(first, False)
    assert "vehicle_impact_response" not in saved(first) and state(first)["vehicle_response_available"] is False


def test_a_stale_base_is_refused(workspace):
    first = ready()
    stale = head(first).name
    toggle(first)
    for call in (try_toggle, toggle):
        with pytest.raises(ValueError, match="outra revisão"):
            call(first, False, base=stale)


def test_the_rehearsal_publishes_nothing_and_matches_what_apply_saves(workspace, handover):
    first = ready()
    before = tree(workspace)
    draft = try_toggle(first)
    assert tree(workspace) == before and set(draft) == {"scene", "contacts"}
    assert draft["scene"]["vehicle_impact_response"] and draft["scene"]["impact_poses"]["vehicle_tracks"] == CAR
    assert "vehicle_tracks" not in try_toggle(first, False)["scene"].get("impact_poses", {})

    published = toggle(first)
    assert published["scene"] == draft["scene"]
    sidecar = server.revision_bytes(head(first) / "impact-poses.json")
    record = server.read_json(head(first) / "revision.json")["impacts"]
    assert record["poses_sha256"] == hashlib.sha256(sidecar).hexdigest()
    prompt = server.prompt_for_revision("default", first["scene_id"], head(first).name)[1]
    assert "Reação do carro · a partir do quadro-fonte 30 · carro" in prompt


def test_a_detour_is_only_possible_before_the_car_is_handed_to_physics(workspace, handover):
    first = ready()
    toggle(first)
    base = head(first).name
    for frame in (30, 45):
        for call in (server.rehearse_low_poly_route_redirect, server.apply_low_poly_route_redirect):
            with pytest.raises(ValueError, match=LOCKED):
                asyncio.run(call("default", first["scene_id"], base, "carro", frame, AHEAD))
    assert head(first).name == base
    asyncio.run(server.apply_low_poly_route_redirect("default", first["scene_id"], base, "carro", 29, AHEAD))
    assert saved(first)["route_redirects"]["carro"][0]["at"] == 29


def check(data, **spec):
    return server.validated_impacts(data, spec_of(studio(**{"pose_events": PIECE, "vehicle_impact_response": True, **spec})))


def car(**track):
    return {**GOOD, "vehicle_tracks": {"carro": {**CAR["carro"], **track}}}


def test_a_valid_car_track_passes_and_stays_optional():
    assert check(car()) and check(GOOD) and check({**GOOD, "vehicle_tracks": {}}, vehicle_impact_response=False)


@pytest.mark.parametrize("data", [
    {**GOOD, "vehicle_tracks": []},
    {**GOOD, "vehicle_tracks": {"cone": CAR["carro"]}},
    {**GOOD, "vehicle_tracks": {"carro": [CAR["carro"]]}},
    car(at="30"), car(at=0.5), car(at=97), car(at=float("nan")),
    car(hz=120), car(poses=[]), car(poses=[[0, 0, 0, 0, 0, 1]]),
    car(poses=[[float("inf"), 0, 0, 0, 0, 0, 1]]), car(poses=[[0, 0, 0, 0, 0, 0, 2]]),
])
def test_a_car_track_outside_the_contract_is_refused(data):
    with pytest.raises(ValueError):
        check(data)


def test_a_car_track_without_the_opt_in_is_refused():
    with pytest.raises(ValueError, match="reação de carro"):
        check(car(), vehicle_impact_response=False)


def test_the_pose_limit_adds_the_car_to_the_pieces(monkeypatch):
    monkeypatch.setattr(server, "IMPACT_MAX_POSES", 3)  # the cone has 2 poses and the car 2
    assert check(GOOD)
    with pytest.raises(ValueError, match="passou de 3 poses"):
        check(car())


def refused_over_mcp(tool, arguments):
    """The text an MCP client receives. The SDK keeps it only for a ToolError; anything else is "Error executing tool x"."""
    with pytest.raises(ToolError) as caught:
        asyncio.run(server.mcp.call_tool(tool, arguments))
    assert not isinstance(caught.value, UnexpectedToolError), str(caught.value)
    return str(caught.value)


def test_the_reason_for_a_refusal_reaches_the_panel(workspace, handover):
    first = create(studio())
    base = {"project": "default", "scene_id": first["scene_id"], "base_revision": head(first).name}
    assert "evento de pose" in refused_over_mcp("rehearse_low_poly_vehicle_response", {**base, "enabled": True})
    pin(first)
    stale = {**base, "enabled": True}
    toggle(first)
    assert "outra revisão" in refused_over_mcp("apply_low_poly_vehicle_response", stale)
    late = {**base, "base_revision": head(first).name, "object_id": "carro", "frame": 45, "points": AHEAD}
    assert LOCKED in refused_over_mcp("rehearse_low_poly_route_redirect", late)


# ------------------------------------------------------------------ stretch edits (motion offsets) after the hand-over
SHIFT = "Comece o ajuste antes do impacto; depois dele o carro é simulado."


def shift(first, start, end, offset=(0, 1), base=None):
    arguments = {"project": "default", "scene_id": first["scene_id"], "base_revision": base or head(first).name,
                 "object_id": "carro", "start_frame": start, "end_frame": end, "offset": list(offset)}
    return asyncio.run(server.mcp.call_tool("apply_low_poly_motion_offset", arguments))


def offsets(first):
    return [(item["start_frame"], item["end_frame"], item["offset"])
            for item in saved(first).get("motion_offsets", {}).get("carro", [])]


def test_a_stretch_edit_cannot_start_once_physics_owns_the_car(workspace, handover):
    first = ready()
    toggle(first)
    base = head(first).name
    for start in (30, 45):  # the hand-over frame itself already belongs to physics
        with pytest.raises(ToolError, match=SHIFT) as caught:
            shift(first, start, 60)
        assert not isinstance(caught.value, UnexpectedToolError)
    assert head(first).name == base
    shift(first, 20, 50)  # starts before: it may move the impact itself, so it is kept even though it runs past it
    assert offsets(first) == [(20, 50, [0, 1])]


def test_stretch_edits_saved_before_the_reaction_stay_and_can_be_removed(workspace, handover):
    first = ready()
    shift(first, 5, 20)
    shift(first, 40, 60)  # reaction off: after the contact is a normal edit
    toggle(first)
    both = [(5, 20, [0, 1]), (40, 60, [0, 1])]
    assert offsets(first) == both
    current = head(first).name
    shift(first, 40, 60)  # same value again: nothing to save, nothing to refuse
    assert head(first).name == current
    with pytest.raises(ToolError, match=SHIFT):
        shift(first, 40, 60, (0, 2))
    shift(first, 5, 20, (0, 2))
    assert offsets(first) == [(5, 20, [0, 2]), (40, 60, [0, 1])]
    shift(first, 40, 60, (0, 0))
    assert offsets(first) == [(5, 20, [0, 2])]


def test_the_stretch_lock_uses_the_source_clock(workspace, handover):
    slow = {"frames": 96, "fps": 24, "speed_windows": [{"start": 0, "end": 3.9, "rate": 0.5}]}
    first = create(studio(animation=slow))
    pin(first)
    toggle(first)
    shift(first, 45, 55)  # screen 45 is source 23, still before the hand-over at source 30
    assert offsets(first)[0][0] == 23
    with pytest.raises(ToolError, match=SHIFT):
        shift(first, 70, 90)
