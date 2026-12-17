import asyncio
import hashlib
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

import server
from scene_spec import SceneSpec


@pytest.fixture
def scene():
    return json.loads((Path(__file__).parents[1] / "examples/apoio-multiplo.json").read_text())


@pytest.mark.parametrize("bad", [dict(release=1), dict(release=5), dict(stiffness=[2400]),
    dict(stiffness=[0, 250]), dict(dynamic_friction=.81), dict(gesture="unknown"), dict(damping=-1)])
def test_multicontact_invalid(scene, bad):
    scene["body_interaction"]["multicontact"].update(bad)
    with pytest.raises(ValidationError):
        SceneSpec.model_validate(scene)


@pytest.mark.parametrize("compact", ["0", "1"])
def test_multicontact_storage(scene, monkeypatch, tmp_path, compact):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    def call(tool, **args):
        result = asyncio.run(server.mcp.call_tool(tool, args))
        return result.structured_content or json.loads(result.content[0].text)
    created = call("create_low_poly_scene", scene=scene)
    sid, rid = created["scene_id"], created["revision"]
    root = server.revision_path("default", sid, rid)
    raw = server.revision_bytes(root / "scene.json")
    assert len(raw) <= 128 * 1024
    stored = json.loads(raw)["body_interaction"]
    assert "track" not in stored
    data = server.revision_bytes(root / "pair-poses.json")
    assert hashlib.sha256(data).hexdigest() == stored["track_ref"]
    import zipfile
    server.archive_revision(root, server.stored_artifacts(root))
    with zipfile.ZipFile(root / "downloads/project.zip") as archive:
        assert archive.read("pair-poses.json") == data
        assert archive.read("scene.json") == raw
    monkeypatch.setenv("LOW_POLY_RENDER_CACHE_MIB", "30")
    with server.revision_inputs(root, "scene.json") as staged:
        assert (staged / "pair-poses.json").read_bytes() == data
    track = json.loads(data)
    audit = track["metrics"]["floor_audit"]
    assert audit["steps"] == (len(track["samples"]) - 1) * track["tick_hz"] // track["sample_hz"]
    report = call("check_low_poly_contacts", scene_id=sid, revision=rid)
    review = report["body_interaction"]["motion_review"]
    assert review["coverage"] == "substeps"
    assert review["reviewed_steps"] == audit["steps"]
    assert review["cues"] and review["time_axis"] == "screen"
    assert track["events"] and any(s.get("contacts") for s in track["samples"])
    assert call("get_low_poly_scene", scene_id=sid, revision=rid)["scene"]["body_interaction"]["track"] == track
    ref = dict(scene_id=sid, base_revision=rid)
    with pytest.raises(Exception, match="dois atores"):
        call("continue_low_poly_scene", **ref, frame=22, mode="motion", object_ids=["body-kun"])
    original = server.run_node
    def reuse(script, *args, **kwargs):
        assert script != "simulate-pair.mjs"
        return original(script, *args, **kwargs)
    monkeypatch.setattr(server, "run_node", reuse)
    for frame, mode in [(7, "pose"), (22, "motion"), (50, "pose")]:
        cut = call("continue_low_poly_scene", **ref, frame=frame, mode=mode)
        config = call("get_low_poly_scene", scene_id=cut["scene_id"], revision=cut["revision"])["scene"]["body_interaction"]
        assert config["track"] == track
        assert config["captured_seconds"][0] == (frame-1)/16
    revised = call("revise_low_poly_scene", **ref, changes={"camera": {**scene["camera"], "lens": 35}})
    assert server.revision_bytes(server.revision_path("default", sid, revised["revision"]) / "pair-poses.json") == data
    if compact == "0":
        (root / "pair-poses.json").write_bytes(data + b" ")
        with pytest.raises(server.Refusal, match="alterada"):
            server.read_json(root / "scene.json")


def test_visible_cues_reverse_hold_and_release():
    from types import SimpleNamespace as NS
    from timeline_guides import region_cues
    touch = NS(contacts=[NS(id="c1", a="palm", b="arm", force_n=2, state="stick")])
    slip = NS(contacts=[NS(id="c1", a="palm", b="arm", force_n=2, state="slip")])
    pair = NS(at=1, captured_seconds=[1, 1+1/60, 1+1/60, 1, 1+2/60],
              track=NS(samples=[touch, slip, NS(contacts=[])]))
    cues = list(region_cues(pair, range(1, 6), 24))
    assert cues.pop(0) == (0, "Continue existing contact for palm / arm (stick).")
    assert [i for i, _ in cues] == [1, 3, 4]
    assert all(word in item[1] for word, item in zip(["slip", "stick", "release"], cues))


def test_multicontact_reuse_and_integrity(scene, monkeypatch, tmp_path):
    calls = []
    def run(script, file, **kwargs):
        controls = json.loads(Path(file).read_bytes())["body_interaction"]
        calls.append(controls["multicontact"])
        pose = [0, 1, 0, 0, 0, 0, 1]*17
        sample = dict(phases=["support", "support"], force_n=0, impulse_ns=0, penetration_m=0)
        return json.dumps(dict(tick_hz=960, events=[], samples=[sample]*181,
                               tracks={k: dict(frames=[pose]*181) for k in controls["actors"]}))
    monkeypatch.setattr(server, "run_node", run)
    def bake(previous=None):
        return server.bake_pair(SceneSpec.model_validate(scene), tmp_path/"scene.json", previous).model_dump(mode="json")
    a = bake()
    scene["camera"]["lens"] = 32
    assert bake(a)["body_interaction"] == a["body_interaction"]
    assert len(calls) == 1
    scene["body_interaction"]["multicontact"]["stiffness"][1] = 2800
    b = bake(a)
    assert len(calls) == 2
    track = b["body_interaction"]["track"]
    track["events"] = [dict(tick=42, id="c1", kind="touch"), dict(tick=25, id="c1", kind="release")]
    with pytest.raises(ValidationError, match="ordem"):
        SceneSpec.model_validate(b)
    track["events"].reverse()
    with pytest.raises(server.Refusal, match="mudou"):
        bake(b)


def test_patch_split_merge_hysteresis_and_release():
    from contact_patches import annotate_patches
    def sample(x, reverse):
        contacts = [dict(id=k, a="a/shoulderR", b="b/"+k, point=[offset,0,0],
                         normal=[1,0,0], force_n=force)
                    for k,offset,force in (("palmR",0,9), ("forearmR",x,3))]
        return {"contacts":contacts[::-1] if reverse else contacts}
    def run(reverse):
        track = dict(tick_hz=960, sample_hz=60,
                     samples=[sample(x, reverse) for x in (.03,.049,.06,.045,.02)]+[{},sample(.03,reverse)])
        annotate_patches(track)
        patches = [{c["id"]:c["patch_id"] for c in s.get("contacts",[])} for s in track["samples"]]
        assert all(sum(c["force_n"] for c in s["contacts"])==12 for s in track["samples"] if "contacts" in s)
        assert patches[0]==patches[1]==patches[4]
        assert patches[2]==patches[3] and patches[2]["palmR"]=="patch-1"
        assert patches[-1]["palmR"]=="patch-3"
        assert track["events"]==[dict(tick=32,kind="split",id="patch-2",parent_id="patch-1"),
                                dict(tick=64,kind="merge",id="patch-1",merged_from=["patch-2"])]
        return patches
    assert run(True)==run(False)

def test_contact_summary_respects_substep_floor_peak():
    pair = dict(actors=["a", "b"], samples=4, max_penetration_m=0, peak_force_n=1, floor_m=[0, 0])
    report = dict(contacts=[], near_misses=[], body_interaction=pair)
    assert server.contact_summary(report, 0)["ok"]
    pair["motion_review"] = dict(coverage="substeps", episodes=[
        dict(id="a", part="footL", screen_frames=[2, 3], peak_m=.0031)])
    result = server.contact_summary(report, 0)
    assert not result["ok"]
    assert pair["motion_review"]["preview"] == dict(tool="preview_low_poly_scene", mode="regions", frames=[2, 3])
