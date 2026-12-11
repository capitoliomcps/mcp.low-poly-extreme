import importlib.util
import json
from pathlib import Path
import subprocess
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


@pytest.fixture
def brief_data():
    data = example()
    data["direction"] = {
        "camera": "Start oblique, cut high, end low.",
        "subjects": [
            {"id": "A", "proxy": "the first proxy", "identity": "a full-size blue car"},
            {"id": "B", "proxy": "the second proxy", "identity": "a full-size coral car"},
        ],
        "final_state": "The cars remain separated.",
        "checks": ["Are there two cuts?", "Does the impact occur within 0.25 s of the guide?",
                   "Are both cars still recognizable at the end?"],
    }
    return data


@pytest.mark.parametrize(("model", "video_tag", "image_tag"), [
    ("happywan", "@Video1", "@Image1"),
    ("seedance-2.5", "[Video 1]", "[Image 1]"),
    ("magi-2", "Video 1", "@Image1"),
])
def test_brief_binds_only_present_files_and_maps_subject_appearance(brief_data, tmp_path, monkeypatch, model, video_tag, image_tag):
    source, image = tmp_path / "guide.mp4", tmp_path / "animal.png"
    source.write_bytes(b"guide")
    image.write_bytes(b"art")
    monkeypatch.setattr(guide, "video_stream", lambda path: ({"width": 405, "height": 720}, 7.5))
    result = guide.generation_brief(brief_data, model, "video", source, subject_images=[("A", image)])
    assert result["status"] == "ready_to_review"
    assert [asset["label"] for asset in result["attachments"]] == [video_tag, image_tag]
    assert result["attachments"][1]["subject"] == "A"
    assert result["attachments"][0]["sha256"] == guide.sha256(source)
    assert "occlusion, contact timing and reactions" in result["motion_prompt"]
    assert "placeholder colors" in result["motion_prompt"]
    assert "A (the first proxy)" in result["context_prompt"]
    assert "directed pose, screen direction and movement" in result["context_prompt"]
    assert brief_data["look"] not in result["motion_prompt"]
    assert "Final visible state:" in result["prompt"]
    assert result["review_checks"] == brief_data["direction"]["checks"]


def test_brief_marks_missing_video_pending_and_keeps_the_plan(brief_data):
    result = guide.generation_brief(brief_data, "happywan", "video")
    assert result["status"] == "pending_reference"
    assert result["prompt"] is None
    assert result["attachments"] == []
    assert "makes contact" in result["plan"]["events"][0]["action"]
    assert "@Video1" not in result["motion_prompt"]
    text = guide.generation_brief(brief_data, "happywan", "text")
    assert text["status"] == "ready_to_review"
    assert "the first proxy" not in text["prompt"]
    assert "full-size blue car" in text["prompt"]


@pytest.mark.parametrize(("mode", "role", "scope"), [
    ("layout", "layout", "initial blocking and depth order"),
    ("first-frame", "first_frame", "opening composition and appearance"),
])
def test_still_modes_do_not_claim_video_control(brief_data, tmp_path, mode, role, scope):
    still = tmp_path / "still.png"
    still.write_bytes(b"initial image")
    result = guide.generation_brief(brief_data, "happywan", mode, still)
    assert result["attachments"][0]["role"] == role
    assert scope in result["prompt"]
    assert "written timeline" in result["prompt"]
    assert "@Video" not in result["prompt"]


def test_still_modes_name_the_proxy_only_where_the_image_shows_it(brief_data, tmp_path):
    still = tmp_path / "still.png"
    still.write_bytes(b"initial image")
    layout = guide.generation_brief(brief_data, "happywan", "layout", still)["prompt"]
    assert "Treat the guide colors as identity markers only." in layout
    assert "A (the first proxy) represents a full-size blue car" in layout
    # A first frame already carries the finished look: no placeholder shape or colour to map.
    first = guide.generation_brief(brief_data, "happywan", "first-frame", still)["prompt"]
    for proxy in ("the first proxy", "the second proxy", "identity markers"):
        assert proxy not in first
    assert "a full-size blue car" in first
    assert "a full-size coral car" in first


def test_fine_rerender_keeps_geometry_and_surfaces_timing_conflicts(brief_data, tmp_path, monkeypatch):
    video = tmp_path / "guide.mov"
    video.write_bytes(b"guide")
    monkeypatch.setattr(guide, "video_stream", lambda path: ({"width": 480, "height": 480}, 5))
    brief_data["direction"]["lighting"] = "guide"
    result = guide.generation_brief(brief_data, "seedance-2.5", "video", video, detail="fine", output_duration=6)
    assert result["status"] == "review"
    assert len(result["warnings"]) == 3
    assert "articulated parts, openings" in result["prompt"]
    assert "guide's lighting changes" in result["prompt"]
    assert "placeholder colors" not in result["prompt"]


def test_brief_refuses_false_reference_modes_and_unknown_binding(brief_data, tmp_path):
    path = tmp_path / "fake.png"
    with pytest.raises(ValueError, match="ausente"):
        guide.generation_brief(brief_data, "happywan", "layout", path)
    with pytest.raises(ValueError, match="zero anexos"):
        guide.generation_brief(brief_data, "happywan", "text", path)
    with pytest.raises(ValueError, match="ID declarado"):
        guide.generation_brief(brief_data, "happywan", "video", subject_images=[("C", path)])


def run_cli(*args):
    return subprocess.run([sys.executable, str(ROOT / "scripts/video-guide.py"), *map(str, args)],
                          capture_output=True, text=True, timeout=60, cwd=ROOT)


def test_brief_cli_numbers_layout_look_and_subject_in_order_and_leaves_inputs_untouched(tmp_path, brief_data):
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps(brief_data))
    layout, look, animal = (tmp_path / name for name in ("layout.png", "look.png", "animal.png"))
    for index, path in enumerate((layout, look, animal)):
        path.write_bytes(bytes([index]) * 8)
    inputs = (manifest, layout, look, animal)
    before = [(path.read_bytes(), path.stat().st_mtime_ns) for path in inputs]
    listing = sorted(tmp_path.iterdir())
    result = run_cli("brief", manifest, "--model", "happywan", "--mode", "layout", "--source", layout,
                     "--look", look, "--subject-image", "A", animal)
    assert result.returncode == 0, result.stderr
    brief = json.loads(result.stdout)
    assert [(item["id"], item["label"], item["role"], item.get("subject")) for item in brief["attachments"]] == [
        ("I1", "@Image1", "layout", None),
        ("I2", "@Image2", "scene_appearance", None),
        ("I3", "@Image3", "subject_appearance", "A"),
    ]
    assert [item["sha256"] for item in brief["attachments"]] == [guide.sha256(path) for path in (layout, look, animal)]
    assert brief["manifest_sha256"] == guide.sha256(manifest)
    text = brief["prompt"]
    assert (text.index("Use @Image1 for initial blocking") < text.index("Use @Image2 for scene materials")
            < text.index("Use @Image3 for this subject"))
    assert "@Video" not in text
    # The brief only reads: manifest, guide and images keep their bytes and timestamps, and nothing is written.
    assert [(path.read_bytes(), path.stat().st_mtime_ns) for path in inputs] == before
    assert sorted(tmp_path.iterdir()) == listing


def test_brief_cli_keeps_a_missing_guide_pending_and_refuses_on_stderr(tmp_path):
    pending = run_cli("brief", ROOT / "examples/dois-impactos-video-guide.json", "--model", "magi-2")
    assert pending.returncode == 0, pending.stderr
    brief = json.loads(pending.stdout)
    assert (brief["status"], brief["prompt"], brief["attachments"]) == ("pending_reference", None, [])
    look = tmp_path / "look.png"
    look.write_bytes(b"art")
    for extra, message in ((["--mode", "text", "--look", look], "zero anexos"),
                           (["--subject-image", "C", look], "ID declarado")):
        refused = run_cli("brief", ROOT / "examples/dois-impactos-video-guide.json", "--model", "magi-2", *extra)
        assert (refused.returncode, refused.stdout) == (2, "")
        assert refused.stderr.startswith("Erro: ") and message in refused.stderr
        assert "Traceback" not in refused.stderr
