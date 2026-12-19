"""A gesture is replaceable only through an explicit, revision-bound operation."""
from copy import deepcopy
import json

import pytest

import server
import take_commit
import take_plan
import take_rehearsal
from choreography import prepare_choreography
from test_take_edits import PROJECT, alternatives, build_source, invoke, platform_scene
from test_take_rehearsal import finish
from take_spec import TakeRequest

REQUEST = "Agora ela recusa com a cabeça. Não mexa nele."


def replace_request(ref):
    no = platform_scene("no")
    event, = [e for e in no["choreography"]["plan"]["events"] if e["id"] == "resposta"]
    item, = [p for p in no["direction"]["performances"] if p.get("event") == "resposta"]
    rule, = [r for r in no["direction"]["coverage"] if r["event"] == "resposta"]
    return dict(basis=dict(kind="scene", scene_id=ref["scene_id"], base_revision=ref["revision"], expected_version=1),
                record=dict(request=REQUEST, scope="acting",
                            brief=dict(action="plan", intent="Trocar a resposta da viajante.",
                                       requirements=["Recusa com a cabeça.", "Não alterar o parceiro."],
                                       assumptions=["A escuta e o ritmo de saída continuam iguais."],
                                       change="Substituir a resposta em Q85–144. Acento em Q105.",
                                       preserve="Conservar parceiro, grade, apoios, rotas, luz e montagem do sim.",
                                       check="Conferir cabeça em Q105 e Q119, chamado e saída.")),
                operations=[dict(type="replace_performance", expected_clip="ual2/Yes", performance=item,
                                 accent={k: event[k] for k in ("title", "action", "at")}, coverage=rule)],
                preserve=[dict(target="object:parceiro", channel="actor"), "lighting", "total_frames",
                          dict(target="object:viajante", channel="path"), dict(target="timeline", channel="edit")])


def plan(data):
    return invoke("plan_low_poly_take", **data)


@pytest.fixture
def original(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    ref = build_source("yes")
    cuts = alternatives({"yes": ref, "no": ref})["Gesto-yes"]
    invoke("save_low_poly_timeline", expected_version=0, clips=cuts)
    return ref


def test_target_scope_and_protections(original):
    data = replace_request(original)
    op, = data["operations"]
    result = plan(data)
    assert result["status"] == "planned", result["issues"]
    assert result["compiler"] == "take/1.11"
    assert [d["channel"] for d in result["diff"]] == ["pose", "event", "coverage"]
    pose, event, rule = result["diff"]
    assert pose["before"]["clip"] == "ual2/Yes" and pose["after"]["clip"] == "ual2/Idle_No_Loop"
    assert event["before"]["at"] == 94/24 and event["after"]["at"] == 104/24
    assert rule["before"]["anchor"] == "left_thumb_tip" and rule["after"]["anchor"] == "head"
    assert pose["affected_interval"] == dict(first=83, last=144)
    assert "ual2/Yes" in result["dependencies"]["base_resources"]
    assert "ual2/Yes" not in result["dependencies"]["resources"]
    assert "ual2/Idle_No_Loop" in result["dependencies"]["resources"]
    for name, values in [
        ("performance", dict(actor="parceiro")), ("performance", dict(channel="body")),
        ("performance", dict(clip="ual2/Idle_TalkingPhone_Loop")), ("performance", dict(event="ausente")),
        ("performance", dict(interval=dict(first=86, last=144))), ("accent", dict(at=6)),
        ("coverage", dict(visibility="preferred")), ("coverage", dict(actor="parceiro")),
        ("coverage", dict(event="escuta")), ("coverage", dict(camera="camera:recusa")),
        ("coverage", dict(interval=dict(first=105, last=145))),
    ]:
        invalid = deepcopy(op)
        invalid[name].update(values)
        assert not plan(dict(data, operations=[invalid]))["plan_hash"], values
    for ops in ([op, op], [dict(op, expected_clip="ual1/Idle_Loop")],
                [op, dict(type="light", preset="clay")], [dict(type="perform", **op["performance"])]):
        assert not plan(dict(data, operations=ops))["plan_hash"]
    for channel in ("pose", "time", "actor"):
        for q in (82, 83, 84, 85, 144, 145):
            lock = dict(target="object:viajante", channel=channel, interval=dict(first=q, last=q))
            assert bool(plan(dict(data, preserve=[lock]))["plan_hash"]) == (q in (82, 145))
    assert not plan(dict(data, preserve=["world"]))["plan_hash"]
    assert not plan(dict(data, basis=dict(data["basis"], base_revision="eeeeeeeeeeee")))["plan_hash"]
    assert not plan(dict(data, basis=dict(data["basis"], expected_version=0)))["plan_hash"]
    server.scene_catalog.approve(server, PROJECT, original["scene_id"], original["revision"])
    assert plan(data)["issues"][0]["code"] == "SCENE_LOCKED"


def test_guard_both_sides_of_the_blend_and_generic_revision(original):
    data = replace_request(original)
    typed = TakeRequest(project=PROJECT, **data)
    state = take_plan.read_inputs(server, typed, take_plan.capabilities(server.mcp))
    for old, new in ((0, 4), (4, 0)):
        state.scene.direction.performances[6].blend_in = old
        typed.operations[0].performance.blend_in = new
        compiler = take_plan.Compiler(typed, state)
        result = compiler.run()
        assert result["plan_hash"], result["issues"]
        diff = result["diff"][0]
        assert diff["before_interval"]["first"] == (85 if old else 83)
        assert diff["after_interval"]["first"] == (85 if new else 83)
        assert diff["affected_interval"] == dict(first=83, last=144)
        with pytest.raises(ValueError, match="substituir"):
            prepare_choreography(compiler.scene, state.scene, allow_change=True, extend_direction=True)
        changed = compiler.scene.model_copy(deep=True)
        changed.camera.lens = 20
        with pytest.raises(ValueError, match="diverge"):
            prepare_choreography(changed, state.scene, allow_change=True, extend_direction=True,
                                 replacement=typed.operations[0])
        guarded = typed.model_copy(deep=True)
        guarded.preserve = TakeRequest(project=PROJECT, **dict(data, preserve=[
            dict(target="object:viajante", channel="pose", interval=dict(first=83, last=83))])).preserve
        assert not take_plan.compile_take(guarded, state)["plan_hash"]
    state.scene.direction.coverage.append(state.scene.direction.coverage[2])
    assert not take_plan.compile_take(typed, state)["plan_hash"]


def test_replacement_cas_and_detached_authorization(original, monkeypatch):
    data = replace_request(original)
    fingerprint = plan(data)["plan_hash"]
    args = dict(data, plan_hash=fingerprint, operation_id="troca")
    assert invoke("apply_low_poly_take", **args)["error"]["code"] == "NOT_AUTHORIZED"
    args["record"]["brief"]["action"] = "revise"
    other = deepcopy(args)
    other["operations"][0]["accent"]["title"] = "Outro acento"
    assert invoke("apply_low_poly_take", **other)["error"]["code"] == "HASH_MISMATCH"
    render = server.run_node

    def advance(*a, **kw):
        monkeypatch.setattr(server, "run_node", render)
        invoke("save_low_poly_timeline", expected_version=1, clips=[])
        return render(*a, **kw)

    monkeypatch.setattr(server, "run_node", advance)
    assert invoke("apply_low_poly_take", **args)["error"]["code"] == "STALE_BASE"
    assert server.latest_revision(PROJECT, original["scene_id"]).name == original["revision"]


def test_historical_manifest_is_compared_to_the_consumed_source(original, monkeypatch):
    data = replace_request(original)
    data["record"]["brief"]["action"] = "revise"
    receipt = invoke("apply_low_poly_take", **data, plan_hash=plan(data)["plan_hash"], operation_id="troca")
    assert receipt["applied"], receipt
    with pytest.raises(take_rehearsal.Refused):
        take_rehearsal.fixed(server, PROJECT, **original)
    target = dict(kind="timeline", version=1)
    job = invoke("check_low_poly_take", target=target, images=False)
    assert finish(job)["status"] == "succeeded"
    path = server.revision_path(PROJECT, **original)
    real = take_commit.validate_manifest

    def race(*a, **kw):
        # The file now validates, but the scene already loaded by fixed() differs.
        (path / "scene.json").write_bytes(saved)
        return real(*a, **kw)

    saved = (path / "scene.json").read_bytes()
    (path / "scene.json").write_text(json.dumps(dict(json.loads(saved), width=1024)))
    monkeypatch.setattr(take_commit, "validate_manifest", race)
    with pytest.raises(take_rehearsal.Refused):
        take_rehearsal.timeline_source(server, PROJECT, **original)
    assert (path / "scene.json").read_bytes() == saved
    monkeypatch.setattr(take_commit, "validate_manifest", real)
    (path / "scene.html").write_text("corrupted")
    assert invoke("check_low_poly_take", target=target, images=False)["status"] == "blocked"


def test_previous_manifest_format_still_reopens_and_unknown_is_refused(original):
    path = server.revision_path(PROJECT, **original)
    meta, receipt, manifest = [server.read_json(path / name) for name in
                               ("revision.json", "take-receipt.json", "take-manifest.json")]
    for version in ("take/1.9", "take/1.99"):
        # Recompute the links so this exercises the compiler guard itself.
        manifest["compiler"] = version
        receipt["manifest"] = manifest
        meta["take"].update(manifest_sha256=take_plan.digest(manifest), receipt_sha256=take_plan.digest(receipt))
        for name, document in [("revision.json", meta), ("take-manifest.json", manifest), ("take-receipt.json", receipt)]:
            server.write_json(path / name, document)
        if version == "take/1.9":
            assert take_commit.validate_manifest(server, PROJECT, **original)["manifest"] == manifest
        else:
            with pytest.raises(take_rehearsal.Refused) as err:
                take_commit.validate_manifest(server, PROJECT, **original)
            assert err.value.take_error["differences"] == ["compiler"]
