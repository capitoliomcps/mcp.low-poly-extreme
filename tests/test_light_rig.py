"""Native set, lighting and protected take/1 preset changes."""
import pytest
from pydantic import ValidationError

import server
from scene_spec import Actor, LightRig, SceneChanges, SceneSpec, Scenery
from test_take_plan import args
from test_contratempo_take import proposed


SPOT = dict(id="key", kind="spot", color="#ffc470", intensity=90, location=[1, -2, 4],
            target=[0, 0, 1], angle=22, distance=8, penumbra=.6, cast_shadow=True)
RIG = dict(sky_color="#101327", fog_color="#191d39", fog_density=.053, exposure=1.16,
           ambient=dict(sky="#bddaff", ground="#c8836a", intensity=.92), lights=[SPOT])
PART = dict(kind="cylinder", size=[.1, .2, 3], offset=[0, 0, 1.5], color="#aa7955")
GROUP = dict(id="columns", instances=[[1, 2, 0], [4, 2, 0]], parts=[PART])
SET = dict(groups=[GROUP])


def test_optional_fields_and_explicit_reset():
    old = SceneSpec(name="before").model_dump()
    assert "light_rig" not in old and "scenery" not in old and "finish" not in Actor().model_dump()
    patch = SceneChanges(light_rig=RIG, scenery=SET).model_dump(exclude_unset=True)
    scene = SceneSpec.model_validate({**old, **patch})
    assert scene.light_rig.lights[0].target == (0, 0, 1)
    assert scene.scenery.groups[0].instances[1] == (4, 2, 0)
    reset = SceneChanges(light_rig=None, scenery=None).model_dump(exclude_unset=True)
    assert SceneSpec.model_validate({**scene.model_dump(), **reset}).model_dump() == old


@pytest.mark.parametrize("lights", [
    [SPOT, SPOT], [dict(SPOT, target=SPOT["location"])], [dict(SPOT, angle=90)],
    [dict(SPOT, intensity=float("inf"))], [dict(SPOT, script="eval()")],
    [dict(SPOT, kind="point")], [dict(SPOT, id=str(i)) for i in range(4)],
])
def test_closed_light_schema(lights):
    with pytest.raises(ValidationError):
        LightRig(**dict(RIG, lights=lights))


@pytest.mark.parametrize("groups", [
    [GROUP, GROUP], [dict(GROUP, parts=[dict(PART, size=[1, -1, 1])])],
    [dict(GROUP, parts=[dict(PART, kind="script")])],
    [dict(GROUP, parts=[PART]*17, instances=[[0, 0, 0]]*512)],
])
def test_static_set_limits(groups):
    with pytest.raises(ValidationError):
        Scenery(groups=groups)


def test_take_replaces_rig_even_with_same_preset(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    scene = dict(name="station", lighting="cinematic", light_rig=RIG, scenery=SET,
                 camera=dict(location=[0, -4, 1], target=[0, 0, 1]))
    request = args("Use o preset.", [dict(type="light", preset="cinematic")],
                   basis=dict(kind="new", scene=scene))
    camera_only = dict(request, operations=[dict(type="camera", target="camera", lens=51)],
                       preserve=["lighting"])
    retained = proposed(camera_only)
    assert retained["light_rig"] == LightRig(**RIG).model_dump(mode="json")
    assert retained["scenery"] == Scenery(**SET).model_dump(mode="json")
    result = server.plan_low_poly_take(**request)
    assert result["status"] == "planned", result["issues"]
    change, = result["diff"]
    assert change["target"] == "scene" and change["channel"] == "lighting"
    assert change["before"] == dict(lighting="cinematic", light_rig=LightRig(**RIG).model_dump(mode="json"))
    assert change["after"] == "cinematic"
    snapshot = proposed(request)
    assert "light_rig" not in snapshot and snapshot["lighting"] == "cinematic"
    assert snapshot["scenery"] == Scenery(**SET).model_dump(mode="json")
    for rule in ("lighting", dict(target="scene", channel="lighting")):
        locked = server.plan_low_poly_take(**dict(request, preserve=[rule]))
        assert not locked["diff"] and locked["plan_hash"] is None
        assert locked["issues"][0]["code"] == "CHANNEL_CONFLICT"
