"""Locomotion authoring, derived tracks and cut isolation across both stores."""
import asyncio
import hashlib
import json
from pathlib import Path

from pydantic import ValidationError
import pytest

from scene_spec import SceneSpec
import server


@pytest.fixture
def scene():
    return json.loads((Path(__file__).parents[1] / "examples/marcha-dinamica.json").read_text())


@pytest.mark.parametrize("bad", [
    {"actors":[]}, {"actors":["ator","ator"]}, {"activation":[.3,.7]},
    {"locomotion":{"assist":{"helper":"ator","target":"ator"}}},
    {"locomotion":{"trip":{"at":.1,"actor":"ator","foot":"R"}}},
    {"locomotion":{"rise":{"at":2,"actor":"ator"}}},
    {"push":100}, {"multicontact":{"gesture":"brace"}}, {"captured_seconds":[.5]},
    {"locomotion":{"kneel":{"at":5,"actor":"ator"}}},
])
def test_invalid_motion(scene, bad):
    scene["body_interaction"].update(bad)
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(scene)


def test_route_key_and_camera_reuse(scene):
    def key():
        return server.pair_inputs(SceneSpec.model_validate(scene).model_dump(mode="json"))
    old = key()
    scene["camera"]["lens"] = 35
    assert old == key()
    scene["objects"][0]["keyframes"][0]["location"][0] -= .2
    changed = key()
    assert old != changed
    scene["objects"][0]["actor"]["gait"] = "run"
    assert changed != key()


@pytest.mark.parametrize("compact", ["0","1"])
def test_mcp_motion(scene, compact, monkeypatch, tmp_path):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY",compact)
    def call(name, **args):
        result = asyncio.run(server.mcp.call_tool(name,args))
        return result.structured_content or json.loads(result.content[0].text)
    created = call("create_low_poly_scene",scene=scene)
    sid,rid = created["scene_id"],created["revision"]
    base = dict(scene_id=sid,base_revision=rid)
    path = server.revision_path("default",sid,rid)
    meta = server.revision_bytes(path/"scene.json")
    assert len(meta) < 128*1024
    blob = server.revision_bytes(path/"pair-poses.json")
    track = json.loads(blob)
    assert json.loads(meta)["body_interaction"]["track_ref"] == hashlib.sha256(blob).hexdigest()
    assert track["schema"] == 2 and len(track["tracks"]["ator"]["frames"]) == 181
    assert track["samples"][0]["phases"] == ["walk"]
    report = call("check_low_poly_contacts",scene_id=sid,revision=rid,clearance=0)
    assert report["body_interaction"]["actors"] == ["ator"]
    assert report["body_interaction"]["samples"] == 65
    measured = track["metrics"]["actors"]["ator"]["worst_stance_slip_m"]
    assert report["body_interaction"]["max_stance_slip_m"] == pytest.approx(measured)
    if measured > .005:
        assert report["ok"] is False
    original = server.run_node
    def check(script,*args,**kwargs):
        assert script != "simulate-pair.mjs"
        return original(script,*args,**kwargs)
    monkeypatch.setattr(server,"run_node",check)
    for frame,mode in [(5,"motion"),(26,"pose"),(39,"motion")]:
        cut = call("continue_low_poly_scene",**base,frame=frame,mode=mode)
        result = call("get_low_poly_scene",scene_id=cut["scene_id"],revision=cut["revision"])
        pair = result["scene"]["body_interaction"]
        assert pair["captured_seconds"][0] == (frame-1)/16
        assert pair["track"] == track
    revised = call("revise_low_poly_scene",**base,changes={"camera":{**scene["camera"],"lens":35}})
    assert server.revision_bytes(server.revision_path("default",sid,revised["revision"])/"pair-poses.json")==blob


def test_events_follow_visible_direction_and_skip_jumps():
    from types import SimpleNamespace
    from timeline_guides import locomotion_cues
    pair = SimpleNamespace(at=1, captured_seconds=[1.,1.25,1.25,1.5,1.25,1.,1.75],
                           track=SimpleNamespace(tick_hz=960, events=[
                               dict(id="a", tick=240, kind="reach"),
                               dict(id="a", tick=480, kind="grip_engaged")]))
    cues = list(locomotion_cues(pair, range(1,8), 16, [{"first":6,"rate":None}]))
    assert [i for i,_ in cues] == [1,3,4,5]
    assert "reach" in cues[0][1] and "grip engaged" in cues[1][1]
    assert all("in reverse" in msg for _,msg in cues[2:])
    assert not list(locomotion_cues(pair,[3,3,3],16,[]))


@pytest.mark.parametrize("slip,ok", [(.005,True),(.285,False)])
def test_motion_support_audit(slip,ok):
    pair = dict(actors=["ator"],samples=65,peak_force_n=0,max_penetration_m=0,
                floor_m=[0],locomotion=True,max_stance_slip_m=slip,motion_metrics={})
    report = server.contact_summary(dict(contacts=[],near_misses=[],body_interaction=pair),0)
    assert report["ok"] is ok
    assert "indisponível" in " ".join(report["summary"])


def test_partial_kneel_and_return_to_standing_are_separate_observations():
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, events=[
                    dict(id="ator", kind="kneel_incomplete"), dict(id="ator", kind="rise_complete")])
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    summary = " ".join(report["summary"])
    assert report["body_interaction"]["motion_outcomes"] == {"ator": {"kneel": "incomplete", "rise": "complete"}}
    assert report["body_interaction"]["motion_complete"] is False
    assert "não confirmou apoio" in summary and "voltou à postura em pé" in summary


def test_hybrid_authority_requires_consistent_handoff():
    from scene_spec import MovingBodies
    row = [0, 0, 0, 0, 0, 0, 1] * 17
    samples = [dict(authority=a, phases=["walk"], floor_m=[0])
               for a in ("reference", "reference", "physics")]
    events = [dict(kind="physics_start", tick=17, reason="trip")]
    track = dict(schema=2, at=1, tick_hz=960, sample_hz=60, metrics={}, events=events,
                 samples=samples, tracks={"ator": {"frames": [row]*3}})
    data = dict(actors=["ator"], locomotion=dict(control="hybrid"), track=track)
    MovingBodies.model_validate(data)
    samples[1]["authority"] = "physics"
    with pytest.raises(ValidationError):
        MovingBodies.model_validate(data)
    events.clear()
    for sample in samples:
        sample["authority"] = "reference"
    MovingBodies.model_validate(data)


@pytest.mark.parametrize("peak,head_time,ok", [(.003, 1.2, True), (.0031, 1.2, False),
                                                (.002, 1., False), (.002, None, True)])
def test_motion_audit_counts_solver_peaks_and_simultaneous_head_contact(peak, head_time, ok):
    fall = dict(first_contacts=[dict(part="handR", seconds=1.)],
                head=None if head_time is None else dict(seconds=head_time))
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[.001], solver_floor_m=peak, locomotion=True,
                motion_metrics={"ator": {"fall": fall}})
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert report["ok"] is ok
    assert f"{1000*peak:.2f} mm" in report["summary"][0]
    assert pair["floor_m"] == [.001]


def test_contact_report_separates_tick_peak_from_interval_average():
    pair = dict(actors=["ator", "apoio"], samples=65, peak_force_n=800, max_penetration_m=0,
                floor_m=[0, 0], solver_floor_m=.004, solver_peak_force_n=19400, locomotion=True)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert not report["ok"]
    assert "19400.00 N" in report["summary"][0] and "800.00 N" in report["summary"][0]


def test_motion_audit_includes_overlap_before_first_solver_step():
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], solver_floor_m=.001, entry_floor_m=.007, locomotion=True)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert not report["ok"]
    assert "entrada da física" in report["summary"][1]

@pytest.mark.parametrize("last, expected", [(None, "unconfirmed"), ("rise_skipped", "skipped"), ("rise_failed", "failed"), ("rise_complete", "complete")])
@pytest.mark.parametrize("start", ["rise_waiting", "rise"])
def test_rise_outcome_is_independent_of_contact_tolerances(last, expected, start):
    events = [dict(id="ator", kind=start)]
    if last:
        events.append(dict(id="ator", kind=last))
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, events=events)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert report["ok"]
    assert pair["motion_complete"] == (expected == "complete")
    assert pair["motion_outcomes"]["ator"]["rise"] == expected


def test_missing_support_measurement_is_not_reported_as_zero():
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, motion_metrics={"ator": {}}, max_joint_drift_m=0)
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert "pé em apoio indisponível" in " ".join(report["summary"])


@pytest.mark.parametrize("restored", [False, True])
def test_knee_support_uses_last_confirmed_state(restored):
    kinds = ["kneel", "kneel_supported", "kneel_lost"]
    if restored:
        kinds.append("kneel_supported")
    pair = dict(actors=["ator"], samples=65, peak_force_n=0, max_penetration_m=0,
                floor_m=[0], locomotion=True, events=[dict(id="ator", kind=k) for k in kinds])
    report = server.contact_summary(dict(contacts=[], near_misses=[], body_interaction=pair), 0)
    assert report["body_interaction"]["motion_complete"] is restored
