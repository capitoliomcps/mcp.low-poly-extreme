"""Revision boundaries for the shared, frame-addressable interaction track."""
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

import server
from scene_spec import SceneSpec


@pytest.fixture
def pair():
    return json.loads((Path(__file__).parents[1] / "examples/apoio-em-dupla.json").read_text())


@pytest.mark.parametrize("bad", [
    {"at": 0}, {"friction": .1, "push": 100},
    {"actors": ["body-kun", "body-kun"]}, {"at": 4}, {"friction": -1},
    {"push": 451}, {"activation": [1, 1.1]}, {"allow_step": [True]},
    {"captured_seconds": [1]}, {"actors": ["a", "b"]},
])
def test_pair_invalid_controls(pair, bad):
    pair["body_interaction"].update(bad)
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(pair)


def test_directed_pair_excludes_other_controllers(pair):
    pair["soft_contact"] = json.loads((Path(__file__).parents[1] / "examples/contato-palmas.json").read_text())["soft_contact"]
    with pytest.raises(ValidationError, match="dois atores"):
        SceneSpec.model_validate(pair)


def test_pair_track_cache_and_integrity(pair, tmp_path, monkeypatch):
    calls = []
    def simulate(script, file, **kwargs):
        calls.append(script)
        data = json.loads(Path(file).read_text())
        assert "track" not in data["body_interaction"]
        frame = [0, 0, 0, 0, 0, 0, 1] * 17
        sample = dict(phases=["support", "support"], force_n=0, impulse_ns=0, penetration_m=0)
        return json.dumps(dict(tracks={actor:dict(frames=[frame]*181) for actor in data["body_interaction"]["actors"]},
                               samples=[sample]*181))
    monkeypatch.setattr(server, "run_node", simulate)
    def bake(data, previous=None):
        return server.bake_pair(SceneSpec.model_validate(data), tmp_path/"scene.json", previous).model_dump(mode="json")
    a = bake(pair)
    for key, value in [("at", .1), ("tick_hz", 20), ("sample_hz", 1)]:
        with pytest.raises(ValidationError):
            SceneSpec.model_validate({**a, "body_interaction": {
                **a["body_interaction"], "track": {**a["body_interaction"]["track"], key: value}}})
    pair["camera"]["lens"] = 28
    b = bake(pair, a)
    assert a["body_interaction"]["track"] == b["body_interaction"]["track"]
    assert len(calls) == 1
    pair["body_interaction"]["push"] = 50
    bake(pair, a)
    assert len(calls) == 2
    for length in (0.13478327, 0.10075545):
        legacy = json.loads(json.dumps(a))
        first = legacy["body_interaction"]["track"]["tracks"]["body-kun"]["frames"][0]
        first[8] = length
        assert server.legacy_actor_track(legacy["body_interaction"]["track"])
        assert bake(legacy, legacy)["body_interaction"]["track"] == a["body_interaction"]["track"]
    assert len(calls) == 4
    legacy = json.loads(json.dumps(a))
    poses = legacy["body_interaction"]["track"]["tracks"]["body-chan"]
    poses["model"] = "female"
    poses["frames"][0][42] = .27444
    assert server.legacy_actor_track(legacy["body_interaction"]["track"])
    assert bake(legacy, legacy)["body_interaction"]["track"] == a["body_interaction"]["track"]
    assert len(calls) == 5
    poses["frames"][0][42] = .22141
    assert not server.legacy_actor_track(legacy["body_interaction"]["track"])
    b["body_interaction"]["captured_seconds"] = [2.5]
    bake(b, a)
    b["body_interaction"]["track"]["tracks"]["body-kun"]["frames"][0][1] = 2
    with pytest.raises(server.Refusal):
        bake(b, a)
    b["body_interaction"]["track"]["samples"].pop()
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(b)


def test_pair_rejects_excessive_overlap():
    for body, floor, ok in [(.004, .002, True), (.006, 0, False), (0, .004, False)]:
        stats = dict(actors=["a", "b"], samples=10, max_penetration_m=body, floor_m=[0,floor], peak_force_n=5)
        report = server.contact_summary(dict(body_interaction=stats, contacts=[], near_misses=[], fps=24, frames=10), 0)
        assert report["ok"] == ok
    for drift in (.0019, .002):
        stats.update(floor_m=[0, 0], max_joint_drift_m=drift)
        report = server.contact_summary(dict(body_interaction=stats, contacts=[], near_misses=[], fps=24, frames=10), 0)
        assert report["ok"] == (drift < .002)


@pytest.mark.parametrize("compact", ["0", "1"])
def test_mcp_pair_cuts_and_revision_scope(pair, tmp_path, monkeypatch, compact):
    import asyncio
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    def call(tool, **args):
        r = asyncio.run(server.mcp.call_tool(tool, args))
        return r.structured_content or json.loads(r.content[0].text)

    pair["animation"].update(fps=25, frames=101, speed_windows=[dict(start=1, end=2, rate=.5)],
                             editorial_reverse=dict(start_frame=26, end_frame=51))
    created = call("create_low_poly_scene", scene=pair)
    ref = dict(scene_id=created["scene_id"], base_revision=created["revision"])
    source = call("get_low_poly_scene", scene_id=ref["scene_id"], revision=ref["base_revision"])["scene"]
    track = source["body_interaction"]["track"]
    assert len(track["samples"]) == 181
    assert len(track["digest"]) == 64
    assert all(len(row) == 119 for item in track["tracks"].values() for row in item["frames"])
    with pytest.raises(Exception, match="dois atores"):
        call("continue_low_poly_scene", **ref, frame=26, mode="pose", object_ids=["body-kun"])
    for frame, mode, expected in [(1, "pose", 0), (26, "motion", 1.5), (101, "pose", 3.5)]:
        created_cut = call("continue_low_poly_scene", **ref, frame=frame, mode=mode, timeline="video")
        cut = call("get_low_poly_scene", scene_id=created_cut["scene_id"], revision=created_cut["revision"])
        config = cut["scene"]["body_interaction"]
        assert config["track"] == track
        assert config["captured_seconds"][0] == pytest.approx(expected)
        if mode == "motion":
            assert config["captured_seconds"][1] < expected
    def prohibit_simulation(script, *args, **kwargs):
        assert script != "simulate-pair.mjs"
        return original(script, *args, **kwargs)
    original = server.run_node
    monkeypatch.setattr(server, "run_node", prohibit_simulation)
    revised = call("revise_low_poly_scene", **ref, changes={"camera": {**source["camera"], "lens": 35}})
    updated = call("get_low_poly_scene", scene_id=ref["scene_id"], revision=revised["revision"])
    assert updated["scene"]["body_interaction"]["track"] == track


def test_phase_cues_follow_capture_not_wall_clock():
    from types import SimpleNamespace
    from timeline_guides import pair_phases
    still = ("support", "support")
    step = ("support", "step")
    samples = [SimpleNamespace(phases=still)]*30 + [SimpleNamespace(phases=step)]*31
    pair = SimpleNamespace(track=SimpleNamespace(samples=samples), at=1, captured_seconds=None)
    assert list(pair_phases(pair, [1, 24, 25, 25, 33], 16)) == [still, still, step, step, step]
    pair.captured_seconds = [2, 1, .75]
    assert list(pair_phases(pair, [1, 1.5, 2, 3], 16)) == [step, step, still, still]
    pair.captured_seconds = [1.75]
    assert list(pair_phases(pair, [1, 33], 16)) == [step, step]
