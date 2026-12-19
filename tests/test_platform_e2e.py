"""EXT-020-10. The chat client supplies interpretation. The server executes typed choices."""
import asyncio
from copy import deepcopy
import json
import secrets

import httpx2
import pytest
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

import chat_http
from render_jobs import TemporaryJobs
import server
import take_plan
import take_rehearsal
from take_commit import validate_manifest
from test_take_edits import FIXTURES, PROJECT, SHOTS, alternatives, invoke, platform_scene, request_edit
from test_take_rehearsal import finish
from test_take_replacement import replace_request, plan

YES = "Ele chama da grade. Ela para, confirma com o polegar esquerdo e segue. Mostre a decisão antes da saída."
ROLL = "Atrase o corte até 97, preserve os corpos"


def initial_request():
    # The exercise supplies the blocking, cast contract, event marks and camera rig.
    # There are no gestures, rail bindings or visibility obligations in this parent.
    scene = platform_scene("yes")
    rig = json.loads((FIXTURES / "platform-cameras.json").read_text())
    scene.update(cameras=rig["cameras"], lighting="platform_night_v1")
    score = scene.pop("direction")
    scene["direction"] = dict(version=score["version"], pairs=score["pairs"],
                              performances=[p for p in score["performances"] if "clip" not in p])
    server.build_revision(PROJECT, scene["name"], server.SceneSpec.model_validate(scene))
    head = server.latest_revision(PROJECT, scene["name"])
    ops = [dict(type="perform", **p) for p in score["performances"] if "clip" in p]
    ops.extend(dict(type="bind", **b) for b in score["bindings"])
    ops.extend(dict(type="coverage", **r) for r in score["coverage"])
    ops.append(dict(type="light", preset=rig["lighting"]))
    return dict(basis=dict(kind="scene", scene_id=scene["name"], base_revision=head.name),
                operations=ops, preserve=[dict(target="object:" + actor, channel=channel)
                                          for actor in ("viajante", "parceiro") for channel in ("identity", "path")],
                record=dict(request=YES, scope="scene", brief=dict(
                    action="plan", intent="Mostrar a confirmação antes da partida.",
                    requirements=["Chamado na grade.", "Parada, polegar esquerdo, saída."],
                    assumptions=["Ele é o parceiro. Ela é a viajante.", "Fim de tarde. Um chamado em Q69."],
                    staging="Apoio esquerdo na grade. Pausa em Q73–169.", form="Dupla UAL protegida.",
                    cinematography="Comparar detalhe e dupla a 24 fps.",
                    change="Dirigir chamado, escuta, resposta e retomada. Usar luz de fim de tarde.",
                    preserve="Conservar elenco, trajetos e a grade.", check="Conferir polegar em Q95 e a saída.")))


def roll_request():
    data = request_edit([dict(type="roll_cut", before_clip=3, output_frame=97)], 1)
    data.update(preserve=["world", "cameras", "lighting", "total_frames"])
    data["record"].update(request=ROLL, brief=dict(action="plan", intent="Adiar a revelação pelo corte.",
                          requirements=["Preservar os corpos."], assumptions=["Deslocar o início do terceiro trecho."]))
    return data


async def connection(editable, request):
    registry = server.mcp
    if not editable:
        registry = type(registry)("sem-edicao", tools=[t for t in registry._tool_manager.list_tools()
                                                       if "timeline" not in t.name],
                                  instructions=server.director_instructions(timeline=False))
    key = secrets.token_hex(32)
    app = chat_http.create_app(chat_http.HTTPSettings(token=key), connection=registry)
    async with (app.router.lifespan_context(app),
                httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app),
                                   headers={"Authorization": "Bearer " + key}) as http,
                streamable_http_client("http://localhost:8000/mcp", http_client=http,
                                       terminate_on_close=False) as streams,
                ClientSession(*streams, read_timeout_seconds=30) as client):
        await client.initialize()
        tools = sorted(t.name for t in (await client.list_tools()).tools)
        async def call(name, **args):
            assert name in tools
            response = await client.call_tool(name, args)
            assert not response.is_error
            return response.structured_content or json.loads(response.content[0].text)

        caps = (await call("get_low_poly_capabilities"))["cinema"]
        assert caps["timeline"] == editable == ({"get_low_poly_timeline", "save_low_poly_timeline"} <= set(tools))
        assert caps["contract"] == "take/1" and "replace_performance" in caps["operations"]
        cut = await call("plan_low_poly_take", project=PROJECT, **roll_request())
        acting = await call("plan_low_poly_take", project=PROJECT, **request)
        if editable:
            assert cut["plan_hash"] and acting["plan_hash"]
        else:
            assert not cut["plan_hash"] and not cut["applied"] and not acting["plan_hash"]
            assert cut["issues"][0]["code"] == "UNSUPPORTED_CAPABILITY"
            assert "mesmo projeto" in caps["limit"] and "candidate_clips" not in cut
            assert cut["unverified_description"] == ["Trecho 3 a partir de Q97."]
        return dict(tools=tools, cinema=caps, cut=cut, acting=acting)


def exercise(record):
    refs = {}
    for variant in ("yes", "no"):
        if variant == "yes":
            request = initial_request()
        else:
            request = replace_request(refs["yes"])
            for editable in (False, True):
                record("connection-" + str(editable), asyncio.run(connection(editable, request)))
        record(variant + "-request", dict(project=PROJECT, **request))
        proposal = plan(request)
        record(variant + "-plan", proposal)
        assert proposal["plan_hash"] and not proposal["applied"], proposal["issues"]
        hashed = dict(request, plan_hash=proposal["plan_hash"])
        job = finish(invoke("rehearse_low_poly_take", **hashed, frames=[69, 83, 84, 95, 105, 119, 169]))
        record(variant + "-rehearsal", job)
        target = dict(kind="rehearsal", rehearsal_id=job["job_id"], plan_hash=proposal["plan_hash"])
        verified = finish(invoke("check_low_poly_take", target=target, events=["resposta"]))
        record(variant + "-check", verified)
        assert verified["plan_hash"] == job["plan_hash"] == proposal["plan_hash"]
        assert verified["result"]["measured_rows"] and verified["artistic"] == "pending"
        # Explicit test authorization, only in the disposable workspace.
        authorized = deepcopy(hashed)
        authorized["record"]["brief"]["action"] = "revise"
        authorized["operation_id"] = "prova-" + variant
        record(variant + "-authorized", dict(project=PROJECT, **authorized))
        receipt = invoke("apply_low_poly_take", **authorized)
        record(variant + "-receipt", receipt)
        assert receipt["applied"], receipt
        assert invoke("apply_low_poly_take", **authorized) == receipt
        assert receipt["parent_revision"] == request["basis"]["base_revision"]
        ref = refs[variant] = {k: receipt[k] for k in ("scene_id", "revision")}
        assert ref["scene_id"] == request["basis"]["scene_id"]
        assert validate_manifest(server, PROJECT, **ref)["manifest"] == receipt["manifest"]
        scene = server.read_json(server.revision_path(PROJECT, **ref) / "scene.json")
        expected = dict(platform_scene(variant), **json.loads((FIXTURES / "platform-cameras.json").read_text()))
        expected["name"] = ref["scene_id"]
        assert take_plan.saved_scene(scene) == server.prepare_choreography(server.SceneSpec.model_validate(expected))
        if variant == "yes":
            candidates = alternatives({"yes": ref, "no": ref})
            for name in ("Gesto-yes", "Dupla-yes", "Atraso-yes"):
                option = plan(request_edit([dict(type="edit", clips=candidates[name])]))
                assert option["plan_hash"] and option["coverage_pending"]
                record("candidate-" + name, option)
            assert invoke("get_low_poly_timeline")["version"] == 0
            saved = invoke("save_low_poly_timeline", clips=candidates["Gesto-yes"], expected_version=0)
            record("first-edit", saved)
            frozen = (server.workspace_path(PROJECT) / ".timeline.json").read_bytes()
    assert frozen == (server.workspace_path(PROJECT) / ".timeline.json").read_bytes()
    current = invoke("get_low_poly_timeline")
    assert current["version"] == 1 and all(c["source_changed"] and c["revision"] == refs["yes"]["revision"]
                                           for c in current["clips"])
    record("pinned", current)
    assert validate_manifest(server, PROJECT, **refs["yes"])["status"] == "valid"
    choices = alternatives(refs)
    for name in SHOTS:
        candidate = plan(request_edit([dict(type="edit", clips=choices[name])], 1))
        assert candidate["status"] == "planned"
        record("replanned-" + name, candidate)
    roll = roll_request()
    proposal = plan(roll)
    record("roll", proposal)
    assert proposal["diff"][0]["interval"] == {"first": 73, "last": 96}
    assert proposal["candidate_clips"] == plan(request_edit([dict(type="edit", clips=choices["Atraso-yes"])], 1))["candidate_clips"]
    job = finish(invoke("rehearse_low_poly_take", **roll, plan_hash=proposal["plan_hash"], frames=[73, 96, 97]))
    record("roll-rehearsal", job)
    assert invoke("get_low_poly_timeline") == current
    selected = invoke("save_low_poly_timeline", expected_version=1, clips=proposal["candidate_clips"])
    record("roll-saved", selected)
    assert selected["version"] == 2 and selected["frames"] == 240
    assert all(c["revision"] == refs["yes"]["revision"] for c in selected["clips"])
    return refs


@pytest.mark.parametrize("compact", ["0", "1"], ids=["folders", "compact"])
def test_platform_from_request_to_pinned_cut(tmp_path, monkeypatch, compact):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_LIBRARY_DIR", str(tmp_path / "absent"))
    store = TemporaryJobs()
    monkeypatch.setattr(take_rehearsal, "jobs", store)
    try:
        refs = exercise(lambda name, value: None)
        assert bool(server.stored_revision(server.revision_path(PROJECT, **refs["no"]))) == bool(int(compact))
    finally:
        store.shutdown()
