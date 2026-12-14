import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from scene_spec import SceneSpec

EXAMPLE = json.loads((Path(__file__).parent.parent / "examples" / "fio-de-ariadne.json").read_text())


def resumed(**resume):
    scene = json.loads(json.dumps(EXAMPLE))
    car = scene["objects"][0]
    car.pop("keyframes", None)
    car["location"] = [2, 1, 0]
    scene["vehicle_resume"] = {car["id"]: {"velocity": [1, 0, 0], "spin": [0, 0, 0], **resume}}
    return scene


# Engine axes: y up, z = -scene y. The car stands at scene (2, 1, 0) = engine (2, 0, -1).
STATE = [2, 0, -1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0]


def test_saved_rapier_state_is_kept_with_its_lead():
    spec = SceneSpec.model_validate(resumed(state=STATE, lead_ticks=.6))
    resume = spec.model_dump(mode="json")["vehicle_resume"][spec.objects[0].id]
    assert resume["state"] == STATE and resume["lead_ticks"] == .6
    assert "state" not in SceneSpec.model_validate(resumed()).model_dump(mode="json")["vehicle_resume"]["azul"]


@pytest.mark.parametrize(("resume", "message"), [
    ({"lead_ticks": .5}, "exige o estado salvo"),
    ({"state": [*STATE[:6], 1.1, *STATE[7:]]}, "inválido"),
    ({"state": [*STATE[:7], 200, 0, 0, *STATE[10:]]}, "inválido"),
    ({"state": STATE, "lead_ticks": 300}, "less than or equal to 241"),
    ({"state": STATE, "lead_ticks": 12}, "mais de um quadro antes"),
    ({"state": [7, *STATE[1:]], "lead_ticks": .5}, "não confere com a posição"),
])
def test_edited_or_inconsistent_state_is_refused(resume, message):
    with pytest.raises(ValidationError, match=message):
        SceneSpec.model_validate(resumed(**resume))


def test_server_accepts_only_the_declared_raw_lead():
    import server
    spec = SceneSpec.model_validate(resumed(state=STATE, lead_ticks=2))
    track = {"at": .8, "hz": 240, "poses": [STATE[:7]] * 3, "rapier_state": {"1": STATE[7:]}}
    data = {"schema": 1, "hz": 240, "engine": "test", "tracks": {}, "vehicle_tracks": {"azul": track}}
    server.validated_impacts(data, spec)
    track["at"] = .7
    with pytest.raises(ValueError, match="quadro-fonte"):
        server.validated_impacts(data, spec)
    track["at"] = .8
    track["rapier_state"]["1"] = [0]
    with pytest.raises(ValueError, match="velocidade"):
        server.validated_impacts(data, spec)
