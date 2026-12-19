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
                                          actor={"model": "universal_female", "color": "#ffad72", "motion": "Jump_Land"})])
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


def test_resume_flight_at_last_frame(workspace):
    src = create("queda", animation=dict(frames=25, fps=24), width=320,height=180,
                 objects=[dict(id="bola",kind="sphere",location=[0,0,12])],
                 flight=dict(object_id="bola",velocity=[2,0,0],drag_per_meter=0))
    args = dict(scene_id=src["scene_id"],base_revision=src["revision"],frame=25,mode="flight")
    with pytest.raises(Exception,match="Inclua"):
        call("continue_low_poly_scene",**args,object_ids=[])
    result = call("continue_low_poly_scene",**args)
    path = server.revision_path("default",result["scene_id"],result["revision"])
    scene = SceneSpec.model_validate(server.read_json(path/"scene.json"))
    assert scene.flight.velocity == pytest.approx([2,0,-9.81])
    assert scene.objects[0].location == pytest.approx([2,0,7.095])
    assert scene.animation.frames == 25
    assert call("audit_low_poly_continuity",scene_id=result["scene_id"])["unchanged"]


def test_controlled_flight_chain(workspace):
    example = Path(__file__).parents[1] / "examples/extreme-voo-controlado.json"
    src = asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate_json(example.read_text())))
    for frame, phase in [(9, "runway"), (33, "airborne"), (41, "rollout"), (30, "stopped")]:
        src = call("continue_low_poly_scene", scene_id=src["scene_id"], base_revision=src["revision"],
                   frame=frame, mode="flight")
        path = server.revision_path("default", src["scene_id"], src["revision"])
        scene = SceneSpec.model_validate(server.read_json(path / "scene.json"))
        assert scene.flight.resume.phase == phase
        assert call("audit_low_poly_continuity", scene_id=src["scene_id"])["unchanged"]


def test_controlled_resume_rejects_inconsistent_ground_state():
    example = Path(__file__).parents[1] / "examples/extreme-voo-controlado.json"
    data = json.loads(example.read_text())
    flight = data["flight"]
    flight["resume"] = dict(phase="stopped", pitch=0, bank=0, command_time=3)
    flight["velocity"] = [2, 0, 0]
    with pytest.raises(ValueError, match="repouso"):
        SceneSpec.model_validate(data)
    flight["resume"]["phase"] = "rollout"
    flight["velocity"] = [2, 0, 1]
    with pytest.raises(ValueError, match="vertical"):
        SceneSpec.model_validate(data)


def test_resume_vehicle_at_last_frame(workspace):
    example = Path(__file__).parents[1] / "examples/fio-de-ariadne.json"
    src = asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate_json(example.read_text())))
    args = dict(scene_id=src["scene_id"], base_revision=src["revision"], mode="vehicles")
    with pytest.raises(Exception, match="após o impacto"):
        call("continue_low_poly_scene", **args, frame=2)
    with pytest.raises(Exception, match="Inclua"):
        call("continue_low_poly_scene", **args, frame=97, object_ids=[])
    result = call("continue_low_poly_scene", **args, frame=97, object_ids=["azul"])
    path = server.revision_path("default", result["scene_id"], result["revision"])
    data = server.read_json(path / "scene.json")
    assert result["summary"]["contact_history"] == "replayed"
    assert set(data["vehicle_resume"]) == {"azul"}
    assert data["vehicle_resume"]["azul"]["velocity"][0] < 0
    tracks = server.read_json(path / "impact-poses.json")["vehicle_tracks"]
    assert set(tracks) == {"azul"} and tracks["azul"]["at"] == 1
    poses = tracks["azul"]["poses"]
    assert poses[-1][0] < poses[0][0] - .5
    assert call("audit_low_poly_continuity", scene_id=result["scene_id"])["unchanged"]
    data["vehicle_impact_response"] = False
    with pytest.raises(ValueError, match="reação ligada"):
        SceneSpec.model_validate(data)


def test_box_continues_without_second_contact(workspace):
    src = create("caixa", width=320, height=180, animation=dict(frames=97, fps=24),
                 vehicle_impact_response=True, objects=[
                     dict(id="azul", kind="car", variant="sedan", location=[-12,0,0],
                          keyframes=[dict(frame=97, location=[12,0,0])]),
                     dict(id="caixa", kind="cube")],
                 pose_events=dict(caixa=[dict(at=1,location=[0,0,0])]))
    args = dict(scene_id=src["scene_id"], base_revision=src["revision"], mode="vehicles", frame=40)
    result = call("continue_low_poly_scene", **args)
    assert result["summary"]["contact_history"] == "replayed"
    def load(revision):
        path = server.revision_path("default",revision["scene_id"],revision["revision"])
        return server.read_json(path/"impact-poses.json")["tracks"]["caixa"][0]
    ref, resumed = load(src), load(result)
    assert resumed["poses"][:200] == ref["poses"][390:590]
    assert "impact_at" not in resumed
    changed = call("revise_low_poly_scene",scene_id=result["scene_id"],base_revision=result["revision"],
                   changes={"camera":{"location":[0,-10,3],"target":[0,0,0]}})
    assert load(changed) == resumed
    partial = call("continue_low_poly_scene", **args, object_ids=["azul"])
    assert partial["summary"]["contact_history"] == "replayed"
    folder = server.revision_path("default",partial["scene_id"],partial["revision"])
    impacts = server.read_json(folder/"impact-poses.json")
    assert impacts["tracks"] == {}
    assert set(impacts["vehicle_tracks"]) == {"azul"}


def directed_scene():
    scene = json.loads((Path(__file__).parent / "fixtures/ual-stop-24.json").read_text())
    scene["direction"] = dict(version="direction/1", performances=[dict(actor="atriz", root="trajectory")])
    return scene


def test_directed_continuation_reopens_filters_and_flattens(workspace):
    from choreography import directed_clock

    scene = directed_scene()
    scene["animation"].update(editorial_reverse=dict(start_frame=61, end_frame=90),
                              speed_windows=[dict(start=0, end=1, rate=.7)])
    scene["objects"].append(dict(id="ator", kind="actor", actor=dict(model="universal_pro")))
    scene["direction"]["performances"].append(dict(actor="ator", root="trajectory"))
    scene["ground_paths"] = dict(ator=dict(keyframes=[dict(frame=1, position=[0, 1]), dict(frame=192, position=[4, 1])]))
    scene["object_speed_windows"] = dict(atriz=[dict(start=6, end=7, rate=.5)], ator=[dict(start=1, end=2, rate=.5)])
    src = asyncio.run(server.create_low_poly_scene(SceneSpec.model_validate(scene)))

    def reopen(revision):
        return SceneSpec.model_validate(server.get_low_poly_scene(revision["scene_id"], revision["revision"])["scene"])

    before = reopen(src)
    ids = dict(scene_id=src["scene_id"], base_revision=src["revision"])
    first = call("continue_low_poly_scene", **ids, frame=67, mode="motion", object_ids=["atriz"])
    saved = reopen(first)
    assert saved.objects == before.objects[:1]
    assert saved.direction.performances == before.direction.performances[:1]
    assert not saved.ground_paths and set(saved.object_speed_windows) == {"atriz"}
    assert set(first["summary"]["initial_velocity_m_s"]) == {"atriz"}
    assert first["summary"]["scene_frame"] == 84
    for q in range(1, 127):
        assert directed_clock(saved, q, "atriz") == directed_clock(before, q + 66, "atriz")
    second = call("continue_low_poly_scene", scene_id=first["scene_id"], base_revision=first["revision"],
                  frame=5, timeline="scene", mode="pose")
    still = reopen(second)
    assert still.direction.continuation.frame == 71
    assert still.direction.continuation.animation == before.animation
    assert directed_clock(still, 126, "atriz") == directed_clock(before, 71, "atriz")
    empty = reopen(call("continue_low_poly_scene", **ids, frame=67, object_ids=[]))
    assert empty.direction is None and not empty.objects and not empty.ground_paths and not empty.object_speed_windows
    assert reopen(src) == before
    assert server.latest_revision("default", src["scene_id"]).name == src["revision"]


def test_directed_capture_rejects_stale_data_and_legacy_writers():
    from copy import deepcopy

    data = directed_scene()
    source = SceneSpec.model_validate(data)
    data["direction"]["continuation"] = dict(animation=data["animation"], mode="motion", timeline="video",
                                              frame=67, frames=126)
    data["animation"] = dict(frames=126, fps=24)

    def check(scene):
        return scene_continuity._validated(server, dict(scene=scene, summary={}), source, 67, "video", "motion")

    check(data)
    for change in (
        lambda s: s["direction"].pop("continuation"),
        lambda s: s["direction"]["continuation"].update(frame=66),
        lambda s: s["direction"]["continuation"].update(frame=68),
        lambda s: s["direction"]["continuation"].update(timeline="scene"),
        lambda s: s["direction"]["continuation"]["animation"].update(direction={}),
        lambda s: s["direction"]["continuation"]["animation"].update(fps=25),
        lambda s: s["objects"][0]["actor"].update(model="universal_pro"),
        lambda s: s["objects"][0]["keyframes"].pop(),
        lambda s: s["objects"][0].update(captured_walk=[[0, True]]),
        lambda s: s["animation"].update(speed_windows=[dict(start=0, end=1, rate=.5)]),
    ):
        stale = deepcopy(data)
        change(stale)
        with pytest.raises(server.Refusal, match="incompatível"):
            check(stale)


def test_original_direction_model_remains_an_accepted_input():
    from choreography_spec import Direction

    scene = directed_scene()
    scene["direction"] = Direction.model_validate(scene["direction"])
    saved = SceneSpec.model_validate(scene).model_dump(mode="json")
    assert saved["direction"] == directed_scene()["direction"]
