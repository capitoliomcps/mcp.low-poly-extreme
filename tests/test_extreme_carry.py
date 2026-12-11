"""Check transport layouts at the SceneSpec boundary used by the MCP."""

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from scene_spec import SceneSpec


def carry_example():
    return json.loads((Path(__file__).resolve().parents[1] / "examples" / "extreme-transporte.json").read_text())


@pytest.mark.parametrize("model", ["male", "female"])
def test_narrow_clearance_can_be_authored_with_both_rigs(model):
    scene = carry_example()
    scene["objects"][0]["actor"]["model"] = model
    for obj in scene["objects"][1:]:
        obj["location"][1] = -0.53
    assert SceneSpec.model_validate(scene).physics_carry.actor == "diretor"


def test_support_in_the_walking_corridor_is_rejected():
    scene = carry_example()
    for obj in scene["objects"][1:]:
        obj["location"][1] = -0.36

    with pytest.raises(ValidationError, match=r"apoio.*(eixo|corredor|passagem)"):
        SceneSpec.model_validate(scene)


def test_clearance_uses_the_support_face_even_with_an_off_centre_box():
    scene = carry_example()
    support = scene["objects"][1]
    support["location"][1] = -0.513
    support["scale"][1] = 0.362

    with pytest.raises(ValidationError, match=r"apoio.*corredor"):
        SceneSpec.model_validate(scene)


def test_old_revision_without_lift_still_reads_without_rewriting_the_carry():
    scene = carry_example()
    del scene["physics_carry"]["lift"]
    scene["objects"][1]["scale"][2] = 0.98
    scene["objects"][2]["location"][2] = 0.98

    saved = SceneSpec.model_validate(scene).model_dump(mode="json")
    assert "lift" not in saved["physics_carry"]


def test_floating_support_is_rejected_even_when_the_top_height_is_correct():
    scene = carry_example()
    support = scene["objects"][1]
    support["location"][2] = 0.05
    support["scale"][2] -= 0.05

    with pytest.raises(ValidationError, match="base do apoio deve tocar o piso"):
        SceneSpec.model_validate(scene)
