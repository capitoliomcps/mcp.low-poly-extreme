"""Native UAL defaults apply at authoring time, independently of saved scenes."""
import asyncio
import base64
import json
from pathlib import Path

import pytest
import server
from appearance import prepare_insertions
from scene_spec import SceneObject, SceneSpec, ObjectChanges

ROOT = Path(__file__).resolve().parents[1]


def test_default_for_all_actor_roles():
    scene = SceneSpec(name="elenco", preset="studio", objects=[
        {"id": "old", "kind": "actor"}, {"id": "new", "kind": "actor"},
        {"id": "run", "kind": "actor", "actor": {"gait": "run"}},
        {"id": "explicit", "kind": "actor", "actor": {"model": "male"}},
        {"id": "seat", "kind": "actor", "actor": {"pose": "seated"}},
        {"id": "legacy", "kind": "actor", "actor": {"model": "universal_female"}},
    ])
    saved = scene.model_dump_json()
    updated, _ = prepare_insertions(scene, {"old"})
    assert scene.model_dump_json() == saved
    assert [o.actor and o.actor.model for o in updated.objects] == [
        "universal_pro", "universal_pro", "universal_pro", "male", "universal_pro", "universal_female"]
    assert updated.objects[2].actor.gait == "run"
    assert SceneSpec.model_validate_json(updated.model_dump_json()) == updated


def test_physics_accepts_native_and_legacy_profiles():
    data = json.loads((ROOT / "examples/contato-palmas.json").read_text())
    del data["objects"][0]["actor"]["model"]
    original = SceneSpec.model_validate(data)
    assert prepare_insertions(original, set())[0].objects[0].actor.model == "universal_pro"
    data["objects"][0]["actor"]["model"] = "universal_pro"
    assert SceneSpec.model_validate(data).objects[0].actor.model == "universal_pro"


def test_ual_can_ride_and_sit_but_cannot_mix_mounts_and_free_clips():
    assert SceneObject(id="moto", kind="motorcycle", rider={}).rider.model == "universal_pro"
    assert SceneObject(id="ator", kind="actor", actor={"pose":"seated"}).actor.model == "universal_pro"
    with pytest.raises(ValueError, match="motocicleta"):
        SceneObject(id="moto", kind="motorcycle", rider={"motion":"Idle_Loop"})
    with pytest.raises(ValueError, match="pose dirigida"):
        SceneObject(id="ator", kind="actor", actor={"pose":"seated", "motion":"Idle_Loop"})
    with pytest.raises(ValueError, match="Movimento"):
        SceneObject(id="ator", kind="actor", actor={"model": "universal_pro", "motion": "Missing"})


def test_director_delivers_only_named_assets():
    for name, filename in [("mannequin", "universal-mannequin.glb"),
                           ("female", "universal-mannequin-female.glb"), ("motions", "universal-animation-1.glb")]:
        result = server.get_low_poly_universal_asset(name)
        assert len(result.model_dump_json()) < 10 * 1024 * 1024
        assert base64.b64decode(result.structured_content["data_base64"]) == (ROOT / "web/assets" / filename).read_bytes()
    with pytest.raises(KeyError):
        server.get_low_poly_universal_asset("../scene_spec.py")


def test_clip_edits_keep_native_model_and_color(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")

    def build(script, *args, timeout):
        Path(args[args.index("--out") + 1], "scene.html").touch()

    monkeypatch.setattr(server, "run_node", build)
    scene = SceneSpec(name="ensaio", preset="studio", insertion_appearance="color",
                      objects=[{"id": "ator", "kind": "actor", "actor": {"color": "#ffbb66"}}])
    first = asyncio.run(server.create_low_poly_scene(scene))
    edit = ObjectChanges(id="ator", actor={"motion": "Jump_Land"})
    second = asyncio.run(server.revise_low_poly_scene(first["scene_id"], first["revision"], upsert_objects=[edit]))
    state = server.director_state("default", second["scene_id"])
    actor = state["scene"]["objects"][0]["actor"]
    assert (actor["model"], actor["color"], actor["motion"]) == ("universal_pro", "#ffbb66", "Jump_Land")


def test_female_mannequin_available_for_new_and_saved_roles():
    assert "universal_female" in server.list_low_poly_character_motions()["model_ids"]
    scene = SceneSpec.model_validate(server.get_low_poly_example("manequim-feminino"))
    assert scene.objects[0].actor.model == "universal_female"
    for model in ("female", "universal_female"):
        assert SceneObject(id="moto", kind="motorcycle", rider={"model":model}).rider.model == model
        assert SceneObject(id="atriz", kind="actor", actor={"model":model}).actor.model == model


def test_finish_edits_preserve_actor_and_rider_and_accept_explicit_null(tmp_path, monkeypatch):
    from test_cinematic_timeline import call

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    identity = dict(model="universal_female", color="#ffddee")
    finish = dict(joint_color="#556677", smooth=True, roughness=.46, metalness=.1)
    scene = dict(name="dupla", insertion_appearance="color", objects=[
        dict(id="ana", kind="actor", actor=dict(**identity, motion="Jump_Land", finish=finish)),
        dict(id="moto", kind="motorcycle", rider=identity, location=[3, 0, 0]),
    ])
    saved = call("create_low_poly_scene", scene=scene)

    def roles(revision):
        objects = call("get_low_poly_scene", scene_id=saved["scene_id"], revision=revision)["scene"]["objects"]
        return objects[0]["actor"], objects[1]["rider"]

    def update(base, actor, rider):
        result = call("revise_low_poly_scene", scene_id=saved["scene_id"], base_revision=base,
                      upsert_objects=[dict(id="ana", actor=actor), dict(id="moto", rider=rider)])
        return result["revision"]

    old = saved["revision"]
    actor, rider = roles(old)
    second = update(old, dict(finish=None), dict(finish=finish))
    plain = {key: value for key, value in actor.items() if key != "finish"}
    assert roles(second) == (plain, dict(rider, finish=finish))
    third = update(second, dict(finish=finish), dict(finish=None))
    assert roles(third) == (actor, rider)
    fourth = update(third, dict(finish=dict(joint_color="#441122")), dict(color="#335577"))
    assert roles(fourth) == (dict(actor, finish=dict(finish, joint_color="#441122")), dict(rider, color="#335577"))
    fifth = update(fourth, dict(motion=None), dict(finish=None))
    after_actor, after_rider = roles(fifth)
    assert "motion" not in after_actor and after_actor["finish"]["joint_color"] == "#441122"
    assert after_rider == dict(rider, color="#335577")
    assert roles(old) == (actor, rider)
