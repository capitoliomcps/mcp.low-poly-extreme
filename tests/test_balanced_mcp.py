"""Independent MCP validation of the supported and balanced body responses (0.16), in throwaway projects.

Everything goes through the tools a client calls (create_low_poly_scene, check_low_poly_contacts,
continue_low_poly_scene, get_low_poly_scene): validation, reach, soft stops, continuity across cuts and
repeatability of the audit. Each test works in its own temporary workspace.
"""
import asyncio
import json
import math
from pathlib import Path

import pytest

import server

EXAMPLE = json.loads((Path(__file__).parents[1] / "examples" / "contato-palmas.json").read_text())


def call(name, **kwargs):
    response = asyncio.run(server.mcp.call_tool(name, kwargs))
    return response.structured_content or json.loads(response.content[0].text)


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))


def contact(body="supported", *, half=.36, compression=.25, pads=(2400, 1200), arm="spring"):
    scene = json.loads(json.dumps(EXAMPLE))
    scene["insertion_appearance"] = "color"
    scene["objects"][0]["location"][0], scene["objects"][1]["location"][0] = -half, half
    scene["soft_contact"].update(palm_stiffness=list(pads), compression=compression)
    if arm:
        scene["soft_contact"]["arm_response"] = arm
    if body:
        scene["soft_contact"]["body_response"] = body
    return scene


def audit(created):
    report = call("check_low_poly_contacts", scene_id=created["scene_id"], revision=created["revision"], clearance=0)
    return report, report["soft_contact"]["articulated"]


def test_the_mcp_refuses_incomplete_body_responses(workspace):
    with pytest.raises(Exception, match="arm_response spring"):
        call("create_low_poly_scene", scene=contact(arm=None))
    no_pads = contact()
    del no_pads["soft_contact"]["palm_stiffness"]
    with pytest.raises(Exception, match="palm_stiffness"):
        call("create_low_poly_scene", scene=no_pads)
    with pytest.raises(Exception):
        call("create_low_poly_scene", scene=contact(body="lean"))


@pytest.mark.parametrize("body", ["supported", "balanced"])
def test_a_published_contact_audits_clean_and_repeats_exactly(workspace, body):
    created = call("create_low_poly_scene", scene=contact(body))
    saved = call("get_low_poly_scene", scene_id=created["scene_id"], revision=created["revision"])["scene"]
    assert saved["soft_contact"]["body_response"] == body
    report, info = audit(created)
    assert report["ok"], report["summary"]
    assert info["missed_frames"] == 0 and info["reach_limited_frames"] == 0
    assert info["peak_force_n"] == pytest.approx(8)
    assert 0 < info["peak_tilt_rad"] < .065 + .055
    assert 0 < info["peak_swivel_rad"] <= math.pi / 12
    assert any("Inclinação máxima do tronco" in line for line in report["summary"])
    if body == "balanced":
        balance = info["balance"]
        assert balance["outside_frames"] == 0
        assert set(balance["actors"]) == set(EXAMPLE["soft_contact"]["actors"])
        for stats in balance["actors"].values():
            assert stats["min_margin_m"] > 0
            assert all(0 <= share <= 1 for share in stats["peak_share"])
        assert any("margem mínima" in line for line in report["summary"])
    else:
        assert "balance" not in info
    again, _ = audit(created)
    assert again["soft_contact"] == report["soft_contact"], "the audit is a pure function of the revision"


@pytest.mark.parametrize("body", ["supported", "balanced"])
def test_reach_limits_the_lean_before_the_contact_is_lost(workspace, body):
    # With the UAL stance, both elbows still have room at 0.43 m in balanced mode.
    half = .438 if body == "balanced" else .43
    near, near_info = audit(call("create_low_poly_scene", scene=contact(body, half=half, compression=.35, pads=(12000, 12000))))
    assert near["ok"], near["summary"]
    assert near_info["missed_frames"] == 0
    assert near_info["reach_limited_frames"] > 0, "the backward lean must give way to the arms near their reach"
    far, far_info = audit(call("create_low_poly_scene", scene=contact(body, half=.45)))
    assert not far["ok"]
    assert far_info["missed_frames"] > 0 and far_info["peak_force_n"] == 0
    assert any("fora da tolerância" in line for line in far["summary"])


def test_the_strongest_allowed_load_stays_on_the_soft_stops(workspace):
    report, info = audit(call("create_low_poly_scene", scene=contact("balanced", compression=.35, pads=(12000, 12000))))
    assert report["ok"], report["summary"]
    assert info["limited_frames"] > 0, "28 N reaches the arm's soft transmission"
    assert info["peak_swivel_rad"] <= math.pi / 12 + 1e-9
    assert info["peak_tilt_rad"] < .065 + .055
    assert info["balance"]["outside_frames"] == 0


@pytest.mark.parametrize("body", ["supported", "balanced"])
def test_cuts_inside_the_contact_keep_the_response(workspace, body):
    source = call("create_low_poly_scene", scene=contact(body, compression=.35, pads=(12000, 12000)))
    ids = dict(scene_id=source["scene_id"], base_revision=source["revision"])
    _, original = audit(source)
    for frame, mode in [(41, "motion"), (49, "motion"), (57, "pose")]:
        continued = call("continue_low_poly_scene", **ids, frame=frame, mode=mode)
        spec = call("get_low_poly_scene", scene_id=continued["scene_id"], revision=continued["revision"])["scene"]
        assert spec["soft_contact"]["body_response"] == body
        assert spec["soft_contact"]["captured_seconds"], "the hands keep the original clock"
        report, info = audit(continued)
        assert report["ok"], (frame, mode, report["summary"])
        assert info["missed_frames"] == 0
        assert info["peak_tilt_rad"] <= original["peak_tilt_rad"] + 1e-9
        if body == "balanced":
            assert info["balance"]["outside_frames"] == 0
    with pytest.raises(Exception, match="selecione os dois atores"):
        call("continue_low_poly_scene", **ids, frame=49, mode="motion", object_ids=[EXAMPLE["soft_contact"]["actors"][0]])
