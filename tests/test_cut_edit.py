"""The cut displays screen frames but stores routes and rhythm on the original clocks."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path

import pytest

from choreography import directed_clock
from paths import draw_ground_path, ground_position
from scene_continuity import _validated
from scene_spec import SceneSpec, SpeedWindow
import server


def cut():
    scene = json.loads((Path(__file__).parent / "fixtures/ual-stop-24.json").read_text())
    scene["direction"] = dict(version="direction/1", performances=[dict(actor="atriz", root="trajectory")],
                              continuation=dict(animation=scene["animation"], frame=67, frames=126,
                                                timeline="video", mode="motion"))
    scene["animation"] = dict(frames=126, fps=24)
    return scene


LINE = [(0, 0), (5, 0)]


def test_screen_path_targets_original_local_frames_only_for_cut_actors():
    data = cut()
    data["objects"].append(dict(id="peca", kind="cube"))
    spec = SceneSpec.model_validate(data)
    for name in ["atriz", "object:atriz", "camera", "object:peca"]:
        key, route = draw_ground_path(spec, name, LINE)
        assert [k.frame for k in route.keyframes] == ([67, 192] if key == "atriz" else [1, 126])
        for q, x in [(1, 0), (60, 2.36), (126, 5)]:
            frame = directed_clock(spec, q, key)["localFrame"] if key == "atriz" else q
            assert ground_position(route, frame)[0] == pytest.approx((x, 0))
        assert server.entry_check(data, name, route.model_dump(mode="json"))["ok"]
    recut = data["direction"]["continuation"]
    recut.update(frame=127, frames=66)
    data["animation"]["frames"] = 66
    recut["animation"]["speed_windows"] = [dict(start=0, end=1, rate=.5)]
    data["object_speed_windows"] = dict(atriz=[dict(start=1, end=2, rate=.5)])
    spec = SceneSpec.model_validate(data)
    _, path = draw_ground_path(spec, "atriz", LINE, 5, 35)
    assert [k.frame for k in path.keyframes] == [107, 137]
    assert draw_ground_path(spec, "camera", LINE)[1].keyframes[-1].frame == 66


def test_actor_named_camera_does_not_change_the_camera_clock():
    data = cut()
    data["objects"][0]["id"] = data["direction"]["performances"][0]["actor"] = "camera"
    scene = SceneSpec.model_validate(data)
    assert draw_ground_path(scene, "object:camera", LINE)[1].keyframes[0].frame == 67
    assert draw_ground_path(scene, "camera", LINE)[1].keyframes[0].frame == 1


@pytest.mark.parametrize("mode", ["pose", "reverse", "freeze", "local"])
def test_refuse_unrepresentable_paths_only_for_the_actor(mode):
    data = cut()
    origin = data["direction"]["continuation"]
    if mode == "pose":
        origin["mode"] = mode
    if mode == "reverse":
        origin["animation"]["editorial_reverse"] = dict(start_frame=72, end_frame=78)
    if mode == "freeze":
        origin["animation"]["speed_windows"] = [dict(start=2, end=8, rate=0)]
    if mode == "local":
        data["object_speed_windows"] = dict(atriz=[dict(start=2, end=7.95, rate=0)])
    spec = SceneSpec.model_validate(data)
    with pytest.raises(ValueError, match="pose fixa|reverso|parado"):
        draw_ground_path(spec, "atriz", LINE, 1, 13)
    assert draw_ground_path(spec, "camera", LINE, 1, 13)[1].keyframes[-1].frame == 13
    if mode == "reverse":
        origin["timeline"] = "scene"
        assert draw_ground_path(SceneSpec.model_validate(data), "atriz", LINE)[1].keyframes[0].frame == 67


def test_capture_compares_effective_actor_appearance():
    data = cut()
    original = deepcopy(data)
    original["animation"] = original["direction"].pop("continuation")["animation"]
    source = SceneSpec.model_validate(original)
    data["appearance"] = "clay"
    def check():
        _validated(server, dict(scene=data, summary={}), source, 67, "video", "motion")
    with pytest.raises(server.Refusal, match="atuação dirigida"):
        check()
    data["objects"][0]["appearance"] = "color"
    check()
    source.objects[0].appearance = "color"
    check()
    data["objects"][0]["appearance"] = "clay"
    with pytest.raises(server.Refusal, match="atuação dirigida"):
        check()


def test_cut_orbit():
    data = cut()
    clock = data["direction"]["continuation"]["animation"]
    for value in [-3600, 0.5, 3600]:
        clock["camera_orbit"] = value
        SceneSpec.model_validate(data)
    for value in [-3601, 3601, True, "20", float("nan"), float("inf"), None]:
        clock["camera_orbit"] = value
        with pytest.raises(ValueError):
            SceneSpec.model_validate(data)


def test_speed_windows_on_source_seconds_and_rejections_do_not_publish(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    data = cut()
    inherited = dict(start=6, end=7, rate=.5)
    early = dict(start=.123456789123, end=1, rate=.8)
    data["object_speed_windows"] = dict(atriz=[early, inherited])
    base = server.build_revision("test", "cut", SceneSpec.model_validate(data))["revision"]
    args = ("test", "cut", base, "atriz")
    stop = dict(start=2.75, end=3.25, rate=0)
    for windows in [[early, dict(start=0, end=.5, rate=0), inherited], [stop, inherited], []]:
        for action in [server.apply_low_poly_object_speed, server.rehearse_low_poly_object_speed]:
            with pytest.raises(server.Refusal, match="fonte original"):
                asyncio.run(action(*args, [SpeedWindow(**w) for w in windows]))
    assert server.latest_revision("test", "cut").name == base
    wanted = [early, stop, inherited]
    result = asyncio.run(server.apply_low_poly_object_speed(*args, [SpeedWindow(**w) for w in wanted]))
    saved = server.get_low_poly_scene("cut", result["revision"], "test")["scene"]
    assert saved["object_speed_windows"]["atriz"] == wanted
    scene = SceneSpec.model_validate(saved)
    assert directed_clock(scene, 1, "atriz")["localFrame"] == directed_clock(scene, 13, "atriz")["localFrame"]
    route = draw_ground_path(SceneSpec.model_validate(cut()), "atriz", LINE)[1]
    entry = server.save_low_poly_trajectory("cut", "linha", "object:atriz", "test", path=route)
    loaded = server.get_low_poly_saved_trajectory("cut", entry["saved"]["id"], "test")
    assert loaded["check"]["ok"]
    assert loaded["entry"]["path"] == route.model_dump(mode="json")


@pytest.mark.parametrize("case, reason", [("pose", "pose fixa"), ("reverse", "reverso"), ("freeze", "parado")])
def test_cut_mcp_refuses_without_revision(tmp_path, monkeypatch, case, reason):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    data = cut()
    origin = data["direction"]["continuation"]
    if case == "pose":
        origin["mode"] = "pose"
    elif case == "reverse":
        origin["animation"]["editorial_reverse"] = dict(start_frame=72, end_frame=78)
    else:
        origin["animation"]["speed_windows"] = [dict(start=2, end=8, rate=0)]
    base = server.build_revision("test", "cut", SceneSpec.model_validate(data))["revision"]
    args = ("test", "cut", base, "atriz")
    with pytest.raises(ValueError, match=reason):
        asyncio.run(server.apply_low_poly_path(*args, LINE))
    for action in [server.apply_low_poly_object_speed, server.rehearse_low_poly_object_speed]:
        with pytest.raises(server.Refusal, match=reason):
            asyncio.run(action(*args, [SpeedWindow(start=2.75, end=3.25, rate=0)]))
    assert server.latest_revision("test", "cut").name == base


def test_path_refuses_actor_frames_beyond_ground_key_limit():
    data = cut()
    origin = data["direction"]["continuation"]
    origin.update(frame=1600)
    origin["animation"].update(frames=1800, speed_windows=[dict(start=0, end=75, rate=4)])
    data["object_speed_windows"] = dict(atriz=[dict(start=0, end=299, rate=4)])
    spec = SceneSpec.model_validate(data)
    with pytest.raises(ValueError, match="7200"):
        draw_ground_path(spec, "atriz", LINE)
    assert draw_ground_path(spec, "camera", LINE)[1].keyframes[-1].frame == 126
