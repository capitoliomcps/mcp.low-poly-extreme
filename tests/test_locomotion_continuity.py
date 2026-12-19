"""Regression tests for 2-actor schema-2 locomotion continuity with freeze, speed windows and editorial reverse."""
import asyncio
import json
from pathlib import Path

import pytest

from scene_spec import SceneSpec
import server


def _synthetic_two_actor_scene():
    fps = 25
    frames = 101
    at = 1.0
    total_samples = 181  # ceil(((101 - 1)/25 - 1.0) * 60) + 1
    base_frame = [0.0, 0.95, 0.0, 0.0, 0.0, 0.0, 1.0] * 17
    track_a = []
    track_b = []
    for k in range(total_samples):
        row_a = list(base_frame)
        row_b = list(base_frame)
        row_a[0] = round(-1.5 + 0.01 * k, 6)
        row_b[0] = round(-1.5 + 0.01 * k, 6)
        row_b[2] = -0.9
        track_a.append(row_a)
        track_b.append(row_b)

    samples = [
        {
            "phases": [
                "stumble" if k < 25 else "fall" if k < 60 else "rise",
                "run" if k < 20 else "assist" if k < 70 else "recover",
            ],
            "floor_m": [0.0, 0.0],
            "force_n": 115.0 if 20 <= k < 70 else 0.0,
            "penetration_m": 0.002 if 20 <= k < 70 else 0.0,
            "impulse_ns": 14.0 if k >= 20 else 0.0,
        }
        for k in range(total_samples)
    ]

    return {
        "name": "locomotion-two-actors-reg",
        "preset": "studio",
        "appearance": "color",
        "insertion_appearance": "color",
        "width": 320,
        "height": 180,
        "lighting": "clay",
        "animation": {
            "fps": fps,
            "frames": frames,
            "speed_windows": [
                {"start": 0.4, "end": 0.8, "rate": 0.5},
                {"start": 1.2, "end": 1.6, "rate": 0.0},
            ],
            "editorial_reverse": {"start_frame": 26, "end_frame": 51},
        },
        "camera": {"location": [0, -6.5, 1.5], "target": [1.5, 0, 0.95], "lens": 35},
        "objects": [
            {
                "id": "ator-a",
                "kind": "actor",
                "actor": {"model": "male", "gait": "walk", "color": "#e5a64f"},
                "location": [-1.5, 0, 0],
                "keyframes": [{"frame": 101, "location": [4.5, 0, 0]}],
            },
            {
                "id": "ator-b",
                "kind": "actor",
                "actor": {"model": "female", "gait": "run", "color": "#4f9de5"},
                "location": [-1.5, 0.9, 0],
                "keyframes": [{"frame": 101, "location": [4.5, 0.9, 0]}],
            },
        ],
        "body_interaction": {
            "actors": ["ator-a", "ator-b"],
            "at": at,
            "friction": 0.8,
            "activation": [1.0, 0.8],
            "allow_step": [True, True],
            "locomotion": {
                "trip": {"actor": "ator-a", "foot": "R", "at": at, "duration": 0.18, "force": 320},
                "assist": {"helper": "ator-b", "target": "ator-a", "gesture": "brace", "delay": 0.15},
                "rise": {"actor": "ator-a", "at": 2.0},
                "resume_route": False,
            },
            "track": {
                "schema": 2,
                "at": at,
                "tick_hz": 960,
                "sample_hz": 60,
                "tracks": {
                    "ator-a": {"model": "male", "frames": track_a},
                    "ator-b": {"model": "female", "frames": track_b},
                },
                "samples": samples,
                "events": [],
                "metrics": {},
            },
        },
    }


@pytest.mark.parametrize("compact", ["0", "1"])
def test_two_actor_schema2_cuts_before_and_during_assist_with_freeze_and_reverse(compact, monkeypatch, tmp_path):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)

    scene = _synthetic_two_actor_scene()
    synthetic_track = json.dumps(scene["body_interaction"]["track"])
    original_run_node = server.run_node

    def intercepted_run_node(script, *args, **kwargs):
        if script == "simulate-pair.mjs":
            return synthetic_track
        return original_run_node(script, *args, **kwargs)

    monkeypatch.setattr(server, "run_node", intercepted_run_node)

    def call(tool, **args):
        result = asyncio.run(server.mcp.call_tool(tool, args))
        return result.structured_content or json.loads(result.content[0].text)

    created = call("create_low_poly_scene", scene=scene)
    sid, rid = created["scene_id"], created["revision"]
    ref = dict(scene_id=sid, base_revision=rid)
    source = call("get_low_poly_scene", scene_id=sid, revision=rid)["scene"]
    track = source["body_interaction"]["track"]
    assert track["schema"] == 2
    assert len(track["samples"]) == 181

    # Partial actor selection must be refused.
    with pytest.raises(Exception, match="dois atores"):
        call("continue_low_poly_scene", **ref, frame=10, mode="pose", object_ids=["ator-a"])

    # Pre-at (frame 16, inside 0.5x window), reverse boundary (frame 28, during assist) and 0x freeze (frame 36 & 37).
    for frame, mode, expected_sec in [
        (16, "motion", 0.5),   # 0.60s screen -> 0.4 + 0.2*0.5 = 0.50s source (before at=1.0)
        (28, "motion", 1.32),  # reverse: video 28 -> scene 49 (1.92s) -> 1.92 - 0.2(slow) - 0.4(freeze) = 1.32s
        (36, "pose", 1.0),     # reverse: video 36 -> scene 41 (1.60s, end of 0x freeze) -> 1.00s
        (37, "pose", 1.0),     # reverse: video 37 -> scene 40 (1.56s, inside 0x freeze) -> same 1.00s
    ]:
        cut = call("continue_low_poly_scene", **ref, frame=frame, mode=mode, timeline="video")
        loaded = call("get_low_poly_scene", scene_id=cut["scene_id"], revision=cut["revision"])["scene"]
        pair = loaded["body_interaction"]
        assert pair["track"] == track
        assert pair["captured_seconds"][0] == pytest.approx(expected_sec, abs=1e-6)
        if mode == "motion":
            assert len(pair["captured_seconds"]) == 101 - frame + 1
            if frame == 28:
                # Editorial reverse steps backwards through the assist clock.
                assert pair["captured_seconds"][1] < pair["captured_seconds"][0]
        else:
            assert len(pair["captured_seconds"]) == 1


@pytest.mark.parametrize("event", [
    {"id": "ator-a", "tick": -1, "kind": "trip"},
    {"id": "ator-a", "tick": 2881, "kind": "trip"},
    {"id": "ator-c", "tick": 1, "kind": "trip"},
    {"id": "ator-a", "tick": 1},
])
def test_reject_invalid_event_in_replay(event):
    from pydantic import ValidationError
    scene = _synthetic_two_actor_scene()
    scene["body_interaction"]["track"]["events"] = [event]
    with pytest.raises(ValidationError, match="Evento inválido"):
        SceneSpec.model_validate(scene)
