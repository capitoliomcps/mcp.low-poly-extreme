import asyncio
import json
from pathlib import Path

import pytest

import scene_catalog
import scene_continuity
import server
from scene_spec import SceneSpec

REQUEST = "ab" * 16


def call(action, **kwargs):
    response = asyncio.run(server.mcp.call_tool(action, kwargs))
    return response.structured_content or json.loads(response.content[0].text)


def create(name, **fields):
    objects = fields.pop("objects", [dict(id="peca", kind="cube", color="#aaaaaa", location=[2, 0, 0])])
    spec = SceneSpec(name=name, insertion_appearance="color", objects=objects, **fields)
    return asyncio.run(server.create_low_poly_scene(spec))


def scenes(project="default"):
    return {scene["scene_id"] for scene in server.list_low_poly_scenes(project)["scenes"]}


def catalog_file():
    return json.loads(server.workspace_path("default", scene_catalog.FILE).read_text())


@pytest.fixture(params=["0", "1"], ids=["legacy", "compact"])
def workspace(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", request.param)


@pytest.fixture
def capture(monkeypatch):
    """Stands in for scripts/capture-continuity.mjs: same arguments, same output file, configurable result."""
    calls, behaviour = [], {}
    original = server.run_node

    def run_node(script, *args, timeout):
        if script != scene_continuity.SCRIPT:
            return original(script, *args, timeout=timeout)
        options = dict(zip(args[::2], args[1::2]))
        calls.append({**options, "spec": json.loads(Path(options["--spec"]).read_text())})
        if "fail" in behaviour:
            raise RuntimeError(behaviour["fail"])
        if behaviour.get("silent"):
            return ""
        frame, mode = int(options["--frame"]), options["--mode"]
        scene = {key: value for key, value in calls[-1]["spec"].items() if key not in ("physics_poses", "impact_poses")}
        scene["objects"][0]["location"] = [9, 9, 0]  # the pose captured at the frame
        if mode == "motion":
            scene["animation"]["frames"] = min(240, scene["animation"]["frames"] - frame + 1)
        scene.update(behaviour.get("scene", {}))
        summary = {"frame": frame, "timeline": options["--timeline"], "mode": mode, **behaviour.get("summary", {})}
        Path(options["--output"]).write_text(json.dumps(behaviour.get("result", {"scene": scene, "summary": summary})))
        return ""
    monkeypatch.setattr(server, "run_node", run_node)
    return calls, behaviour


def test_pose_continuation_is_an_independent_scene_with_its_origin(workspace, capture):
    calls, _ = capture
    source, neighbour = create("origem"), create("vizinha")
    result = call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=10)
    assert result["scene_id"] != source["scene_id"] and result["scene_id"] in scenes()
    origin = {"kind": "continuation", "scene_id": source["scene_id"], "revision": source["revision"],
              "frame": 10, "timeline": "video", "mode": "pose"}
    origin["initial_revision"] = result["revision"]
    assert result["origin"] == origin and result["summary"]["frame"] == 10
    assert result["title"] == "origem (continuação do quadro 10)"
    assert {key: calls[-1][key] for key in ("--frame", "--timeline", "--mode")} == {
        "--frame": "10", "--timeline": "video", "--mode": "pose"}
    spec = server.get_low_poly_scene(result["scene_id"], result["revision"])["scene"]
    assert spec["objects"][0]["location"] == [9, 9, 0] and spec["animation"]["frames"] == 120
    assert [item["scene_id"] for item in result["catalog"]["scenes"]] == [
        source["scene_id"], result["scene_id"], neighbour["scene_id"]], "the continuation follows its source"
    assert catalog_file()["origins"] == {result["scene_id"]: origin}
    assert server.latest_revision("default", source["scene_id"]).name == source["revision"], "the source never changes"


def test_motion_keeps_the_frames_after_the_chosen_one_and_never_the_last(workspace, capture):
    calls, _ = capture
    source = create("origem")
    ids = dict(scene_id=source["scene_id"], base_revision=source["revision"])
    moving = call("continue_low_poly_scene", **ids, frame=100, mode="motion")
    assert server.get_low_poly_scene(moving["scene_id"], moving["revision"])["scene"]["animation"]["frames"] == 21
    with pytest.raises(Exception, match="pelo menos um quadro depois"):
        call("continue_low_poly_scene", **ids, frame=120, mode="motion")
    with pytest.raises(Exception, match="do vídeo entre 1 e 120"):
        call("continue_low_poly_scene", **ids, frame=121)
    assert len(calls) == 1, "out-of-range frames never reach the capture"

    # A slow window stretches the scene's own clock, not its screen frames: both timelines end at animation.frames.
    slow = create("lenta", animation={"frames": 120, "fps": 24, "speed_windows": [{"start": 0, "end": 5, "rate": 0.5}]})
    ids = dict(scene_id=slow["scene_id"], base_revision=slow["revision"], timeline="scene")
    with pytest.raises(Exception, match="da cena entre 1 e 120"):
        call("continue_low_poly_scene", **ids, frame=121)
    with pytest.raises(Exception, match="pelo menos um quadro depois"):
        call("continue_low_poly_scene", **ids, frame=120, mode="motion")
    assert len(calls) == 1
    last = call("continue_low_poly_scene", **ids, frame=120)
    assert (calls[-1]["--timeline"], last["origin"]["timeline"], last["origin"]["frame"]) == ("scene", "scene", 120)


def test_the_capture_sees_the_frozen_poses_the_viewer_draws(tmp_path, monkeypatch, capture):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    calls, _ = capture
    source = create("queda", preset="studio", physics_drop="caixa",
                    objects=[dict(id="caixa", kind="cube", color="#c08040", location=[0, 0, 2])])
    revision = server.revision_path("default", source["scene_id"], source["revision"])
    impacts = tmp_path / "impact-poses.json"
    impacts.write_text(json.dumps({"engine": "teste", "hz": 240, "tracks": {}}))
    original = server.revision_impacts_path
    monkeypatch.setattr(server, "revision_impacts_path",
                        lambda path, **kwargs: impacts if path == revision else original(path, **kwargs))
    call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=5)
    seen = calls[-1]["spec"]
    assert seen["physics_poses"] == json.loads((revision / "physics-poses.json").read_text())
    assert seen["impact_poses"] == {"engine": "teste", "hz": 240, "tracks": {}}


@pytest.mark.parametrize(("behaviour", "options", "message"), [
    ({"scene": {"width": 640}}, {}, "mudou largura"),
    ({"scene": {"animation": {"frames": 60, "fps": 24}}}, {}, "pose deve conservar 120 quadros; a captura trouxe 60"),
    ({"scene": {"animation": {"frames": 5, "fps": 24}}}, {"mode": "motion"}, "movimento deve conservar 111 quadros"),
    ({"summary": {"frame": 11}}, {}, "resumo indica frame 11"),
    ({"scene": {"inesperado": 1}}, {}, "não passa na validação"),
    ({"result": {"scene": {}}}, {}, "objeto com scene e summary"),
    ({"silent": True}, {}, "ausente ou ilegível"),
    ({"fail": "Quadro 10 sem pose registrada."}, {}, "não pôde ser capturada: Quadro 10 sem pose registrada."),
])
def test_incompatible_captures_publish_nothing(tmp_path, monkeypatch, capture, behaviour, options, message):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    _, configured = capture
    source = create("origem")
    configured.update(behaviour)
    with pytest.raises(Exception, match=message):
        call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=10,
             **options)
    assert scenes() == {source["scene_id"]}
    assert not server.workspace_path("default", scene_catalog.FILE).exists(), "the catalog records nothing"


def test_a_repeated_request_returns_the_scene_it_already_created(workspace, capture):
    calls, _ = capture
    source = create("origem")
    ids = dict(scene_id=source["scene_id"], base_revision=source["revision"], frame=10, copy_request=REQUEST)
    first = call("continue_low_poly_scene", **ids, title="Plano 2")
    again = call("continue_low_poly_scene", **ids, title="Plano 2")
    assert (again["already"], again["scene_id"], again["revision"]) == (True, first["scene_id"], first["revision"])
    assert again["title"] == first["title"] == "Plano 2" and again["origin"] == first["origin"]
    assert len(calls) == 1 and len(scenes()) == 2
    assert catalog_file()["copy_requests"] == {first["scene_id"]: REQUEST}
    with pytest.raises(Exception, match="quebras de linha"):
        call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=10,
             title="duas\nlinhas")
    with pytest.raises(Exception, match="Revisão não encontrada"):
        call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision="0123456789ab", frame=10)


def test_the_real_capture_continues_the_mounted_video(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    source = create("montada", animation={"frames": 48, "fps": 24, "editorial_reverse": {"start_frame": 5, "end_frame": 21}},
                    objects=[dict(id="peca", kind="cube", color="#aaaaaa", location=[0, 0, 0],
                                  keyframes=[dict(frame=48, location=[4, 0, 0])])])
    result = call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=6,
                  mode="motion")
    assert (result["summary"]["scene_frame"], result["summary"]["frames"]) == (20, 43), "video frame 6 shows scene 20"
    spec = server.get_low_poly_scene(result["scene_id"], result["revision"])["scene"]
    assert spec["animation"]["frames"] == 43 and "editorial_reverse" not in spec["animation"]
    assert catalog_file()["origins"][result["scene_id"]]["mode"] == "motion"


def test_the_real_capture_refuses_what_it_cannot_preserve(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    source = create("ator", objects=[dict(id="ator", kind="actor", location=[0, 0, 0],
                                          actor={"model": "universal_female", "color": "#ffad72"})])
    with pytest.raises(Exception, match="não pôde ser capturada: A continuação ainda não preserva .*Use Duplicar"):
        call("continue_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"], frame=10)
    assert scenes() == {source["scene_id"]}


def test_simultaneous_continuations_publish_once(workspace, capture):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    source = create("origem")
    start = Barrier(2)

    def submit():
        start.wait(timeout=5)
        return scene_continuity.continue_scene(server, "default", source["scene_id"],
                                               source["revision"], 10, copy_request=REQUEST)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: submit(), range(2)))
    assert len({r["scene_id"] for r in results}) == 1
    assert sum(bool(r.get("already")) for r in results) == 1
    assert len(capture[0]) == 1 and len(scenes()) == 2
