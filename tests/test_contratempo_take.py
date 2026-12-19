"""Technical control only. Requires the local licensed seat provider and no existing project."""
from copy import deepcopy
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

import server
import take_plan
import take_rehearsal
from choreography import prepare_choreography
from scene_spec import SceneSpec
from take_spec import TakeRequest


FIXTURES = Path(__file__).parent / "fixtures"


def request_data():
    return json.loads((FIXTURES / "contratempo-take.json").read_bytes())


def proposed(data):
    planned = server.plan_low_poly_take(**data)
    assert planned["status"] == "planned", planned["issues"]
    snapshot = take_rehearsal.proposed(server, TakeRequest(**data), planned["plan_hash"],
                                        take_plan.capabilities(server.mcp))
    return snapshot["sources"]["proposal"]["scene"]


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")


@pytest.mark.parametrize("compact", ["0", "1"])
def test_control(compact, monkeypatch):
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    data = request_data()
    scene = proposed(data)
    assert not server.workspace().exists()
    assert scene["animation"]["frames"] == 336 and scene["animation"]["fps"] == 24
    assert (scene["width"], scene["height"]) == (1280, 640)
    theater = json.loads((FIXTURES / "theater-seat.json").read_bytes())
    original = {o["id"]: o for o in theater["objects"]}
    del original["ela"]["actor"]["motion"]
    items = {o["id"]: o for o in data["basis"]["scene"]["objects"]}
    assert all(items[k] == obj for k, obj in original.items())
    assert {p["actor"] for p in scene["direction"]["performances"] if "clip" not in p} == {"ele", "ela"}
    assert [c["lens"] for c in scene["cameras"]] == [47, 53, 69, 50, 30, 52, 42, 36]
    assert len({r["camera"] for r in scene["direction"]["coverage"]}) == 8
    if root := os.getenv("REF"):
        assert data["record"]["request"] == (Path(root) / "roteiro-C.txt").read_text().strip()


def test_stationary_dance_is_explicit_and_keeps_the_seated_actor_independent():
    data = request_data()
    parts = [op for op in data["operations"] if op["type"] == "perform" and op["actor"] == "ela"]
    pause = next(op for op in data["operations"] if op["type"] == "event" and op["event"]["id"] == "escuta")
    pause["event"]["resolve_at"] = 203 / 24
    parts[1]["interval"].update(first=parts[0]["interval"]["last"]+1, last=parts[2]["interval"]["first"]-1)
    for part in parts:
        part["channel"] = "dance"
    parts[0]["sway"] = 1.32
    scene = proposed(data)
    clips = [p for p in scene["direction"]["performances"] if p.get("clip")]
    assert [p["sway"] for p in clips if "sway" in p] == [1.32]
    assert next(p for p in clips if p["actor"] == "ele")["channel"] == "upper_body"
    assert server.list_low_poly_character_motions(library="ual1")["dance"]["channel"] == "dance"
    for i, edit in [(0, dict(sway=1.41)), (0, dict(channel="upper_body")),
                    (1, dict(sway=1)), (1, dict(interval=dict(first=90, last=203)))]:
        altered = deepcopy(scene)
        [p for p in altered["direction"]["performances"] if p.get("clip") and p["actor"] == "ela"][i].update(edit)
        with pytest.raises(ValueError):
            SceneSpec.model_validate(altered)


def test_offsets_and_single_play():
    data = request_data()
    dance = next(p for p in data["operations"] if p["type"] == "perform")
    dance.update(repeat="once", blend_out=0, offset_s=.25, interval=dict(first=1, last=18))
    scene = proposed(data)
    part = next(p for p in scene["direction"]["performances"] if "clip" in p)
    for repeat, offset, last in [("once", .25, 19), ("once", 0, 25), ("loop", 1, 18)]:
        for item in (dance, part):
            item.update(repeat=repeat, offset_s=offset, interval=dict(first=1, last=last))
        with pytest.raises(ValueError, match="duração"):
            SceneSpec.model_validate(scene)
        assert server.plan_low_poly_take(**data)["status"] == "blocked"


def test_seat_exclusive_and_provider_rechecked(tmp_path, monkeypatch):
    data = request_data()
    scene = proposed(data)
    for name in ["ele", "piso", "assento", "encosto", "braco-esq", "braco-dir"]:
        copy = deepcopy(data)
        event = copy["operations"][2]["event"]
        target = "object:" + name
        if target not in event["participants"]:
            event["participants"].append(target)
        event["cues"] = [dict(target=target, at=5, rotation_z=15)]
        result = server.plan_low_poly_take(**copy)
        assert result["status"] == "blocked" and "Sitting_Exit" in str(result["issues"])
    part = next(p for p in scene["direction"]["performances"] if p.get("event") == "oferta")
    part.update(event="sair", interval=dict(first=132, last=159))
    with pytest.raises(ValueError, match="Sitting_Exit"):
        SceneSpec.model_validate(scene)
    monkeypatch.setenv("LOW_POLY_LIBRARY_DIR", str(tmp_path / "absent"))
    with pytest.raises(server.Refusal, match="Sitting_Exit"):
        server.plan_low_poly_take(**data)


def seat_control(frames, directed=True, dx=0, dz=0):
    data = request_data()
    raw = data["basis"]["scene"]
    event = data["operations"][2]["event"]
    assert event["id"] == "sair"
    event.update(setup_at=0, at=1/24, resolve_at=(frames-1)/24)
    raw.update(animation=dict(fps=24, frames=frames), cameras=[], choreography=dict(plan=dict(events=[event])))
    raw["objects"] = [o for o in raw["objects"] if o["id"] in
                      ("ele", "piso", "assento", "encosto", "braco-dir", "braco-esq", "palco")]
    items = {o["id"]: o for o in raw["objects"]}
    items["assento"]["location"][0] += dx
    items["assento"]["location"][2] += dz
    items["ele"]["actor"]["seat_exit"].update(first=2, last=frames-3)
    if directed:
        raw["direction"] = dict(version="direction/1", performances=[
            dict(actor="ele", root="trajectory", event="sair"),
            dict(actor="ele", event="sair", clip="ual1/Dance_Loop", root="inherit",
                 channel="upper_body", clock="elapsed", repeat="loop", interval=dict(first=frames-2, last=frames)),
        ])
    else:
        # Give the event a valid cue so a descriptive-event warning cannot mask a false approval.
        event["participants"].append("object:palco")
        event["cues"] = [dict(target="object:palco", at=1/24, rotation_z=1)]
    return raw


def test_fixed_seat_targets_before_compilation():
    for name in ("ele", "piso", "assento", "encosto", "braco-esq", "braco-dir", "palco"):
        for target, values in [("object:" + name, dict(rotation_z=1)), ("joint:" + name + ":pivot", dict(angle=1))]:
            for compiled in (False, True):
                raw = seat_control(8, directed=False)
                score = raw["choreography"]
                event = score["plan"]["events"][0]
                if compiled:
                    score["tracks"] = [dict(target=target, keys=[dict(frame=2, **values)])]
                else:
                    if target not in event["participants"]:
                        event["participants"].append(target)
                    event["cues"] = [dict(target=target, at=1/24, **values)]
                if name == "palco":
                    SceneSpec.model_validate(raw)
                else:
                    with pytest.raises(ValueError, match="Sitting_Exit"):
                        SceneSpec.model_validate(raw)


@pytest.mark.parametrize("directed", [False, True])
@pytest.mark.parametrize("frames,dx,dz,issue", [
    (15, 0, 0, None), (8, 0, 0, None),
    (15, .008, 0, dict(frame=3, reason="invasão", triangles=4)),
    (8, .17, 0, dict(frame=5, reason="invasão", region="legs")),
    (8, 0, -.1, dict(frame=1, reason="sem apoio sentado")),
])
def test_audit_seat_independent_of_feet(frames, dx, dz, issue, directed):
    scene = prepare_choreography(SceneSpec.model_validate(seat_control(frames, directed, dx, dz)))
    capture = dx == .008
    with TemporaryDirectory() as root:
        path = Path(root)
        (path / "scene.json").write_text(scene.model_dump_json(exclude_none=True))
        if capture:
            server.run_node("build-preview.mjs", "--spec", str(path / "scene.json"), "--out", root, timeout=90)
        report = server.audit_choreography_revision(path, scene, capture)
        assert report["engine_checked"], report["warnings"]
        assert len(report["captures"]) == (3 if capture else 0)
        assert report["status"] == ("review" if issue else "ready"), report["warnings"]
        feet = [c for c in report["checks"] if c["kind"] == "foot_support"]
        assert len(feet) == (2 if directed else 0) and all(c["ok"] for c in feet)
        seat, = [c for c in report["checks"] if c["kind"] == "seat_support"]
        assert seat["first"] == 1 and seat["last"] == seat["samples"] == frames
        assert seat["ok"] == (issue is None) and not seat["load_verified"]
        if issue:
            assert issue["frame"] in seat["failed_frames"]
            assert any(dict(issue, surface="assento").items() <= f.items() for f in seat["failures"])


def test_incomplete_seat_check_cannot_pass(tmp_path, monkeypatch):
    scene = prepare_choreography(SceneSpec.model_validate(seat_control(8)))
    (tmp_path / "scene.json").write_text(scene.model_dump_json())
    required = server.expected_choreography_checks(scene)
    checks = [dict(c, ok=True, message="OK") for c in required if c["kind"] != "seat_support"]
    seat = dict(kind="seat_support", actor="ele", surface="assento", first=1, last=8, samples=8,
                failed_frames=[], failures=[], ok=True, message="OK")
    for extra in ([], [seat, seat], [dict(seat, first=True)], [dict(seat, last=7)], [dict(seat, samples=7)],
                  [dict(seat, surface="piso")], [dict(seat, failures=None)], [dict(seat, failed_frames=[3])],
                  [dict(seat, failures=[dict(frame=3, surface="assento", reason="invasão")])], [seat]):
        engine = dict(version="choreography-review/1", applicable=True, status="ready",
                      checks=checks + extra, warnings=[], captures=[])
        monkeypatch.setattr(server, "run_node", lambda *args, **kwargs: json.dumps(engine))
        report = server.audit_choreography_revision(tmp_path, scene)
        valid = len(extra) == 1 and extra[0] is seat
        assert report["engine_checked"] == valid
        assert report["status"] == ("ready" if valid else "review")


if __name__ == "__main__":
    # Same input as the MCP client. Never apply or open the operator's project.
    import tempfile
    with tempfile.TemporaryDirectory() as directory:
        os.environ.update(LOW_POLY_WORKSPACE_DIR=directory, LOW_POLY_PROJECT_ROOTS="[]", LOW_POLY_UPDATE_CHECK="0")
        print(json.dumps(proposed(request_data())))
