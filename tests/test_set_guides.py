"""Guide text and planning context for authored photography and static sets."""
import json

import pytest

import server
from scene_spec import SceneSpec
from test_light_rig import RIG, SET
from test_video_guide import guide
from timeline_guides import write_guides

DEFAULT = "Rebuild the setting with natural materials and consistent cinematic lighting."


def generate(out, *sources, mode="color", look=DEFAULT):
    clips, captured = [], {}
    for i, source in enumerate(sources):
        scene = SceneSpec(name=f"station-{i}", lighting="cinematic",
                          objects=[dict(id="unseen", kind="cube", color="#feed01")], **source)
        key = (scene.name, "0123456789ab")
        captured[key] = scene, {}, {}, {}
        clips.append(dict(scene_id=key[0], revision=key[1], first=1, last=12,
                          start_frame=12*i+1, end_frame=12*i+12, active_camera=None,
                          transition="cut", transition_frames=0, lighting=scene.lighting))
        (out/f"shot-{i+1:03}.mp4").write_bytes(b"shot")
    (out/"scene.mp4").write_bytes(b"scene")
    plan = dict(clips=clips, frames=12*len(clips), fps=24, export_sha256="a"*64,
                mode=mode, coverage_pending=[])
    result = write_guides(plan, out, captured, "happywan", look)
    assert result["guide_version"] == 3


@pytest.mark.parametrize("source", [dict(light_rig=RIG), dict(scenery=SET), dict(light_rig=RIG, scenery=SET)])
@pytest.mark.parametrize("mode,appearance", [("color","color"), ("clay","color"), ("color","clay")])
def test_shot_and_scene_prompts(tmp_path, monkeypatch, source, mode, appearance):
    generate(tmp_path, dict(source, appearance=appearance), mode=mode)
    neutral = mode == "clay" or appearance == "clay"
    for name in ("shot-001", "scene"):
        doc = json.loads((tmp_path/f"{name}.json").read_bytes())
        assert doc["look"].startswith(DEFAULT+" ")
        for layer in ("motion", "context", "combined"):
            text = (tmp_path/f"{name}-{layer}.txt").read_text()
            assert text.count("visible set composition") == 1
            assert ("neutral Clay" in text) == neutral
            assert ("light direction and contrast" in text) != neutral
            assert not any(word in text for word in ("Lighting cinematic", "studio setting", "placeholder",
                            "Rebuild", "unseen", "#feed01", "angle", "spot", "columns", "auditorium"))
            if layer != "context":
                assert "contact timing" in text and "Match camera main" in text
    # Reopening a shot through the production CLI must not revive generic staging.
    doc = guide.manifest(tmp_path/"shot-001.json")
    monkeypatch.setattr(guide, "video_stream", lambda _: ({"width": 960, "height": 540}, .5))
    brief = guide.generation_brief(doc, "happywan", "video", tmp_path/"shot-001.mp4")
    for layer in ("prompt", "motion_prompt", "context_prompt"):
        assert brief[layer].count("visible set composition") == 1
        assert "placeholder" not in brief[layer] and "Rebuild" not in brief[layer]


def test_mixed_sources_scope_the_reference_and_keep_legacy_shot(tmp_path):
    generate(tmp_path, dict(scenery=SET), {}, dict(light_rig=RIG, appearance="clay"), look="Soft daylight.")
    for layer in ("motion", "context", "combined"):
        text = (tmp_path/f"scene-{layer}.txt").read_text()
        assert "Shot 1: Preserve the visible set" in text and "Shot 3: Preserve the visible set" in text
        assert "Shot 2: Preserve" not in text
        if layer != "motion":
            assert "Soft daylight." in text
    legacy = tmp_path/"old"
    legacy.mkdir()
    generate(legacy, {}, {}, look="Soft daylight.")
    for suffix in (".json", "-motion.txt", "-combined.txt", "-context.txt"):
        assert (legacy/("shot-002"+suffix)).read_bytes() == (tmp_path/("shot-002"+suffix)).read_bytes()
    for name in ("shot-002", "scene"):
        assert "direction" not in json.loads((legacy/f"{name}.json").read_bytes())
        assert "as placeholders" in (legacy/f"{name}-motion.txt").read_text()
        assert "studio setting" in (legacy/f"{name}-context.txt").read_text()
        assert "Lighting cinematic" in (legacy/f"{name}-combined.txt").read_text()


def test_planning_summary_preserves_preset_and_identifies_active_lights(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setattr(server, "latest_revision", lambda *args: tmp_path)
    monkeypatch.setattr(server, "last_direction", lambda _: None)

    def context(**source):
        scene = SceneSpec(name="station", lighting="cinematic", **source)
        (tmp_path/"scene.json").write_text(scene.model_dump_json())
        return server.plan_low_poly_direction("Como iluminar?", scene_id="station")["context"]

    old = context()
    assert old["lighting"] == "cinematic"
    assert not {"active_lighting","light_rig","scenery"}.intersection(old)
    result = context(light_rig=RIG, scenery=SET)
    assert result["active_lighting"] == "light_rig"
    assert result["light_rig"]["fallback_preset"] == result["lighting"] == "cinematic"
    assert result["light_rig"]["lights"] == [dict(id="key", kind="spot", cast_shadow=True)]
    assert result["scenery"] == dict(group_count=1, instance_count=2)
