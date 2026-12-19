"""EXT-020-08b. All processes inherit an isolated workspace."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

import server
from test_take_plan import args, LIGHT, NEW, SCENE, REV, seed


@pytest.fixture(params=["0", "1"], ids=["legacy", "compact"])
def workspace(request, tmp_path, monkeypatch):
    root = tmp_path / "obra"
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", request.param)
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    return root, request.param == "1"


def authorize(data):
    action = "create" if data["basis"]["kind"] == "new" else "revise"
    data["record"]["brief"].update(action=action, staging="No centro.", form="Silhuetas distintas.",
                                  cinematography="Plano aberto.", change="Mude a luz.",
                                  preserve="Preserve o elenco.", check="Conferir a luz e as poses.")
    return data


def proposal(basis=NEW, key="tomada-1", data=None):
    data = authorize(data or args("Grave com a luz dourada.", [LIGHT], basis=basis))
    result = server.plan_low_poly_take(**data)
    assert result["status"] == "planned", result["issues"]
    return dict(data, plan_hash=result["plan_hash"], operation_id=key)


def call(data):
    answer = asyncio.run(server.mcp.call_tool("apply_low_poly_take", data))
    return answer.structured_content or json.loads(answer.content[0].text)


def evidence(name, value):
    if root := os.getenv("TAKE_COMMIT_EVIDENCE"):
        (Path(root) / (name + ".json")).write_text(json.dumps(value, indent=2, ensure_ascii=False))


# Die at the actual storage boundary, before build_revision can return, clean
# staging files, or run any hypothetical second step to register the receipt.
WORKER = """
import asyncio, json, os, sys
from pathlib import Path
import server
if sys.argv[1] == "race":
    import time
    node = server.run_node
    def rendezvous(*args, **kwargs):
        folder = server.workspace().parent
        (folder / ("ready-" + str(os.getpid()))).touch()
        for _ in range(300):
            if len(list(folder.glob("ready-*"))) == 2:
                return node(*args, **kwargs)
            time.sleep(.05)
        raise AssertionError("workers did not reach preview together")
    server.run_node = rendezvous
if sys.argv[1] == "lose":
    commit = server.RevisionStore.commit
    rename = Path.rename
    def compact(*args, **kwargs):
        commit(*args, **kwargs)
        os._exit(73)
    def legacy(path, dest):
        result = rename(path, dest)
        if dest.parent.name == "revisions":
            os._exit(73)
        return result
    server.RevisionStore.commit = compact
    Path.rename = legacy
result = asyncio.run(server.mcp.call_tool("apply_low_poly_take", json.load(sys.stdin)))
print(json.dumps(result.structured_content or json.loads(result.content[0].text)))
"""


def process(data, mode="retry"):
    result = subprocess.run([sys.executable, "-c", WORKER, mode], input=json.dumps(data),
                            text=True, capture_output=True, timeout=90)
    assert result.returncode == (73 if mode == "lose" else 0), (result.stderr, result.stdout)
    if mode != "lose":
        return json.loads(result.stdout)


@pytest.mark.parametrize("edit", [False, True], ids=["create", "revise"])
def test_lost_response_restart(workspace, edit):
    root, compact = workspace
    if edit:
        seed(root, compact)
    data = proposal(SCENE if edit else NEW)
    process(data, "lose")
    paths = list(server.published_revisions("estacao"))
    assert len(paths) == 1 + edit
    path, = [p for p in paths if p.name != REV]
    assert bool(server.stored_revision(path)) == compact
    saved = server.read_json(path / "take-receipt.json")
    replay = process(data)
    assert replay == saved and replay["applied"]
    assert replay["parent_revision"] == (REV if edit else None)
    assert replay["revision"] == path.name and replay["scene_id"] == path.parents[1].name
    assert set(server.published_revisions("estacao")) == set(paths)
    validate = """import json, sys, server
print(json.dumps(server.take_commit.validate_manifest(server, *sys.argv[1:])))"""
    verified = json.loads(subprocess.check_output(
        [sys.executable, "-c", validate, "estacao", path.parents[1].name, path.name]))
    assert verified == {"status": "valid", "manifest": saved["manifest"]}
    evidence(f"restart-{int(compact)}-{int(edit)}", dict(request=data, saved=saved, replay=replay,
                                                      revisions=len(paths), exit_after_commit=73, reopened=verified["status"]))


def test_retry_after_new_head_and_approval(workspace):
    root, compact = workspace
    seed(root, compact)
    data = proposal(SCENE)
    receipt = call(data)
    basis = dict(SCENE, base_revision=receipt["revision"])
    newer = call(proposal(key="next", data=args("Luz", [dict(LIGHT, preset="overcast")], basis=basis)))
    server.scene_catalog.approve(server, "estacao", "plataforma", newer["revision"])
    assert process(dict(reversed(data.items()))) == receipt
    changed = dict(data, record=dict(data["record"], request="Outra autorização."))
    assert call(changed)["error"]["code"] == "OPERATION_CONFLICT"
    assert call(dict(data, plan_hash="a"*64))["error"]["code"] == "OPERATION_CONFLICT"
    assert server.latest_revision("estacao", "plataforma").name == newer["revision"]
    assert len(list(server.published_revisions("estacao"))) == 3
    evidence(f"advanced-{int(compact)}", dict(receipt=receipt, head=newer["revision"], conflict=call(changed)))


@pytest.mark.parametrize("edit", [True, False])
def test_two_processes_one_key(workspace, edit):
    from concurrent.futures import ThreadPoolExecutor
    root, compact = workspace
    if edit:
        seed(root, compact)
    data = proposal(SCENE if edit else NEW)
    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = pool.map(process, [data, data], ["race", "race"])
    assert a["applied"] and a == b
    assert len(list(server.published_revisions("estacao"))) == 1 + edit
    evidence(f"race-{int(compact)}-{int(edit)}", [a, b])


def test_authorization_scope_and_key(workspace):
    from mcp.server.mcpserver.exceptions import ToolError
    from take_plan import http_connection
    root, compact = workspace
    data = proposal()
    for brief in ({"action": "create"}, {"action": "plan"}, {"action": "revise"},
                  dict(data["record"]["brief"], question="Confirmar?")):
        denied = call(dict(data, record=dict(data["record"], brief=brief)))
        assert denied["error"]["code"] == "NOT_AUTHORIZED"
    with pytest.raises(ToolError):
        call(dict(data, principal="outro"))
    with pytest.raises(ToolError):
        call(dict(data, operation_id="../arquivo"))
    limited = type(server.mcp)("limited", tools=[t for t in server.mcp._tool_manager.list_tools()
                                                if t.name != "apply_low_poly_take"])
    token = http_connection.set(limited)
    try:
        assert not server.take_plan.capabilities(server.mcp)["apply"]
        assert call(data)["error"]["code"] == "UNSUPPORTED_CAPABILITY"
    finally:
        http_connection.reset(token)
    assert call(dict(data, plan_hash="b"*64))["error"]["code"] == "HASH_MISMATCH"
    assert not root.exists()
    one = call(data)
    two = call(proposal(data=dict(args("Luz", [LIGHT]), project="outro")))
    assert one["scene_id"] != two["scene_id"] and call(data) == one


def test_only_edits_and_failed_timeline_save(workspace):
    from test_take_plan import TIMELINE, CUT
    root, compact = workspace
    folder = seed(root, compact)
    original = (folder / ".timeline.json").read_bytes()
    cuts = proposal(data=args("Edite.", [CUT], basis=TIMELINE))
    assert call(cuts)["status"] == "editing_only"
    assert len(list(server.published_revisions("estacao"))) == 1
    edit = dict(type="edit", clips=[dict(first=1, last=50, camera="camera"),
                                    dict(first=51, last=70, camera="camera:ela")])
    data = proposal(data=args("Luz e cortes.", [LIGHT, edit], basis=dict(SCENE, expected_version=7)))
    receipt = call(data)
    assert (folder / ".timeline.json").read_bytes() == original
    clips = receipt["candidate_clips"]
    assert clips[0]["primary"] and clips[1]["camera_id"] == "ela"
    assert all(c["revision"] == receipt["revision"] and c["scene_id"] == receipt["scene_id"] for c in clips)
    with pytest.raises(Exception, match="Outra edição"):
        asyncio.run(server.mcp.call_tool("save_low_poly_timeline",
                    dict(project="estacao", expected_version=6, clips=clips)))
    assert (folder / ".timeline.json").read_bytes() == original
    assert server.latest_revision("estacao", "plataforma").name == receipt["revision"]
    assert call(data) == receipt
    assert call(cuts)["error"]["code"] == "OPERATION_CONFLICT"
    evidence(f"candidate-cuts-{int(compact)}", receipt)


@pytest.mark.parametrize("fault", ["approve", "advance", "resource", "render", "commit", "timeline"])
def test_failure_during_prepare(workspace, monkeypatch, fault):
    import fcntl
    root, compact = workspace
    folder = seed(root, compact)
    if fault == "resource":
        # Route only the dependency reader through a private, byte-identical copy.
        from shutil import copyfile
        assets = root.parent / "web/assets"
        assets.mkdir(parents=True)
        for filename in server.take_plan.ASSETS.values():
            copyfile(Path("web/assets")/filename, assets/filename)
        monkeypatch.setattr(server.take_plan, "__file__", str(root.parent/"take_plan.py"))
    data = proposal(dict(SCENE, expected_version=7))
    original = server.run_node
    expected = [REV]
    ran = []

    def build(*a, **kw):
        # Both publication locks must be available throughout the render.
        for path in [folder, folder/"plataforma"/"revisions"]:
            if path.is_dir():
                fd = os.open(path, os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(fd)
        ran.append(True)
        if fault == "approve":
            server.scene_catalog.approve(server, "estacao", "plataforma", REV)
        elif fault == "advance":
            monkeypatch.setattr(server, "run_node", original)
            receipt = call(proposal(key="other", data=args("Outra", [dict(LIGHT, preset="overcast")], basis=SCENE)))
            expected.append(receipt["revision"])
        elif fault == "resource":
            (assets / "universal-mannequin.glb").write_bytes(b"swapped")
        elif fault == "render":
            raise RuntimeError("preview")
        elif fault == "timeline":
            server.cinematic_timeline.save(server, "estacao", 7, [])
        return original(*a, **kw)

    def fail(*a, **kw):
        raise OSError("before commit")

    monkeypatch.setattr(server, "run_node", build)
    if fault == "commit":
        if compact:
            monkeypatch.setattr(server.RevisionStore, "_ensure_blobs", fail)
        else:
            monkeypatch.setattr(Path, "rename", fail)
    result = call(data)
    assert ran and not result["applied"], result
    assert {p.name for p in server.published_revisions("estacao")} == set(expected)
    assert server.latest_revision("estacao", "plataforma").name == expected[-1]
    if fault == "approve":
        assert result["current"]["approved"] and result["error"]["code"] == "SCENE_LOCKED"
    if fault == "advance":
        assert result["current"]["revision"] == expected[-1] and result["diff"]
    if fault in ("timeline", "advance"):
        assert result["error"]["code"] == "STALE_BASE"
    if fault == "resource":
        assert result["error"]["code"] == "DEPENDENCY_CHANGED"
    evidence(f"failure-{fault}-{int(compact)}", dict(result=result, retained=expected))


def test_platform_manifest_and_invalid_derivative(workspace, monkeypatch):
    from test_directed_scene import platform_request
    from take_commit import validate_manifest
    from take_rehearsal import Refused
    root, compact = workspace
    data = proposal(data=platform_request())
    receipt = call(data)
    assert receipt["applied"], receipt
    ids = ("default", receipt["scene_id"], receipt["revision"])
    server.open_revision_store.cache_clear()
    report = validate_manifest(server, *ids)
    manifest = report["manifest"]
    assert report["status"] == "valid" and manifest == receipt["manifest"]
    assert manifest["events"] and manifest["tracks"]["choreography"] and manifest["bindings"]
    assert {"ual2/Yes", "universal_female", "universal_pro"} <= manifest["resources"].keys()
    assert any(p.get("channel") == "upper_body" and p["timing"]["first"]["sourceFrame"] >= 1
               for p in manifest["channels"])
    assert manifest["duration_seconds"] == 10 and manifest["compiler"] == "take/1.11"
    path = server.revision_path(*ids)
    saved = server.revision_bytes(path/"scene.json")
    if compact:
        store, record = server.stored_revision(path)
        assert all(record.files[name].kind == "core" for name in ("take-manifest.json", "take-receipt.json"))
        assert store.verify(*ids).ok
        # A stale materialized overlay cannot replace compact core files.
        path.mkdir(parents=True, exist_ok=True)
        (path / "scene.html").write_text("stale overlay")
        assert validate_manifest(server, *ids) == report
    evidence(f"manifest-{int(compact)}", report)
    real = server.revision_bytes
    for file in ("scene.html", "take-manifest.json", "scene.json"):
        def corrupt(p):
            return b"{}" if p == path/file else real(p)
        with monkeypatch.context() as patch:
            patch.setattr(server, "revision_bytes", corrupt)
            with pytest.raises(Refused) as invalid:
                validate_manifest(server, *ids)
            assert invalid.value.take_error["code"] == "INVALID_MANIFEST"
        assert server.revision_bytes(path/"scene.json") == saved
    monkeypatch.setattr(server.take_plan, "COMPILER", "future")
    with pytest.raises(Refused, match="incompatível"):
        validate_manifest(server, *ids)
    assert call(data) == receipt


def test_legacy_read_and_protected_actor(workspace):
    from take_commit import validate_manifest
    from test_take_plan import LOCK, EVENT, PAUSE
    root, compact = workspace
    seed(root, compact)
    assert validate_manifest(server, "estacao", "plataforma", REV)["status"] == "legacy"
    data = authorize(args("Gesto", [EVENT, dict(PAUSE, actor="parceiro", channel="upper_body")], [LOCK], SCENE))
    result = call(dict(data, plan_hash="0"*64, operation_id="actor"))
    assert not result["applied"] and result["error"]["code"] == "CHANNEL_CONFLICT"
    assert server.latest_revision("estacao", "plataforma").name == REV


def test_frozen_track_reopened_and_rechecked(workspace):
    from hashlib import sha256
    from take_commit import validate_manifest
    root, compact = workspace
    raw = Path("examples/extreme-queda.json").read_bytes()
    frozen = subprocess.check_output(["node", "scripts/simulate-drop.mjs", "examples/extreme-queda.json"])
    checksum = sha256(frozen).hexdigest()
    meta = dict(project="estacao", scene_id="plataforma", revision=REV, created_at="2026-01-01",
                physics=dict(poses_sha256=checksum))
    files = {"scene.json": raw, "physics-poses.json": frozen, "revision.json": json.dumps(meta).encode()}
    _install(root, compact, meta, files)
    data = proposal(SCENE)
    receipt = call(data)
    assert receipt["applied"], receipt
    ids = ("estacao", "plataforma", receipt["revision"])
    path = server.revision_path(*ids)
    assert server.revision_bytes(path/"physics-poses.json") == frozen
    manifest = validate_manifest(server, *ids)["manifest"]
    assert manifest["tracks"]["physics"] == checksum == manifest["dependencies"]["tracks"]["physics"]
    evidence(f"frozen-{int(compact)}", manifest)


def _install(root, compact, meta, files):
    folder = root / "estacao"
    if compact:
        server.RevisionStore(folder/".history").commit("estacao", "plataforma", REV, files, metadata=meta)
    else:
        base = folder/"plataforma"/"revisions"/REV
        base.mkdir(parents=True)
        for name, value in files.items():
            (base/name).write_bytes(value)


def test_saved_defaults(workspace):
    root, compact = workspace
    meta = dict(project="estacao", scene_id="plataforma", revision=REV, created_at="2026-01-01")
    files = {"scene.json": b'{"name":"legado"}', "revision.json": json.dumps(meta).encode()}
    _install(root, compact, meta, files)
    receipt = call(proposal(SCENE))
    assert receipt["applied"], receipt
    path = server.latest_revision("estacao", "plataforma")
    spec = server.read_json(path/"scene.json")
    assert (spec["width"], spec["height"], spec["animation"]["frames"], spec["seed"]) == (1280,720,1,0)
    assert server.revision_bytes(server.revision_path("estacao", "plataforma", REV)/"scene.json") == files["scene.json"]


def test_http_scope_survives_app_restart(workspace):
    import secrets
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client
    from chat_http import create_app, HTTPSettings

    root, compact = workspace
    data = proposal()

    async def invoke(token):
        registry = type(server.mcp)("test", tools=server.mcp._tool_manager.list_tools())
        app = create_app(HTTPSettings(token=token), connection=registry)
        async with app.router.lifespan_context(app):
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app),
                                         headers={"Authorization": "Bearer " + token}) as http:
                async with streamable_http_client("http://localhost:8000/mcp", http_client=http,
                                                  terminate_on_close=False) as streams:
                    async with ClientSession(*streams, read_timeout_seconds=30) as client:
                        await client.initialize()
                        result = await client.call_tool("apply_low_poly_take", data)
                        assert not result.is_error
                        return result.structured_content

    a, b = secrets.token_hex(32), secrets.token_hex(32)
    first = asyncio.run(invoke(a))
    assert first["applied"] and asyncio.run(invoke(a)) == first
    other = asyncio.run(invoke(b))
    assert other["applied"] and other["scene_id"] != first["scene_id"]
    assert all(token.encode() not in p.read_bytes() for p in root.rglob("*") if p.is_file() for token in (a,b))
    evidence(f"http-{int(compact)}", dict(recovered=True, separate=True, credentials_found=False,
                                          revisions=[first["revision"], other["revision"]]))


def test_conflicting_creators_in_different_processes(workspace):
    from concurrent.futures import ThreadPoolExecutor
    root, compact = workspace
    inputs = [proposal(), proposal(data=args("Nublado", [dict(LIGHT, preset="overcast")]))]
    with ThreadPoolExecutor(max_workers=2) as pool:
        answers = list(pool.map(process, inputs, ["race", "race"]))
    assert [a["error"]["code"] for a in answers if not a["applied"]] == ["OPERATION_CONFLICT"]
    winner, = [a for a in answers if a["applied"]]
    assert len(list(server.published_revisions("estacao"))) == 1
    assert call(inputs[answers.index(winner)]) == winner
    evidence(f"conflicting-race-{int(compact)}", answers)


def test_new_scene_no_id_before_publication_and_retry_failed_key(workspace, monkeypatch):
    root, compact = workspace
    data = proposal()
    folder = root / "estacao"
    def stop(*args, **kwargs):
        assert not any(not path.name.startswith(".") for path in folder.iterdir())
        raise RuntimeError("interrupted")
    with monkeypatch.context() as patch:
        patch.setattr(server, "run_node", stop)
        assert call(data)["error"]["code"] == "BUILD_FAILED"
    assert not list(server.published_revisions("estacao"))
    assert call(data)["applied"]
    assert len(list(server.published_revisions("estacao"))) == 1


def test_protected_identity_revalidated_after_preview(workspace, monkeypatch):
    from test_directed_scene import fixture
    root, compact = workspace
    meta = dict(project="estacao", scene_id="plataforma", revision=REV, created_at="2026-01-01")
    scene = server.prepare_choreography(server.SceneSpec.model_validate(fixture()))
    files = {"scene.json": scene.model_dump_json().encode(), "revision.json": json.dumps(meta).encode()}
    _install(root, compact, meta, files)
    data = proposal(SCENE)
    real = server.take_commit.Prepared.revalidate
    def change_model(prepared, api, spec):
        spec.objects[0].actor.model = "universal_pro"
        return real(prepared, api, spec)
    with monkeypatch.context() as patch:
        patch.setattr(server.take_commit.Prepared, "revalidate", change_model)
        refusal = call(data)
        assert not refusal["applied"] and refusal["error"]["code"] == "IDENTITY_PROTECTED"
        assert server.latest_revision("estacao", "plataforma").name == REV
    receipt = call(data)
    assert receipt["applied"], receipt
    final = server.read_json(server.latest_revision("estacao", "plataforma") / "scene.json")
    assert final["choreography"]["identities"] == scene.choreography.identities
    assert final["direction"] == scene.direction.model_dump(mode="json")
    evidence(f"protected-{int(compact)}", dict(rejected_mutation=True, revision=receipt["revision"],
                                               identities=sorted(scene.choreography.identities)))


def test_invalid_manifest_on_disk_preserves_scene(workspace):
    import sqlite3
    from take_commit import validate_manifest
    from take_rehearsal import Refused
    root, compact = workspace
    request = proposal()
    answer = call(request)
    ids = ("estacao", answer["scene_id"], answer["revision"])
    path = server.revision_path(*ids)
    before = server.revision_bytes(path / "scene.json")
    if compact:
        store, record = server.stored_revision(path)
        digest = record.files["take-manifest.json"].sha256
        with sqlite3.connect(store.db_path) as db:
            assert db.execute("UPDATE blobs SET data=x'00' WHERE sha256=?", (digest,)).rowcount == 1
    else:
        (path / "take-manifest.json").write_text("{}")
    with pytest.raises(Refused) as error:
        validate_manifest(server, *ids)
    assert error.value.take_error["code"] == "INVALID_MANIFEST"
    assert server.revision_bytes(path / "scene.json") == before
    assert call(request) == answer
    assert len(list(server.published_revisions("estacao"))) == 1
    evidence(f"tamper-{int(compact)}", dict(error=error.value.take_error, intact_scene=True,
                                            original_receipt=True))


def test_appearance_and_diagnostic_only_performance(workspace):
    from test_take_plan import EVENT, PAUSE
    root, compact = workspace
    unresolved = dict(NEW, scene=dict(NEW["scene"], insertion_appearance="ask"))
    assert call(proposal(unresolved))["error"]["code"] == "DECISION"
    suggestion = proposal(data=args("Gesto", [EVENT, PAUSE]))
    assert call(suggestion)["error"]["code"] == "UNSUPPORTED_CAPABILITY"
    assert not root.exists()
    data = proposal(data=args("Crie", [dict(type="stage", element=dict(id="mesa", kind="cube"))]))
    receipt = call(data)
    assert receipt["applied"] and receipt["diff"][0]["after"]["appearance"] == "color"


def scene_basis(receipt):
    return dict(kind="scene", scene_id=receipt["scene_id"], base_revision=receipt["revision"])


@pytest.mark.parametrize("base,mode", [("color", "clay"), ("clay", "color")])
def test_insertion_fidelity(workspace, base, mode, monkeypatch):
    import take_plan
    import take_rehearsal
    from take_spec import TakeRequest

    objects = [dict(id="caixa", kind="cube"), dict(id="outra", kind="cube", appearance=base)]
    basis = dict(NEW, scene=dict(NEW["scene"], objects=objects, appearance=base, insertion_appearance=mode))
    for key, ops in [("create", [LIGHT]), ("extend", [
        dict(type="stage", element=dict(obj, id="nova-" + obj["id"])) for obj in objects
    ])]:
        data = args("Insira as caixas", ops, basis=basis)
        op = proposal(key=key, data=data)
        result = server.plan_low_poly_take(**data)
        if key == "create":
            with monkeypatch.context() as old:
                old.setattr(take_plan, "COMPILER", "take/1.8")
                stale = proposal(key="old", data=data)
            assert call(stale)["error"]["code"] == "HASH_MISMATCH"
            assert [o["appearance"] for o in result["basis"]["scene"]["objects"]] == [mode, base]
        else:
            assert [o["after"]["appearance"] for o in result["diff"]] == [mode, base]
            assert [o["element"]["appearance"] for o in result["operations"]] == [mode, base]
        rehearsal = take_rehearsal.proposed(server, TakeRequest(**data), op["plan_hash"],
                                             take_plan.capabilities(server.mcp))["sources"]["proposal"]["scene"]
        receipt = call(op)
        assert receipt["applied"] and result["diff"] == receipt["diff"]
        path = server.revision_path("estacao", receipt["scene_id"], receipt["revision"])
        saved = server.read_json(path / "scene.json")
        assert rehearsal["objects"] == saved["objects"]
        assert [o["appearance"] for o in saved["objects"]] == [mode, base] * (1 if key == "create" else 2)
        evidence(f"insertion-{int(workspace[1])}-{mode}-{key}", dict(plan=result, receipt=receipt))
        basis = scene_basis(receipt)


def test_coverage_without_direction(workspace):
    from test_take_plan import EVENT, CAMERA, PAUSE
    import cinematic_timeline as timeline
    import take_plan

    window = dict(first=79, last=79)
    rule = dict(actor="viajante", event="escuta", camera="camera:ela", anchor="head",
                visibility="required", interval=window)
    coverage = dict(type="coverage", **rule)
    first = proposal(data=args("Escuta", [EVENT, coverage, coverage]))
    receipt = original = call(first)
    for change in [None, LIGHT, CAMERA]:
        if change:
            receipt = call(proposal(key=change["type"], data=args("Ajuste", [change], basis=scene_basis(receipt))))
        assert receipt["applied"], receipt
        ids = "estacao", receipt["scene_id"], receipt["revision"]
        assert server.take_commit.validate_manifest(server, *ids)["status"] == "valid"
        scene = server.read_json(server.revision_path(*ids) / "scene.json")
        assert not scene.get("direction") and scene["choreography"]["plan"]["coverage"] == [rule]
        assert receipt["manifest"]["coverage"] == [rule]
        assert receipt["manifest"]["dependencies"]["coverage_sha256"] == take_plan.digest([rule])
        if not change:
            objects = scene["objects"]
            assert [item["type"] for item in receipt["manifest"]["operations"]] == ["event", "coverage"]
        assert scene["objects"] == objects
    timeline.save(server, "estacao", 0, [timeline.Clip(scene_id=ids[1], revision=ids[2],
                                                       first=1, last=120, camera_id="ela")])
    verify = """
import json, sys, server
sys.path.insert(0, "tests")
from test_take_rehearsal import finish, check
targets = [dict(kind="revision", scene_id=sys.argv[1], revision=sys.argv[2]), dict(kind="timeline", version=1)]
reports = [finish(check(t, images=images, intervals=[dict(first=79,last=79)]))["result"]
           for t in targets for images in (False,True)]
print(json.dumps(reports))
"""
    reports = json.loads(subprocess.check_output([sys.executable, "-c", verify, *ids[1:]], timeout=120))
    evidence(f"coverage-{int(workspace[1])}", dict(reports=reports, receipt=receipt))
    for i, report in enumerate(reports):
        if i % 2 == 0:
            assert report["technical"] == "not_run" and not report["captures"]
        else:
            assert report["technical"] != "not_run" and {c["frame"] for c in report["captures"]} == {79}
        assert report["windows"] and all(w["rule"]["event"] == "escuta" for w in report["windows"])
    assert process(first) == original
    adopted = proposal(key="direct", data=args("Atue", [dict(PAUSE, channel="upper_body")], basis=scene_basis(receipt)))
    directed = call(adopted)
    assert directed["applied"] and directed["manifest"]["coverage"] == [rule]
    assert directed["manifest"]["channels"]


@pytest.mark.parametrize("can_win_tie", [False, True])
def test_legacy_coarse_marker(tmp_path, monkeypatch, can_win_tie):
    import time
    root = tmp_path / "obra"
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    marker = seed(root) / "plataforma" / "revisions" / REV / "revision.json"
    if not can_win_tie:
        server.write_json(marker, dict(server.read_json(marker), created_at="2099-01-01"))
    stamp = int(time.time()) + 300
    os.utime(marker, (stamp, stamp))
    before = marker.read_bytes(), marker.stat().st_mtime_ns
    request = proposal(SCENE)
    real = os.utime

    def coarse(path, *args, **kw):
        if Path(path).name == "revision.json" and "ns" in kw:
            return real(path, (stamp, stamp))
        return real(path, *args, **kw)

    with monkeypatch.context() as patch:
        patch.setattr(os, "utime", coarse)
        receipt = call(request)
    assert (marker.read_bytes(), marker.stat().st_mtime_ns) == before
    assert len(list(server.published_revisions("estacao"))) == 1 + can_win_tie
    head = server.latest_revision("estacao", "plataforma").name
    if can_win_tie:
        assert receipt["applied"] and head == receipt["revision"]
        store = server.RevisionStore(marker.parents[3] / ".history")
        assert store.import_project(marker.parents[3], "estacao").heads["estacao/plataforma"] == head
        assert call(request) == receipt
    else:
        assert receipt["error"]["code"] == "HEAD_ORDER" and head == REV
    evidence(f"coarse-{int(can_win_tie)}", dict(head=head, result=receipt))


@pytest.mark.parametrize("phase", ["before", "after", "unreadable", "resync"])
def test_storage_recovery(workspace, monkeypatch, phase):
    import sqlite3
    import take_commit
    root, compact = workspace
    request = proposal()
    events = []
    commit, sync = server.RevisionStore.commit, take_commit.sync_path
    read = server.RevisionStore.list

    def fail_commit(*args, **kwargs):
        if phase != "before":
            commit(*args, **kwargs)
        events.append("sqlite")
        raise sqlite3.OperationalError("I/O")

    def fail_list(*args, **kwargs):
        if events and phase == "unreadable":
            events.append("list")
            raise sqlite3.OperationalError("unavailable")
        return read(*args, **kwargs)

    def fail_sync(path):
        if ((phase == "before" and path.name == "revision.json") or
                (phase != "before" and path.name == "revisions")):
            events.append(path.name)
            if len(events) == 1 or phase == "resync":
                raise OSError("I/O")
        return sync(path)

    lookup = take_commit.Operation.lookup
    def fail_lookup(self, api):
        if events and phase == "unreadable":
            events.append("lookup")
            raise OSError("unavailable")
        return lookup(self, api)

    with monkeypatch.context() as patch:
        if compact:
            if phase == "resync":
                def unavailable(*args, **kwargs):
                    events.append("get")
                    raise sqlite3.OperationalError("get unavailable")
                patch.setattr(server.RevisionStore, "get", unavailable)
            else:
                patch.setattr(server.RevisionStore, "commit", fail_commit)
                patch.setattr(server.RevisionStore, "list", fail_list)
        else:
            patch.setattr(take_commit, "sync_path", fail_sync)
            patch.setattr(take_commit.Operation, "lookup", fail_lookup)
        answer = call(request)
    assert events
    published = list(server.published_revisions("estacao"))
    assert len(published) == int(phase != "before")
    if phase == "before":
        assert answer["applied"] is False
    elif phase == "unreadable" or phase == "resync" and not compact:
        assert answer["applied"] is None and answer["error"]["code"] == "PERSISTENCE_UNCERTAIN"
        assert "mesma chave" in answer["error"]["message"] and len(events) == 2
    else:
        assert answer["applied"]
        if not compact:
            assert events == ["revisions", "revisions"]
    retry = process(request)
    assert retry["applied"] and len(list(server.published_revisions("estacao"))) == 1
    if published:
        assert server.read_json(published[0] / "take-receipt.json") == retry
    if answer["applied"]:
        assert answer == retry
    evidence(f"storage-{int(compact)}-{phase}", dict(events=events, result=answer, retry=retry))


@pytest.mark.parametrize("field", ["key", "digest", "marker", "receipt", "manifest_only"])
def test_corrupt_binding(workspace, field):
    import sqlite3
    import take_commit
    from take_rehearsal import Refused
    root, compact = workspace
    request = proposal()
    answer = call(request)
    ids = ("estacao", answer["scene_id"], answer["revision"])
    path = server.revision_path(*ids)
    meta = server.read_json(path / "revision.json")
    if field in ("key", "digest"):
        text = meta["take"][field]
        meta["take"][field] = ("0" if text[0] != "0" else "1") + text[1:]
    file = "revision.json" if field == "marker" else take_commit.RECEIPT
    if compact:
        store, record = server.stored_revision(path)
        with sqlite3.connect(store.db_path) as db:
            if field in ("key", "digest"):
                db.execute("UPDATE revisions SET metadata=?", (json.dumps(meta),))
            elif field == "manifest_only":
                db.execute("DELETE FROM files WHERE path IN ('revision.json', 'take-receipt.json')")
            else:
                assert db.execute("UPDATE blobs SET data=x'00' WHERE sha256=?",
                                  (record.files[file].sha256,)).rowcount == 1
    elif field in ("key", "digest"):
        server.write_json(path / "revision.json", meta)
    else:
        (path / file).unlink()
        if field == "manifest_only":
            (path / "revision.json").unlink()
    with pytest.raises(Refused) as invalid:
        take_commit.validate_manifest(server, *ids)
    assert invalid.value.take_error["code"] == "INVALID_MANIFEST"
    retry = process(request)
    assert retry["error"]["code"] == "INVALID_RECEIPT" and "scene_id" not in retry
    assert len(list(server.published_revisions("estacao"))) == int(compact or field not in {"marker", "manifest_only"})
    assert not any(d.name != ids[1] for d in (root / "estacao").iterdir() if not d.name.startswith("."))
    evidence(f"damaged-{int(compact)}-{field}", dict(retry=retry, manifest=invalid.value.take_error))


@pytest.mark.parametrize("explicit", [False, True])
def test_saved_carry(workspace, monkeypatch, explicit):
    from hashlib import sha256
    root, compact = workspace
    raw = json.loads(Path("examples/extreme-transporte.json").read_text())
    if not explicit:
        del raw["physics_carry"]["lift"]
    spec = root.parent / "source.json"
    spec.write_text(json.dumps(raw))
    poses = subprocess.check_output(["node", "scripts/simulate-drop.mjs", str(spec)])
    checksum = sha256(poses).hexdigest()
    meta = dict(project="estacao", scene_id="plataforma", revision=REV, created_at="2026-01-01",
                physics=dict(poses_sha256=checksum))
    _install(root, compact, meta, {"revision.json": json.dumps(meta).encode(),
                                  "scene.json": spec.read_bytes(), "physics-poses.json": poses})
    real = server.run_node
    def guard(*args, **kwargs):
        assert args[0] == "build-preview.mjs" and "--physics" in args
        return real(*args, **kwargs)
    with monkeypatch.context() as patch:
        patch.setattr(server, "run_node", guard)
        receipt = call(proposal(SCENE))
        assert receipt["applied"], receipt
        path = server.latest_revision("estacao", "plataforma")
        saved = server.read_json(path / "scene.json")
        assert ("lift" in saved["physics_carry"]) == explicit
        assert saved["physics_carry"].get("lift", .16) == (.04 if explicit else .16)
        assert server.revision_bytes(path / "physics-poses.json") == poses
        assert server.take_commit.validate_manifest(server, "estacao", "plataforma", path.name)["status"] == "valid"
    if not explicit:
        server.build_revision("estacao", "nova", server.SceneSpec.model_validate(raw))
        new = server.read_json(server.latest_revision("estacao", "nova") / "scene.json")
        assert new["physics_carry"]["lift"] == .04
    evidence(f"carry-{int(compact)}-{int(explicit)}", dict(stored=saved["physics_carry"], poses=checksum,
                                                         receipt=receipt))


def test_edit_routing_validates_fingerprint_and_version(workspace):
    from take_plan import http_connection
    from test_take_plan import TIMELINE, CUT
    root, compact = workspace
    folder = seed(root, compact)
    request = proposal(data=args("Editar", [CUT], basis=TIMELINE))
    wrong = dict(request, plan_hash="0"*64)
    current = call(request)
    mismatch = call(wrong)
    assert current["status"] == "editing_only" and mismatch["error"]["code"] == "HASH_MISMATCH"
    limited = type(server.mcp)("limited", tools=[t for t in server.mcp._tool_manager.list_tools()
                                                if t.name != "save_low_poly_timeline"])
    token = http_connection.set(limited)
    try:
        assert call(request)["error"]["code"] == "UNSUPPORTED_CAPABILITY"
    finally:
        http_connection.reset(token)
    server.cinematic_timeline.save(server, "estacao", 7, [])
    saved = (folder / ".timeline.json").read_bytes()
    errors = [call(request), call(wrong)]
    assert all(r["error"]["code"] == "STALE_BASE" and r["current"]["version"] == 8 for r in errors)
    assert (folder / ".timeline.json").read_bytes() == saved
    assert len(list(server.published_revisions("estacao"))) == 1
    evidence(f"edits-{int(compact)}", dict(routed=current, mismatch=mismatch, stale=errors))


def test_storage_unavailable_before_retry(workspace, monkeypatch):
    import sqlite3
    import take_commit
    root, compact = workspace
    request = proposal()
    receipt = call(request)
    failure = sqlite3.OperationalError if compact else OSError
    attempts = []
    def unavailable(*args, **kwargs):
        attempts.append("read")
        raise failure("unavailable")
    with monkeypatch.context() as patch:
        patch.setattr(take_commit.Operation, "lookup", unavailable)
        unknown = call(request)
        assert attempts == ["read", "read"]
        assert unknown["error"]["code"] == "PERSISTENCE_UNCERTAIN" and unknown["applied"] is None
    assert process(request) == receipt and len(list(server.published_revisions("estacao"))) == 1
    evidence(f"unavailable-{int(compact)}", dict(answer=unknown, attempts=attempts, recovered=True))


def _project_bytes(root):
    from hashlib import sha256
    return {str(p.relative_to(root)): sha256(p.read_bytes()).hexdigest()
            for p in root.rglob("*") if p.is_file()}


@pytest.mark.parametrize("damage", ["none", "inline", "tail", "deleted_scene", "wrong_type",
                                    "missing_html_piece", "bad_html_piece", "text_html_piece"])
def test_compact_shared_take_integrity(tmp_path, monkeypatch, damage):
    import sqlite3
    from take_rehearsal import Refused
    root = tmp_path / "obra"
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "1")
    light = dict(LIGHT, preset="overcast")
    create = proposal(key="original")
    other = proposal(key="other", data=args("Outra luz", [light]))
    if damage.endswith("_html_piece"):
        # A different light produces a new HTML parent sharing the same head.
        other = create
    a = call(create)
    b = a if other is create else call(other)
    ids = "estacao", a["scene_id"], a["revision"]
    other_ids = "estacao", b["scene_id"], b["revision"]
    store, record = server.stored_revision(server.revision_path(*other_ids))
    scene = record.files["scene.json"].sha256
    request = proposal(key="new", data=args("Ajustar", [light], basis=scene_basis(a)))
    prior = server.revision_bytes(server.revision_path(*ids) / "scene.json")
    with sqlite3.connect(store.db_path) as db:
        tail = db.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256=? ORDER BY idx DESC LIMIT 1",
                          (record.files["scene.html"].sha256,)).fetchone()[0]
        if damage in ("deleted_scene", "wrong_type") or damage.endswith("_html_piece"):
            digest = scene
            if damage.endswith("_html_piece"):
                digest = db.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256=? AND idx=0",
                                    (record.files["scene.html"].sha256,)).fetchone()[0]
            if damage in ("deleted_scene", "missing_html_piece"):
                assert db.execute("DELETE FROM blobs WHERE sha256=?", (digest,)).rowcount == 1
            else:
                value = b"ff" if damage == "bad_html_piece" else "abc"
                assert db.execute("UPDATE blobs SET data=? WHERE sha256=?", (value, digest)).rowcount == 1
        elif damage == "inline":
            raw = bytearray(db.execute("SELECT data FROM blobs WHERE sha256=?", (scene,)).fetchone()[0])
            raw[len(raw)//2] ^= 1
            db.execute("UPDATE blobs SET data=? WHERE sha256=?", (bytes(raw), scene))
        elif damage == "tail":
            obj = store._object(tail)
            raw = bytearray(obj.read_bytes())
            raw[len(raw)//2] ^= 1
            obj.write_bytes(raw)
    db.close()
    before = _project_bytes(root)
    initial_count = len(store.list(ids[0]))
    answer = call(request)
    assert server.apply_low_poly_take(**request) == answer
    again = process(request)
    if damage == "none":
        assert again == answer and answer["applied"]
        new = (*ids[:2], answer["revision"])
        assert store.head(*ids[:2]) == new[2] and store.verify(*new).ok
        assert server.take_commit.validate_manifest(server, *new)["status"] == "valid"
        assert store.get(*new).files["scene.json"].sha256 == scene
        assert store.read_file(*new, "scene.json") == store.read_file(*other_ids, "scene.json")
        assert store.get(*new).files["scene.html"].sha256 == record.files["scene.html"].sha256
    else:
        for refusal in [answer, again]:
            assert refusal["error"]["code"] == "INVALID_REVISION" and refusal["applied"] is False
            assert "revision" not in refusal
        assert store.head(*ids[:2]) == ids[2] and len(store.list(ids[0])) == initial_count
        assert process(other) == b  # the old receipt is historical, not a fresh validation
        with pytest.raises(Refused) as err:
            server.take_commit.validate_manifest(server, *other_ids)
        assert err.value.take_error["code"] == "INVALID_MANIFEST"
        assert _project_bytes(root) == before
    if damage != "tail" and not damage.endswith("_html_piece"):
        assert store.verify(*ids).ok and server.take_commit.validate_manifest(server, *ids)["status"] == "valid"
    assert prior == server.revision_bytes(server.revision_path(*ids) / "scene.json")
    evidence("shared-" + damage, dict(result=answer, restart=again, head=store.head(*ids[:2]),
                                      previous=ids, other=other_ids, before=before, after=_project_bytes(root),
                                      initial_count=initial_count, final_count=len(store.list(ids[0]))))


@pytest.mark.parametrize("damage", ["missing", "empty", "invalid", "clean"])
def test_compact_index_restart(tmp_path, monkeypatch, damage):
    root = tmp_path / "obra"
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "1")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    request = proposal()
    confirmed = call(request)
    assert confirmed["applied"]
    store = server.history("estacao")
    assert server.history("estacao") is store
    if damage == "missing":
        store.db_path.unlink()
    elif damage == "empty":
        store.db_path.write_bytes(b"")
    elif damage == "invalid":
        store.db_path.write_bytes(b"invalid history" * 100)
    before = _project_bytes(root)
    answers = [call(request), process(request)]
    server.open_revision_store.cache_clear()
    answers.extend([call(request), process(request)])
    for result in answers:
        if damage == "clean":
            assert result == confirmed
        else:
            assert result["error"]["code"] == "INVALID_REVISION" and result["applied"] is False
            assert "scene_id" not in result
    assert before == _project_bytes(root)
    evidence("index-" + damage, dict(before=before, after=_project_bytes(root),
                                     original=confirmed["scene_id"], answers=answers))
