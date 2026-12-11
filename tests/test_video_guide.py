import importlib.util
import json
from pathlib import Path
import sys

import pytest


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("video_guide", ROOT / "scripts/video-guide.py")
guide = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = guide
spec.loader.exec_module(guide)


def example():
    return guide.manifest(ROOT / "examples/dois-impactos-video-guide.json")


def test_prompt_keeps_the_same_direction_when_only_the_video_reference_changes():
    data = example()
    with_reference = guide.prompt(data, "Video 1", None)
    text_only = guide.prompt(data, None, None)
    assert [line for line in with_reference.splitlines() if not line.startswith("Use Video 1 ")] == text_only.splitlines()
    assert "3.45–3.85 s" in text_only
    assert "as placeholders" in with_reference
    with_look = guide.prompt(data, "@Video 1", "@Image 1")
    assert "Use @Video 1 for camera movement, paths, contact timing" in with_look
    assert "Use @Image 1 for visual appearance" in with_look
    assert "follow the image" in with_look


def test_prompt_can_leave_reference_binding_to_dedicated_input_slots(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", [
        "video-guide.py", "prompt", str(ROOT / "examples/dois-impactos-video-guide.json"), "--reference-slots",
    ])
    guide.main()
    assert capsys.readouterr().out == guide.prompt(example(), None, None)


def test_motion_and_context_prompts_have_separate_authority():
    data = example()
    motion = guide.prompt(data, "Video 1", None, "motion")
    context = guide.prompt(data, "Video 1", "Image 1", "context")
    assert "0.35–3.45 s · Play the scene at 0.45× normal speed." in motion
    assert "3.45–3.85 s · Hold the entire image." in motion
    assert data["look"] not in motion
    assert data["look"] in context and "Use Image 1" in context
    assert "Video 1" not in context and "SHOT TIMELINE" not in context


def test_manifest_rejects_a_gap_between_shots(tmp_path):
    data = example()
    data["shots"][1]["start"] += .01
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="contíguos"):
        guide.manifest(path)


def test_measurement_locates_a_cut_and_distinguishes_a_freeze_from_resumed_motion():
    data = {"duration": 1, "shots": [{"start": 0}, {"start": .25}], "freezes": [{"start": .5, "end": .75}]}
    frames = [bytes([30 - i * 2, 90 + i * 2]) for i in range(6)]
    frames += [bytes([90, 30])] + [bytes([90 + i * 2, 30 - i * 2]) for i in range(1, 6)]
    frames += [bytes([98, 22])] * 6 + [bytes([108 + i * 2, 12 - i * 2]) for i in range(6)]
    report = guide.motion(guide.Clip({"duration": 1}, frames, [i / 24 for i in range(24)]), data)
    assert report["cut_candidates"] == [{
        "target": .25, "candidate": .25, "absolute_error": 0, "peak_luma_delta_255": 70}]
    hold = report["freeze_windows"][0]["observed"]
    assert (hold["start"], hold["end"], hold["max_changed_fraction"]) == (.5, .75, 0)


def test_truncated_output_never_reports_a_successful_freeze():
    data = {"duration": 1, "shots": [{"start": 0}], "freezes": [{"start": .5, "end": .75}]}
    report = guide.motion(guide.Clip({"duration": .625}, [b"\x80"] * 15, [i / 24 for i in range(15)]), data)
    assert report["freeze_windows"][0]["covered"] is False


def test_a_static_sequence_has_no_cut_candidate():
    data = {"duration": 1, "shots": [{"start": 0}, {"start": .5}]}
    result = guide.motion(guide.Clip({"duration": 1}, [b"\x80"] * 24, [i / 24 for i in range(24)]), data)
    assert result["cut_candidates"] == [{
        "target": .5, "candidate": None, "absolute_error": None, "peak_luma_delta_255": None}]


def test_flash_and_slow_motion_do_not_create_cuts():
    data = {"duration": 1, "shots": [{"start": 0}, {"start": .5}]}
    for flash in (bytes([140, 190]), bytes([180, 0])):
        frames = [bytes([30 + i, 90 - i]) for i in range(24)]
        frames[12] = flash
        result = guide.motion(guide.Clip({"duration": 1}, frames, [i / 24 for i in range(24)]), data)
        assert result["cut_candidates"][0]["candidate"] is None


def test_variable_timestamps_are_not_quantized_and_a_late_hold_can_be_found():
    times = [0, .055, .15, .22, .32, .42, .5, .59, .67, .78, .92]
    frames = [bytes([30, 90])] * 3 + [bytes([90, 30])] * 6 + [bytes([100, 20]), bytes([110, 10])]
    data = {"duration": 1, "shots": [{"start": 0}, {"start": .2}], "freezes": [{"start": .18, "end": .71}]}
    result = guide.motion(guide.Clip({"duration": 1}, frames, times), data)
    assert result["cut_candidates"][0]["candidate"] == .22
    assert result["freeze_windows"][0]["observed"]["end"] == .78
    assert result["frame_interval_ms"] == {"min": 55, "median": 92.5, "max": 140}


def test_clock_index_handles_earlier_events_missing_annotations_and_invariants():
    a, b = example(), example()
    b["events"][0]["time"] = .6
    b["events"][1]["time"] = 2.428
    rows = guide.compare_clocks(a, b, {"event:car-impact": 2.428, "hold:1:start": 3.5})
    assert rows["event:car-impact"]["rho"] == 1
    assert rows["event:car-impact"]["type"] == "discriminating"
    assert rows["event:cone-impact"]["type"] == "weak"
    assert rows["hold:1:start"]["type"] == "invariant"
    assert rows["hold:1:start"]["error_a_s"] == .05
    assert rows["cut:1"]["observed"] is None


def test_clock_index_rejects_an_unknown_anchor():
    with pytest.raises(ValueError, match="âncoras"):
        guide.compare_clocks(example(), example(), {"event:typo": 1})
