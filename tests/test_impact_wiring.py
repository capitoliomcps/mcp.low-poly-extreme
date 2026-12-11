"""Real car x cone impacts: when the backend asks for them, where they are saved and which builds receive them."""

import asyncio
import copy
import hashlib
import json
from pathlib import Path
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
from scene_spec import DepthSettings, SceneChanges, SceneSpec  # noqa: E402

EVENT = (24, [6, 0.3, 0], 0)  # screen frame, location, rotation_z: puts the cone in the car's lane


def studio(**extra) -> dict:
    data = {
        "name": "impact-wiring", "preset": "studio", "insertion_appearance": "clay", "animation": {"frames": 96, "fps": 24},
        "camera": {"location": [6, -12, 6], "target": [4, 0, 1]},
        "objects": [
            {"id": "carro", "kind": "car", "variant": "sedan", "location": [0, 0, 0]},
            {"id": "cone", "kind": "cone", "location": [6, 1, 0]},
            {"id": "piso", "kind": "ground"},
        ],
        "ground_paths": {"carro": {"keyframes": [{"frame": 1, "position": [0, 0]}, {"frame": 60, "position": [12, 0]}]}},
    }
    data.update(extra)
    return data


def spec_of(data: dict) -> SceneSpec:
    return SceneSpec.model_validate(data)


@pytest.fixture(params=[False, True], ids=["legado", "compacto"])
def workspace(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(request.param)))
    return tmp_path / "workspace"


@pytest.fixture
def spy(monkeypatch):
    """Record every Node call with the content of the files it was handed, then run it for real (or stop it)."""

    class Spy:
        calls: list = []
        stop: str | None = None
        fake: dict = {}

    spy = Spy()
    spy.calls = []
    original = server.node_script

    def wrapper(script, *arguments, timeout):
        files = {}
        for flag in ("--impacts", "--spec", "--physics"):
            if flag in arguments:
                file = Path(arguments[arguments.index(flag) + 1])
                files[flag] = file.read_bytes() if file.is_file() else None
        spy.calls.append({"script": script, "args": list(arguments), "files": files})
        if spy.stop == script:
            raise RuntimeError("stop")
        if script in spy.fake:
            return spy.fake[script](list(arguments))
        return original(script, *arguments, timeout=timeout)

    monkeypatch.setattr(server, "node_script", wrapper)
    return spy


def create(data: dict | None = None) -> dict:
    return asyncio.run(server.create_low_poly_scene(spec_of(data or studio())))


def pin(first: dict, base: str | None = None, event=EVENT) -> dict:
    return asyncio.run(server.apply_low_poly_pose_event("default", first["scene_id"], base or first["revision"], "cone", event[0], event[1], event[2]))


def rehearse(first: dict, base: str | None = None, event=EVENT) -> dict:
    return asyncio.run(server.rehearse_low_poly_pose_event("default", first["scene_id"], base or first["revision"], "cone", event[0], event[1], event[2]))


def head(first: dict) -> Path:
    return server.latest_revision("default", first["scene_id"])


def tree(root: Path) -> dict[str, int]:
    return {str(path.relative_to(root)): path.stat().st_size for path in sorted(root.rglob("*")) if path.is_file()}


GOOD = {"schema": 1, "engine": "x", "hz": 240, "tracks": {"cone": [{"at": 24, "hz": 240, "poses": [[1, 0, 0, 0, 0, 0, 1], [1, 0.1, 0, 0, 0, 0, 1]]}]}}


# ------------------------------------------------------------------ the rule
def test_the_pairing_is_a_studio_scene_with_an_edited_cone_and_a_driven_car():
    events = {"cone": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]}
    assert server.impact_pair(spec_of(studio(pose_events=events)))
    assert not server.impact_pair(spec_of(studio()))  # no event on the cone: nothing moves it
    assert not server.impact_pair(spec_of(studio(pose_events=events, preset="urban_street")))
    data = studio(pose_events=events, ground_paths={})
    assert not server.impact_pair(spec_of(data))  # a parked car is not driven
    data["objects"][0]["keyframes"] = [{"frame": 30, "location": [8, 0, 0]}]
    assert server.impact_pair(spec_of(data))  # a car that travels between keyframes is
    data["objects"][0]["keyframes"] = [{"frame": 30, "location": [0, 0, 0], "rotation_z": 90}]
    assert not server.impact_pair(spec_of(data))  # turning on the spot is not driving
    bus = studio(pose_events=events)
    bus["objects"][0].update(kind="bus", variant=None)
    bus["objects"][0].pop("variant")
    assert not server.impact_pair(spec_of(bus))


@pytest.mark.parametrize("kind,expected", [("cone", True), ("cube", True), ("sphere", True), ("cylinder", True),
                                            ("tree", False), ("rock", False), ("pillar", False), ("house", False)])
def test_only_the_basic_solids_are_knocked_about(kind, expected):
    data = studio(pose_events={"peca": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]})
    data["objects"][1] = {"id": "peca", "kind": kind, "location": [6, 1, 0]}
    spec = spec_of(data)
    assert server.impact_pair(spec) is expected and (server.impact_bodies(spec) == {"peca"}) is expected
    track = {"cone": [{"at": 24, "hz": 240, "poses": [[1, 0, 0, 0, 0, 0, 1]]}]}
    result = {**GOOD, "tracks": {"peca": track["cone"]}}
    if expected:
        assert server.validated_impacts(result, spec) == result
    else:
        with pytest.raises(ValueError, match="simulação de impactos"):
            server.validated_impacts(result, spec)


def test_nothing_is_simulated_until_the_script_is_installed(monkeypatch):
    spec = spec_of(studio(pose_events={"cone": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]}))
    assert server.impacts_apply(spec) is server.impacts_installed()
    monkeypatch.setattr(server, "impacts_installed", lambda: False)
    assert not server.impacts_apply(spec) and server.simulate_impacts(spec.model_dump(mode="json")) is None


@pytest.mark.parametrize("change,ok", [
    ({}, True), ({"schema": 2}, False), ({"hz": 120}, False), ({"engine": 3}, False), ({"tracks": []}, False),
    ({"tracks": {"outro": GOOD["tracks"]["cone"]}}, False), ({"tracks": {"cone": {}}}, False),
    ({"tracks": {"cone": [{"at": "x", "hz": 240, "poses": [[1, 0, 0, 0, 0, 0, 1]]}]}}, False),
    ({"tracks": {"cone": [{"at": 24, "hz": 120, "poses": [[1, 0, 0, 0, 0, 0, 1]]}]}}, False),
    ({"tracks": {"cone": [{"at": 24, "hz": 240, "poses": []}]}}, False),
    ({"tracks": {"cone": [{"at": 24, "hz": 240, "poses": [[1, 0, 0, 0, 0, 1]]}]}}, False),
    ({"tracks": {"cone": [{"at": 24, "hz": 240, "poses": [[float("nan"), 0, 0, 0, 0, 0, 1]]}]}}, False),
    ({"tracks": {"cone": [{"at": 24, "hz": 240, "poses": [[1, 0, 0, 0, 0, 0, 2]]}]}}, False),  # not a unit quaternion
])
def test_the_simulation_result_is_checked_against_the_contract(change, ok):
    spec = spec_of(studio(pose_events={"cone": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]}))
    data = {**copy.deepcopy(GOOD), **change}
    if ok:
        assert server.validated_impacts(data, spec) == data
    else:
        with pytest.raises(ValueError, match="simulação de impactos"):
            server.validated_impacts(data, spec)


def test_a_result_past_the_payload_limit_is_refused(monkeypatch):
    monkeypatch.setattr(server, "IMPACT_MAX_POSES", 3)
    spec = spec_of(studio(pose_events={"cone": [{"at": 24, "location": [6, 0.3, 0], "rotation_z": 0}]}))
    big = copy.deepcopy(GOOD)
    big["tracks"]["cone"][0]["poses"] *= 2
    with pytest.raises(ValueError, match="passou de 3 poses"):
        server.validated_impacts(big, spec)


# --------------------------------------------------------- the saved revision
def test_the_sidecar_is_a_core_file_of_the_revision_with_its_hash_on_record(workspace):
    first = create()
    assert not (head(first) / "impact-poses.json").exists() and "impacts" not in server.read_json(head(first) / "revision.json")
    state = pin(first)
    path = head(first)
    sidecar = server.revision_bytes(path / "impact-poses.json")
    data = json.loads(sidecar)
    assert data["schema"] == 1 and data["hz"] == 240 and set(data["tracks"]) == {"cone"} and data["tracks"]["cone"]
    assert server.read_json(path / "revision.json")["impacts"] == {
        "engine": data["engine"], "hz": 240, "poses_sha256": hashlib.sha256(sidecar).hexdigest()}
    assert server.revision_impacts_path(path) == path / "impact-poses.json"
    store = server.history("default")
    if store is None:  # a legacy folder lists its files; a compact revision lists only URIs, as it does for the drop poses
        assert server.describe_revision(path)["artifacts"]["impact_poses"]
    if store is not None:  # compact: the file is part of the revision's immutable core, not a derived artifact
        entry = store.get("default", first["scene_id"], state["revision"]).files["impact-poses.json"]
        assert entry.kind == "core" and entry.sha256 == hashlib.sha256(sidecar).hexdigest()
        assert store.verify("default", first["scene_id"], deep=True).ok
    assert "impact_poses" not in server.read_json(path / "scene.json")  # the canonical spec never carries the poses


def test_a_revision_without_the_pairing_has_no_sidecar_and_removing_the_event_drops_it(workspace):
    first = create()
    state = pin(first)
    cleared = asyncio.run(server.revise_low_poly_scene(first["scene_id"], state["revision"], changes=SceneChanges(pose_events={})))
    path = head(first)
    assert path.name == cleared["revision"] and "impacts" not in server.read_json(path / "revision.json")
    assert not server.revision_file_exists(path / "impact-poses.json") and server.revision_impacts_path(path) is None


def test_a_tampered_sidecar_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    first = create()
    pin(first)
    path = head(first)
    (path / "impact-poses.json").write_text(json.dumps({**json.loads((path / "impact-poses.json").read_text()), "engine": "outro"}))
    with pytest.raises(ValueError, match="ausentes ou foram alteradas"):
        server.revision_impacts_path(path)
    (path / "impact-poses.json").unlink()
    with pytest.raises(ValueError, match="ausentes ou foram alteradas"):
        server.revision_impacts_path(path)


def test_the_monitor_scene_gets_the_baked_poses_after_validation_and_polls_stay_lean(workspace):
    first = create()
    plain = server.director_state("default", first["scene_id"])
    assert "impact_poses" not in plain["scene"]
    state = pin(first)
    sidecar = json.loads(server.revision_bytes(head(first) / "impact-poses.json"))
    assert state["scene"]["impact_poses"] == sidecar
    assert {key: value for key, value in state["scene"].items() if key != "impact_poses"} == server.get_low_poly_scene(
        first["scene_id"], state["revision"])["scene"]
    quiet = server.director_state("default", first["scene_id"], after_revision=state["revision"])
    assert "scene" not in quiet and quiet["revision"] == state["revision"]
    assert "impact_poses" not in server.get_low_poly_scene(first["scene_id"], state["revision"])["scene"]


# ------------------------------------------------------------------ rehearse
def test_the_rehearsal_carries_the_impacts_the_publication_will_bake(workspace):
    first = create()
    files = tree(workspace)
    draft = rehearse(first)
    assert set(draft) == {"scene", "at", "contacts", "impact_poses"}
    assert "impact_poses" not in draft["scene"] and set(draft["impact_poses"]["tracks"]) == {"cone"}
    assert rehearse(first) == draft  # deterministic
    assert tree(workspace) == files and server.latest_revision("default", first["scene_id"]).name == first["revision"]
    pin(first)
    path = head(first)
    assert json.loads(server.revision_bytes(path / "impact-poses.json")) == draft["impact_poses"]  # draft == baked, bit for bit
    assert draft["contacts"] == server.contact_report(path, 0)  # same words, same parser, with the same impacts
    assert {key: value for key, value in draft["scene"].items() if key != "impact_poses"} == server.get_low_poly_scene(
        first["scene_id"], path.name)["scene"]


def test_a_rehearsal_without_impacts_keeps_the_three_key_payload(workspace):
    first = create(studio(preset="urban_street"))
    draft = rehearse(first)
    assert set(draft) == {"scene", "at", "contacts"} and "impact_poses" not in draft["scene"]


def test_the_rehearsal_hands_the_same_impacts_to_the_contact_check(workspace, spy):
    first = create()
    spy.calls.clear()
    draft = rehearse(first)
    check = next(call for call in spy.calls if call["script"] == "check-contacts.mjs")
    assert json.loads(check["files"]["--impacts"]) == draft["impact_poses"]


# ----------------------------------------------- previews, depth and contacts
def baked_revision(first: dict) -> Path:
    pin(first)
    return head(first)


def test_rebuilds_prefer_the_baked_poses_and_the_contact_check_gets_them_too(workspace, spy):
    first = create()
    path = baked_revision(first)
    baked = server.revision_bytes(path / "impact-poses.json")
    scene = spec_of(server.read_json(path / "scene.json"))
    spy.calls.clear()
    spy.stop = "build-preview.mjs"
    with pytest.raises(RuntimeError, match="stop"):
        server.render_chat_revision(path, scene, "color", 1)
    build = spy.calls[-1]
    assert build["files"]["--impacts"] == baked and "--no-impacts" not in build["args"]
    with pytest.raises(RuntimeError, match="stop"):
        server.render_depth_revision(path, scene, DepthSettings(), False, 1)
    assert spy.calls[-1]["files"]["--impacts"] == baked
    spy.stop = None
    spy.calls.clear()
    server.contact_report(path, 0)
    assert spy.calls[-1]["script"] == "check-contacts.mjs" and spy.calls[-1]["files"]["--impacts"] == baked


def test_an_old_revision_without_a_sidecar_is_rebuilt_without_impacts(tmp_path, monkeypatch, spy):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path / "workspace"))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    first = create()
    pin(first)
    path = head(first)
    (path / "impact-poses.json").unlink()  # a revision published before the impacts existed
    meta = server.read_json(path / "revision.json")
    meta.pop("impacts")
    server.write_json(path / "revision.json", meta)
    scene = spec_of(server.read_json(path / "scene.json"))
    spy.calls.clear()
    spy.stop = "build-preview.mjs"
    for render in (lambda: server.render_chat_revision(path, scene, "color", 1),
                   lambda: server.render_depth_revision(path, scene, DepthSettings(), False, 1)):
        with pytest.raises(RuntimeError, match="stop"):
            render()
        call = spy.calls[-1]
        assert "--no-impacts" in call["args"] and "--impacts" not in call["args"]  # a frozen revision must not be recomputed


def test_the_no_impacts_flag_is_sent_only_where_a_rebuild_could_simulate(workspace, spy):
    first = create(studio(preset="urban_street"))
    scene = spec_of(server.read_json(head(first) / "scene.json"))
    spy.stop = "build-preview.mjs"
    with pytest.raises(RuntimeError, match="stop"):
        server.render_chat_revision(head(first), scene, "color", 1)
    assert not {"--no-impacts", "--impacts"} & set(spy.calls[-1]["args"])  # builds that never touch impacts are unchanged


def test_the_preview_cache_key_changes_only_for_revisions_that_have_impacts(workspace, spy):
    first = create(studio(preset="urban_street"))
    plain = head(first)
    plain_scene = spec_of(server.read_json(plain / "scene.json"))

    def fake_build(arguments):
        (Path(arguments[arguments.index("--out") + 1]) / "scene.html").write_text("<html></html>")
        return ""

    def fake_render(arguments):
        (Path(arguments[arguments.index("--out") + 1])).mkdir(parents=True, exist_ok=True)
        (Path(arguments[arguments.index("--out") + 1]) / "preview.png").write_bytes(b"\x89PNG fake")
        return ""

    spy.fake = {"build-preview.mjs": fake_build, "render.mjs": fake_render}
    target = server.render_chat_revision(plain, plain_scene, "color", 1)
    assert "impacts" not in server.read_json(target / "config.json")  # the existing cache keys keep their meaning
    studio_first = create()
    spy.fake = {}
    path = baked_revision(studio_first)
    spy.fake = {"build-preview.mjs": fake_build, "render.mjs": fake_render}
    baked_target = server.render_chat_revision(path, spec_of(server.read_json(path / "scene.json")), "color", 1)
    config = server.read_json(baked_target / "config.json")
    assert config["impacts"] == hashlib.sha256(server.revision_bytes(path / "impact-poses.json")).hexdigest()
    assert baked_target.name != target.name


# --------------------------------------------------------------- the prompt
def test_impact_lines_are_ordered_named_and_skip_a_body_that_was_not_hit():
    tracks = {"cone": [{"at": 24, "hz": 240, "poses": [], "impact_at": 31.5, "car_id": "carro-azul"}],
              "caixa": [{"at": 10, "hz": 240, "poses": [], "impact_at": 20}, {"at": 40, "hz": 240, "poses": []}],
              "bola": [{"at": 12, "hz": 240, "poses": []}]}
    assert server.impact_lines(tracks) == [
        "- Impacto simulado · quadro-fonte 20 · carro → caixa",  # no car_id on the track: a plain "carro"
        "- Impacto simulado · quadro-fonte 31.5 · carro-azul → cone"]
    assert server.impact_lines({}) == []


def test_the_prompt_tells_the_generative_model_about_the_baked_impacts(workspace):
    first = create()
    plain = server.prompt_for_revision("default", first["scene_id"], first["revision"])[1]
    assert "IMPACTOS SIMULADOS" not in plain and "Impacto simulado" not in plain
    state = pin(first)
    path = head(first)
    tracks = json.loads(server.revision_bytes(path / "impact-poses.json"))["tracks"]
    segment = tracks["cone"][0]
    assert segment.get("impact_at") is not None  # the car really hits the cone in this scene
    text = server.prompt_for_revision("default", first["scene_id"], state["revision"])[1]
    expected = f"- Impacto simulado · quadro-fonte {segment['impact_at']:g} · {segment.get('car_id') or 'carro'} → cone"
    assert expected in text and text.count("Impacto simulado") == 1
    assert text.index("MUDANÇAS DE ESTADO") < text.index("IMPACTOS SIMULADOS")  # the edit first, then what it caused
    assert "Quadro-fonte 24 · cone" in text  # the pose event itself is still described


def test_a_revision_without_a_sidecar_has_the_same_prompt_as_before(workspace):
    first = create(studio(preset="urban_street"))
    state = pin(first)
    text = server.prompt_for_revision("default", first["scene_id"], state["revision"])[1]
    assert "IMPACTOS SIMULADOS" not in text and "Quadro-fonte 24 · cone" in text
