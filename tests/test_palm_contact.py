import json
from pathlib import Path

import pytest
from pydantic import ValidationError

import server
from choreography import scene_story_prompt
from scene_spec import SceneSpec


def fixture():
    return json.loads((Path(__file__).parents[1] / "examples/contato-palmas.json").read_text())


def test_palm_stiffness_opt_in_only():
    data = fixture()
    legacy = SceneSpec.model_validate(data)
    assert "palm_stiffness" not in legacy.model_dump()["soft_contact"]
    assert "compressão de 25%" in scene_story_prompt(legacy)
    for invalid in ([], [0, 1200], [2400], [2400, 12001], [1, 2, 3]):
        data["soft_contact"]["palm_stiffness"] = invalid
        with pytest.raises(ValidationError):
            SceneSpec.model_validate(data)


def test_articulated_palm_audit_and_missed_contact():
    data = fixture()
    data["soft_contact"]["palm_stiffness"] = [2400, 1200]
    assert "pressão localizada" in scene_story_prompt(SceneSpec.model_validate(data))
    report = server.draft_contact_report(data, 0)
    assert report["ok"]
    response = report["soft_contact"]["articulated"]
    assert response["peak_force_n"] == pytest.approx(8)
    assert response["max_displacement_m"] == pytest.approx([.00333333, .004], abs=1e-6)
    data["soft_contact"]["point"][2] = 2
    missed = server.draft_contact_report(data, 0)
    assert not missed["ok"]
    assert missed["soft_contact"]["articulated"]["missed_frames"] > 0
    assert missed["soft_contact"]["articulated"]["peak_force_n"] == 0


def test_dynamic_arm_audit():
    data = fixture()
    contact = data["soft_contact"]
    contact["arm_response"] = "spring"
    with pytest.raises(ValidationError, match="palm_stiffness"):
        SceneSpec.model_validate(data)
    contact["palm_stiffness"] = [2400, 1200]
    assert "amortecimento" in scene_story_prompt(SceneSpec.model_validate(data))
    report = server.draft_contact_report(data, 0)
    assert report["ok"]
    info = report["soft_contact"]["articulated"]
    assert 0 < info["peak_swivel_rad"] <= .262
    assert 0 < info["max_impulse_ns"] < 16


def test_soft_limit_and_short_phases_are_reported():
    data = fixture()
    data["soft_contact"].update(arm_response="spring", palm_stiffness=[12000,12000],
                                compression=.35, start=1.93, end=4.07)
    info = server.draft_contact_report(data, 0)["soft_contact"]
    assert info["short_phases"] == ["approach", "separate"]
    assert info["articulated"]["limited_frames"] > 0


def test_supported_body_response_and_audit():
    data = fixture()
    contact = data["soft_contact"]
    contact.update(body_response="supported", palm_stiffness=[2400, 1200])
    with pytest.raises(ValidationError, match="arm_response"):
        SceneSpec.model_validate(data)
    contact["arm_response"] = "spring"
    assert "pés apoiados" in scene_story_prompt(SceneSpec.model_validate(data))
    report = server.draft_contact_report(data, 0)
    assert report["ok"]
    info = report["soft_contact"]["articulated"]
    assert 0 < info["peak_tilt_rad"] < .065
    assert info["reach_limited_frames"] == 0
    assert any("Inclinação máxima" in s for s in report["summary"])


def test_balanced_contact_reports_two_independent_supports():
    data = fixture()
    data["soft_contact"].update(body_response="balanced", arm_response="spring",
                                palm_stiffness=[2400, 1200])
    assert "redistribua" in scene_story_prompt(SceneSpec.model_validate(data))
    report = server.draft_contact_report(data, 0)
    balance = report["soft_contact"]["articulated"]["balance"]
    assert report["ok"] and balance["outside_frames"] == 0
    assert set(balance["actors"]) == set(data["soft_contact"]["actors"])
    for stats in balance["actors"].values():
        assert stats["min_margin_m"] > 0
        assert all(0 < share < 1 for share in stats["peak_share"])
    assert any("pé esquerdo" in s for s in report["summary"])


def test_recovery_is_opt_in_bounded_and_audited():
    data = json.loads((Path(__file__).parents[1] / "examples/apoio-articulado.json").read_text())
    spec = SceneSpec.model_validate(data)
    assert 'pé direito' in scene_story_prompt(spec)
    report = server.draft_contact_report(data, 0)
    assert report['ok'], report["summary"]
    contact = report['soft_contact']
    assert contact['articulated']['incomplete_frames'] == 0
    assert contact['max_palm_gap_m'] < .00001
    assert any('cotovelos suavizado' in line for line in report['summary'])
    step = contact['recovery']
    assert .1 < step['max_back_m'] <= .11
    assert .03 < step['max_lift_m'] <= .035
    assert step['max_error_m'] < .00001
    data['soft_contact']['end'] = 4.5
    with pytest.raises(ValidationError, match='1,2 s'):
        SceneSpec.model_validate(data)


def test_bilateral_impulse_and_activation():
    data = json.loads((Path(__file__).parents[1] / "examples/apoio-articulado.json").read_text())
    contact = data["soft_contact"]
    contact["activation"] = [1, 0]
    with pytest.raises(ValidationError, match="supported"):
        SceneSpec.model_validate(data)
    contact["body_response"] = "supported"
    report = server.draft_contact_report(SceneSpec.model_validate(data).model_dump(mode="json"), 0)
    assert report["ok"], report["summary"]
    stats = report["soft_contact"]["articulated"]
    a, b = stats["impulse_x_ns"]
    assert a == -b and b > 0
    assert min(stats["peak_speed_rad_s"]) > 0
    contact["activation"] = [1, 1.2]
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(data)


@pytest.mark.parametrize("change", [
    {"activation": 1.1}, {"drive": {"legs": -1}}, {"actor": "ausente"},
    {"at": 4}, {"captured_seconds": [1.2]},
    {"track": {"walk": [0, False], "frames": [[0] * 119] * 2}},
])
def test_fall_refuses_invalid_controls_or_missing_motion(change):
    data = json.loads((Path(__file__).parents[1] / "examples/tropeco.json").read_text())
    SceneSpec.model_validate(data)
    data["fall"].update(change)
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(data)
