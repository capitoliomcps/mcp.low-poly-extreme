"""EXT-020-09a. Build immutable sources once, then fork only disposable projects."""
import asyncio
from copy import deepcopy
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest

import cinematic_timeline as timeline
import server
import take_plan
from take_commit import validate_manifest
from test_directed_scene import fixture as platform_scene
from test_take_commit import proposal, call
from test_take_rehearsal import check, finish

FIXTURES = Path(__file__).parent / "fixtures"
SHOTS = json.loads((FIXTURES / "platform-edits.json").read_text())
PROJECT = "default"


def invoke(name, **args):
    result = asyncio.run(server.mcp.call_tool(name, dict(project=PROJECT, **args)))
    return result.structured_content or json.loads(result.content[0].text)


def evidence(name, value):
    if root := os.getenv("EDIT_EVIDENCE"):
        (Path(root) / (name + ".json")).write_text(json.dumps(value, indent=2, ensure_ascii=False))


def build_source(variant):
    rig = json.loads((FIXTURES / "platform-cameras.json").read_text())
    # Keep the complete continuity contract, pairs and inherited appearance of 07a.
    source = platform_scene(variant)
    source.update(cameras=rig["cameras"], lighting="platform_night_v1")
    scene_id = source["name"]
    server.build_revision(PROJECT, scene_id, server.SceneSpec.model_validate(source))
    head = server.latest_revision(PROJECT, scene_id)
    request = dict(project=PROJECT, basis=dict(kind="scene", scene_id=scene_id, base_revision=head.name),
                   record=dict(request="Grave o entardecer.", brief=dict(intent="Conservar a atuação.")),
                   operations=[dict(type="light", preset=rig["lighting"])],
                   preserve=[dict(target="object:" + actor, channel="actor") for actor in ("viajante", "parceiro")])
    receipt = call(proposal(data=request, key="luz-" + variant))
    assert receipt["applied"], receipt
    ref = dict(scene_id=scene_id, revision=receipt["revision"])
    path = server.revision_path(PROJECT, **ref)
    raw = server.read_json(path / "scene.json")
    assert validate_manifest(server, PROJECT, **ref)["manifest"] == receipt["manifest"]
    assert raw["lighting"] == "platform_dusk_v1"
    assert len(raw["cameras"]) == 7 and sum(bool(c.get("event_move")) for c in raw["cameras"]) == 3
    assert raw["direction"] == server.read_json(head / "scene.json")["direction"]
    evidence("source-" + variant, raw)
    evidence("receipt-" + variant, receipt)
    if folder := os.getenv("TAKE_INPUTS"):
        reference = json.loads((Path(folder) / (variant + ".json")).read_text())
        assert take_plan.saved_scene(raw) == take_plan.saved_scene(reference)
    return ref


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    root = tmp_path_factory.mktemp("edits")
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
        patch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
        patch.setenv("LOW_POLY_UPDATE_CHECK", "0")
        refs = {v: build_source(v) for v in ("yes", "no")}
        assert not (root / PROJECT / ".timeline.json").exists()
        yield root, refs


def alternatives(refs):
    edits = {}
    for key, shots in SHOTS.items():
        variant = key.split("-")[1]
        edits[key] = [dict(**refs[variant], first=s["first"], last=s["last"], camera_id=s["camera_id"])
                      for s in shots]
    edits["mix"] = [dict(**refs["yes"], first=1, last=120, camera_id="dupla"),
                    dict(**refs["no"], first=121, last=240, camera_id="geral",
                         transition="dissolve", transition_frames=12)]
    return edits


def request_edit(operations, version=0):
    return dict(basis=dict(kind="timeline", expected_version=version), operations=operations, preserve=[],
                record=dict(request="Proponha somente os cortes.", scope="editing",
                            brief=dict(action="plan", intent="Conferir a cobertura.")))


def revision_hashes(project):
    return {str(p.relative_to(project)): sha256(p.read_bytes()).hexdigest()
            for p in sorted(project.rglob("*")) if p.is_file() and p != project / ".timeline.json"}


@pytest.fixture
def editing(sources, tmp_path, monkeypatch, request):
    root, refs = sources
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    project = tmp_path / PROJECT
    shutil.copytree(root / PROJECT, project)
    before = revision_hashes(project)
    counts = dict(simulations=0, revisions=0, writes=0)

    def guard(name):
        def blocked(*args, **kwargs):
            counts[name] += 1
            raise AssertionError(name)
        return blocked

    replace = os.replace

    def count_write(source, dest, **kwargs):
        if Path(dest) == project / ".timeline.json":
            counts["writes"] += 1
        return replace(source, dest, **kwargs)

    monkeypatch.setattr(os, "replace", count_write)
    for name in ("build_revision", "publish_revision"):
        monkeypatch.setattr(server, name, guard("revisions"))
    for name in ("run_node", "simulate_impacts"):
        monkeypatch.setattr(server, name, guard("simulations"))
    yield refs, counts
    assert revision_hashes(project) == before
    assert counts["simulations"] == counts["revisions"] == 0
    for ref in refs.values():
        assert validate_manifest(server, PROJECT, **ref)["status"] == "valid"
    evidence("integrity-" + request.node.name, dict(unchanged=before, counters=counts, manifests="valid"))


def frame_map(edit):
    return [timeline.frame_sources(edit, q) for q in range(1, edit["frames"] + 1)]


def test_compare_before_choice(editing):
    refs, counts = editing
    assert len(SHOTS) == 6 and sum(map(len, SHOTS.values())) == 23
    plans = {}
    for name, clips in alternatives(refs).items():
        plan = invoke("plan_low_poly_take", **request_edit([dict(type="edit", clips=clips)]))
        assert plan["status"] == "planned" and not plan["applied"]
        assert plan["candidate_clips"] == [timeline.Clip(**c).model_dump() for c in clips]
        assert plan["warnings"] and plan["coverage_pending"]
        plans[name] = plan
    assert not invoke("get_low_poly_timeline")["clips"] and not counts["writes"]
    evidence("choices", plans)


@pytest.mark.parametrize("name", [*SHOTS, "mix"])
def test_selected(editing, name):
    refs, counts = editing
    clips = alternatives(refs)[name]
    saved = invoke("save_low_poly_timeline", expected_version=0, clips=clips)
    assert saved == invoke("get_low_poly_timeline")
    assert saved["version"] == 1 and saved["fps"] == 24
    assert saved["frames"] == (228 if name == "mix" else 240)
    assert all(not c["source_changed"] for c in saved["clips"])
    mapping = frame_map(saved)
    evidence("edit-" + name, dict(edit=saved, mapping=mapping, counters=counts))
    assert counts["writes"] == 1
    if name == "mix":
        assert [q for q, layers in enumerate(mapping, 1) if len(layers) > 1] == list(range(109, 121))
        assert [[l["frame"] for l in layers] for layers in mapping] == [
            ([q] if q <= 120 else []) + ([q+12] if q >= 109 else []) for q in range(1, 229)]
        return
    rig = json.loads((FIXTURES / "platform-cameras.json").read_text())
    lenses = {c["id"]: c["lens"] for c in rig["cameras"]}
    for q, (layer,) in enumerate(mapping, 1):
        shot = SHOTS[name][layer["index"]]
        assert layer["frame"] == q and shot["first"] <= q <= shot["last"]
        assert layer["camera"] == shot["camera_id"] and lenses[layer["camera"]] == shot["lens"]
    # Measure the actual cut with 08a. Intentional delays still fail closed.
    result = finish(check(dict(kind="timeline", version=1), project=PROJECT))
    evidence("coverage-" + name, result)
    displayed = [w for w in result["result"]["windows"] if w["role"] == "displayed"]
    assert len(displayed) == 4 and all(w["full_window"] for w in displayed)
    failed = {w["rule"]["event"]: [f["frame"] for f in w["frames"] if f["status"] == "failed"]
              for w in displayed if w["blocking"]}
    expected = {}
    if name.startswith("Gesto"):
        expected = {"chamado": [73]}
    elif name.startswith("Atraso"):
        expected = {"escuta": list(range(73, 85))}
        if name.endswith("yes"):
            expected["resposta"] = [95, 96]
    assert failed == expected
    assert all(f["camera"] == "camera:" + mapping[f["output_frame"]-1][0]["camera"]
               for w in displayed for f in w["frames"])


def test_roll_and_refusals(editing):
    refs, counts = editing
    lists = alternatives(refs)
    gesture = lists["Gesto-yes"]
    def save(clips, version):
        return invoke("save_low_poly_timeline", clips=clips, expected_version=version)

    save(gesture, 0)
    roll = dict(type="roll_cut", before_clip=3, output_frame=97)
    plan = invoke("plan_low_poly_take", **request_edit([roll], 1))
    assert plan["diff"][0]["interval"] == dict(first=73, last=96)
    assert plan["candidate_clips"] == [timeline.Clip(**c).model_dump() for c in lists["Atraso-yes"]]
    assert plan["warnings"] and {r["event"] for r in plan["coverage_pending"][0]["rules"]} >= {"escuta", "resposta"}
    assert counts["writes"] == 1
    for order in ([roll, dict(type="edit", clips=gesture)], [dict(type="edit", clips=gesture), roll]):
        assert invoke("plan_low_poly_take", **request_edit(order, 1))["status"] == "needs_clarification"
    shifted = save(plan["candidate_clips"], 1)
    evidence("roll", dict(proposal=plan, saved=shifted))
    assert shifted["frames"] == 240 and shifted["version"] == 2
    for bad in ([dict(gesture[0], transition="dissolve", transition_frames=12)],
                [dict(gesture[0], transition_frames=1)], [dict(gesture[0], last=241)],
                [dict(gesture[0], first=49)]):
        with pytest.raises(server.ToolError):
            save(bad, 2)
    with pytest.raises(server.ToolError):
        invoke("save_low_poly_timeline", expected_version=2)
    assert invoke("get_low_poly_timeline") == shifted
    for version, change in enumerate([dict(first=74), refs["no"], dict(transition="dissolve", transition_frames=12)], 2):
        clips = deepcopy(gesture)
        clips[2].update(change)
        saved = save(clips, version)
        refusal = invoke("plan_low_poly_take", **request_edit([roll], version+1))
        assert refusal["status"] == "blocked" and "candidate_clips" not in refusal
        assert invoke("get_low_poly_timeline") == saved
    # Moving beyond the 12-frame listening shot in Gesto-no would erase the shot.
    save(lists["Gesto-no"], 5)
    assert invoke("plan_low_poly_take", **request_edit([roll], 6))["status"] == "blocked"


def test_race(editing):
    refs, counts = editing
    choices = alternatives(refs)
    barrier = Barrier(2)

    def editor(name):
        old = invoke("get_low_poly_timeline")
        barrier.wait(timeout=10)
        try:
            return invoke("save_low_poly_timeline", clips=choices[name], expected_version=old["version"])
        except server.ToolError as exc:
            assert "Outra edição" in str(exc)
            return str(exc)

    names = ["Dupla-no", "Atraso-yes"]
    with ThreadPoolExecutor(2) as pool:
        attempts = list(pool.map(editor, names))
    winner, = [a for a in attempts if isinstance(a, dict)]
    assert invoke("get_low_poly_timeline") == winner
    assert winner["version"] == counts["writes"] == 1
    assert invoke("save_low_poly_timeline", clips=choices[names[attempts.index(winner)]],
                  expected_version=1) == winner
    assert counts["writes"] == 1
    evidence("race", dict(attempts=attempts, winner=winner, counters=counts))


def test_filtered(editing):
    refs, counts = editing
    clips = alternatives(refs)["Gesto-no"]
    for missing in ("save_low_poly_timeline", "get_low_poly_timeline"):
        limited = type(server.mcp)("filtered", tools=[t for t in server.mcp._tool_manager.list_tools()
                                                     if t.name != missing])
        token = take_plan.http_connection.set(limited)
        try:
            plan = invoke("plan_low_poly_take", **request_edit([dict(type="edit", clips=clips)]))
            assert not plan["cinema"]["timeline"] and "chat" in plan["cinema"]["limit"]
            assert plan["status"] == "blocked" and not plan["applied"] and not plan["plan_hash"]
            assert plan["issues"][0]["code"] == "UNSUPPORTED_CAPABILITY"
            assert "candidate_clips" not in plan and len(plan["unverified_description"]) == len(clips)
            assert "Q85–144 · recusa" in plan["unverified_description"][3]
            evidence("without-" + missing, plan)
        finally:
            take_plan.http_connection.reset(token)
    assert counts["writes"] == 0


@pytest.mark.parametrize("compact", [False, True], ids=["folders", "compact"])
def test_http_edit_requires_pair(tmp_path, monkeypatch, compact):
    """The HTTP registry can expose SAVE even though GET is filtered out."""
    import secrets
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client
    from chat_http import HTTPSettings, create_app
    from test_take_plan import seed

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(compact)))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    project = seed(tmp_path, compact)
    assert (project / ".history").exists() == compact
    path = project / ".timeline.json"
    clips = json.loads(path.read_bytes())["clips"]
    path.unlink()  # start without the test seed's timeline
    get, save = "get_low_poly_timeline", "save_low_poly_timeline"
    log = []

    async def exercise(missing, version, selection):
        registry = type(server.mcp)("edits", tools=[t for t in server.mcp._tool_manager.list_tools()
                                                    if t.name != missing])
        token = secrets.token_hex(32)
        app = create_app(HTTPSettings(token=token), connection=registry)
        url = "http://localhost:8000"
        before = path.read_bytes() if path.exists() else None
        async with (app.router.lifespan_context(app),
                    httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url=url,
                                       headers={"Authorization": "Bearer " + token}) as http,
                    streamable_http_client(url + "/mcp", http_client=http, terminate_on_close=False) as streams,
                    ClientSession(*streams, read_timeout_seconds=10) as client):
            await client.initialize()

            async def invoke_http(tool, **args):
                response = await client.call_tool(tool, args)
                assert not response.is_error, response.content
                return response.structured_content or json.loads(response.content[0].text)

            names = {t.name for t in (await client.list_tools()).tools}
            caps = (await invoke_http("get_low_poly_capabilities"))["cinema"]
            assert (get in names) == caps["read_timeline"] == (missing != get)
            assert (save in names) == (missing != save)
            assert caps["timeline"] == (missing is None)
            if missing:
                plan = await invoke_http("plan_low_poly_take", project="estacao",
                                         **request_edit([dict(type="edit", clips=selection)], version))
                assert plan["status"] == "blocked" and not plan["plan_hash"] and not plan["applied"]
                assert len(plan["unverified_description"]) == len(selection)
            if get in names:
                assert (await invoke_http(get, project="estacao"))["version"] == version
            if save in names:
                response = await client.call_tool(save, dict(project="estacao", expected_version=version,
                                                              clips=selection))
                if missing:
                    assert response.is_error and take_plan.LIMIT in response.content[0].text
                else:
                    assert not response.is_error, response.content
                    current = await invoke_http(get, project="estacao")
                    assert current["version"] == version + 1
                    assert current["clips"] == (response.structured_content or json.loads(response.content[0].text))["clips"]
            after = path.read_bytes() if path.exists() else None
            if missing:
                assert before == after
            else:
                assert before != after
            log.append(dict(read=get in names, save=save in names, editing=caps["timeline"], version=version,
                            before=sha256(before).hexdigest() if before else None,
                            after=sha256(after).hexdigest() if after else None))

    async def run():
        for version, selection in enumerate((clips, clips[:1])):
            for missing in (get, save, None):
                await exercise(missing, version, selection)

    asyncio.run(run())
    evidence("http-compact" if compact else "http-folders", log)
