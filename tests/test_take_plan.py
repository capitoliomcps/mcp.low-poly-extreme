"""take/1 through the MCP adapter and the detached compiler."""

import asyncio
from copy import deepcopy
import json
from pathlib import Path
import sqlite3

from mcp.server.mcpserver.exceptions import ToolError
from pydantic import ValidationError
import pytest

import server
from revision_store import RevisionStore
from take_plan import compile_take, read_inputs, capabilities
from take_spec import TakeRequest


REV = "0123456789ab"
SCENE = {"kind": "scene", "scene_id": "plataforma", "base_revision": REV}
TIMELINE = {"kind": "timeline", "expected_version": 7}
VIEW = {"location": [0, -6, 1], "target": [0, 0, 1], "lens": 50}
INITIAL = {"name": "estacao", "animation": {"frames": 240, "fps": 24}, "camera": VIEW,
           "cameras": [dict(VIEW, id="ela", name="Viajante")],
           "insertion_appearance": "color",
           "objects": [{"id": "viajante", "kind": "actor", "actor": {"model": "universal_female"}},
                       {"id": "parceiro", "kind": "actor", "actor": {"model": "universal_pro"}}]}
NEW = {"kind": "new", "scene": INITIAL}
EVENT = {"type": "event", "event": {
    "id": "escuta", "title": "A pausa", "setup_at": 3, "at": 3.25, "resolve_at": 3.5,
    "participants": ["object:viajante", "object:parceiro"],
    "preparation": "Ele chama.", "action": "Ela espera.", "aftermath": "Ela decide responder."}}
PAUSE = {"type": "perform", "event": "escuta", "actor": "viajante", "clip": "ual1/Idle_Loop",
         "interval": {"first": 73, "last": 84}}
LIGHT = {"type": "light", "preset": "golden_hour"}
CAMERA = {"type": "camera", "target": "camera:ela", "lens": 85}
CUT = {"type": "roll_cut", "before_clip": 3, "output_frame": 97}
LOCK = {"target": "object:parceiro", "channel": "actor"}
LENS = {"target": "camera:ela", "channel": "lens"}


def args(request, operations, preserve=(), basis=NEW, **record):
    brief = {"action": "plan", "intent": "Conferir a leitura da ação."}
    return dict(project="estacao", basis=basis, operations=operations, preserve=list(preserve),
                record=dict(request=request, brief=brief, **record))


def plan(*values, **options):
    return server.plan_low_poly_take(**args(*values, **options))


def snapshot(root):
    return {str(p.relative_to(root)): p.read_bytes() if p.is_file() else None for p in root.rglob("*")}


@pytest.fixture(autouse=True)
def workspace(tmp_path, monkeypatch):
    root = tmp_path / "obra"
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(root))
    server.open_revision_store.cache_clear()
    yield root
    server.open_revision_store.cache_clear()


def seed(root, compact=False):
    project = root / "estacao"
    metadata = {"project": "estacao", "scene_id": "plataforma", "revision": REV, "created_at": "2026-01-01"}
    files = {"scene.json": json.dumps(INITIAL).encode(), "revision.json": json.dumps(metadata).encode()}
    if compact:
        RevisionStore(project/".history").commit("estacao", "plataforma", REV, files, metadata=metadata)
    else:
        folder = project / "plataforma" / "revisions" / REV
        folder.mkdir(parents=True)
        for name, data in files.items():
            (folder/name).write_bytes(data)
    clips = [dict(scene_id="plataforma", revision=REV, first=a, last=b, camera_id=cam)
             for a, b, cam in [(1, 48, None), (49, 72, None), (73, 144, "ela"), (145, 240, None)]]
    (project/".timeline.json").write_text(json.dumps(dict(version=7, clips=clips)))
    return project


@pytest.mark.parametrize("compact", [False, True])
def test_nothing_written_even_with_cold_compact_history(workspace, compact):
    seed(workspace, compact)
    original = snapshot(workspace)
    discussion = server.DirectionBrief(action="discuss", intent="Discutir a hesitação.")
    server.plan_low_poly_direction("O que acha?", "estacao", "plataforma", REV, discussion)
    assert snapshot(workspace) == original
    result = plan("Faça ela hesitar. Não mexa nele.", [EVENT, PAUSE], [LOCK], SCENE)
    assert result["status"] == "planned", result
    assert {change["channel"] for change in result["diff"]} == {"event", "pose", "time"}
    assert {rule["channel"] for rule in result["preserve"]} == {"identity", "pose", "time", "path"}
    assert all(d["target"] != "object:parceiro" for d in result["diff"])
    assert snapshot(workspace) == original
    result = plan("Atrase o corte.", [CUT], ["world", "cameras", "lighting", "total_frames"], TIMELINE)
    assert result["status"] == "planned"
    assert not result["applied"]
    [change] = result["diff"]
    assert change["target"] == "timeline" and change["channel"] == "edit"
    assert change["before"] == dict(last=72, first=73, output_frame=73)
    assert change["after"] == dict(last=96, first=97, output_frame=97)
    assert change["interval"] == {"first": 73, "last": 96}
    assert snapshot(workspace) == original


@pytest.mark.parametrize("problem", ["missing_objects", "schema", "version", "wal", "missing_database"])
def test_incomplete_history_never_migrates_or_repairs(workspace, problem):
    project = seed(workspace, True)
    root = project/".history"
    writer = server.open_revision_store(root)
    if problem == "missing_objects":
        writer.objects.rmdir()
    elif problem == "missing_database":
        writer.db_path.unlink()
    else:
        connection = sqlite3.connect(writer.db_path)
        if problem != "wal":
            connection.execute("DROP TABLE blob_parts" if problem == "schema" else "PRAGMA user_version=99")
            connection.close()
        else:
            connection.execute("BEGIN IMMEDIATE")
    original = snapshot(project)
    try:
        with pytest.raises(server.Refusal, match="[Hh]istórico"):
            server.plan_low_poly_direction("Só discuta.", "estacao", "plataforma", REV)
        with pytest.raises(server.Refusal, match="[Hh]istórico"):
            plan("Mude a luz.", [LIGHT], basis=SCENE)
        assert snapshot(project) == original
        assert server.open_revision_store(root) is writer
    finally:
        if problem == "wal":
            connection.close()
    if problem == "schema":
        server.open_revision_store.cache_clear()
        reopened = server.open_revision_store(root)
        reopened.commit("estacao", "plataforma", "111111111111", {"scene.json": b"{}"}, expected_head=REV)
        assert reopened.head("estacao", "plataforma") == "111111111111"


def test_approved_stale_missing_and_orphaned_references(workspace):
    assert plan("Planeje a luz.", [LIGHT])["status"] == "planned"
    assert not workspace.exists()
    project = seed(workspace)
    for basis in (dict(SCENE, base_revision="123456789abc"), dict(TIMELINE, expected_version=6)):
        result = plan("Atrase o corte.", [CUT], basis=basis)
        assert result["status"] == "conflict"
        assert result["issues"][0]["found"] in (7, REV)
    (project/".scene-catalog.json").write_text(json.dumps({
        "version": 1, "order": [], "titles": {}, "archived": [], "approved": {"plataforma": {"revision": REV}}}))
    assert plan("Só a luz.", [LIGHT], basis=SCENE)["issues"][0]["code"] == "SCENE_LOCKED"
    assert plan("Atrase o corte.", [CUT], basis=TIMELINE)["status"] == "planned"
    for ops in ([PAUSE], [EVENT, dict(PAUSE, actor="fantasma")], [dict(CAMERA, target="camera:ausente")],
                [dict(EVENT, event=dict(EVENT["event"], participants=["object:ninguem"]))]):
        assert plan("Só proponha.", ops)["status"] == "blocked"
    assert plan("Sem zoom.", [LIGHT], [dict(LENS, target="camera:ausente")])["status"] == "blocked"


def test_no_zoom_and_no_motion_block_only_conflicting_operations():
    result = plan("Aproxime, sem zoom.", [CAMERA, dict(CAMERA, lens=None, location=[0, -4, 1])], [LENS])
    assert result["status"] == "needs_clarification" and result["question"].count("?") == 1
    assert [c["channel"] for c in result["diff"]] == ["location"]
    assert result["plan_hash"] is None
    result = plan("Ele hesita. Não mexa nele. Luz de tarde.", [EVENT, dict(PAUSE, actor="parceiro"), LIGHT], [LOCK])
    assert result["issues"][0]["operation"] == 2
    assert [op["type"] for op in result["operations"]] == ["event", "light"]
    assert "iluminação global" in result["warnings"][0]
    result = plan("Conserve o começo.", [EVENT, dict(PAUSE, actor="parceiro")],
                  [dict(LOCK, interval={"first": 1, "last": 72})])
    assert result["status"] == "planned"
    cue = {"at": 3.25, "target": "object:parceiro", "location": [1, 2, 0]}
    assert plan("Não mexa nele.", [dict(EVENT, event=dict(EVENT["event"], cues=[cue]))],
                [LOCK])["issues"][0]["channel"] == "path"


def test_decisive_question_uses_participants_and_scope():
    op = dict(PAUSE, actor={"candidates": ["viajante", "parceiro"]})
    result = plan("Faça ela hesitar. Ajuste a luz.", [EVENT, op, LIGHT])
    assert result["status"] == "needs_clarification"
    assert result["question"].count("?") == 1 and "viajante" in result["question"]
    assert [issue["operation"] for issue in result["issues"]] == [2]
    assert result["diff"][-1]["target"] == "scene"
    one = dict(EVENT, event=dict(EVENT["event"], participants=["object:viajante"]))
    result = plan("Faça ela hesitar.", [one, op])
    assert not result["question"] and result["operations"][-1]["actor"] == "viajante"
    result = plan("Só a câmera.", [CAMERA, LIGHT], scope="camera")
    assert result["issues"][0]["code"] == "SCOPE" and len(result["diff"]) == 1
    request = args("Fique nela. Deixe o fim frio.", [CAMERA, LIGHT], question_at=2)
    request["record"]["brief"]["question"] = "Luz fria ou distância entre eles?"
    result = server.plan_low_poly_take(**request)
    assert result["question"] == request["record"]["brief"]["question"]
    assert result["operations"] == [CAMERA]


def test_proposal_only_never_overrides_legacy_identity_or_claims_contact_visibility():
    stage = {"type": "stage", "element": {"kind": "cube", "id": "grade"}}
    bind = {"type": "bind", "event": "escuta", "anchor": "left_hand", "actor": "parceiro",
            "interval": PAUSE["interval"], "surface": "grade"}
    coverage = {"type": "coverage", "actor": "viajante", "camera": "camera:ela", "anchor": "left_thumb_tip",
                "interval": PAUSE["interval"], "event": "escuta", "visibility": "required"}
    result = plan("Procure o sinal.", [stage, EVENT, bind, coverage])
    assert result["issues"][0]["code"] == "UNSUPPORTED_CAPABILITY"
    assert "bind" in result["cinema"]["operations"] and result["warnings"]
    assert result["operations"][-1]["type"] == "coverage"
    duplicate = dict(stage, element={"kind": "cube", "id": "viajante"})
    assert plan("Troque o corpo.", [duplicate])["issues"][0]["code"] == "IDENTITY_PROTECTED"
    pilot = plan("Conserve o gesto.", [EVENT, dict(PAUSE, clip="ual2/Yes")])
    assert pilot["status"] == "planned" and pilot["dependencies"]["resources"]["ual2/Yes"]
    for clip in ("ual2/Zombie_Idle_Loop", "ual1/Crouch_Bwd_R_Loop", "ual1/Walk_Formal_Loop"):
        denied = plan("Conserve o gesto.", [EVENT, dict(PAUSE, clip=clip)])
        assert denied["issues"][0]["code"] == "ASSET_UNAVAILABLE" and denied["plan_hash"] is None
    result = plan("Duas poses simultâneas.", [EVENT, PAUSE, dict(PAUSE, clip="ual1/Walk_Loop")])
    assert result["issues"][0]["code"] == "CHANNEL_CONFLICT"


def test_strict_contract_even_over_mcp():
    request = args("Mude a luz.", [LIGHT])
    for invalid in (dict(request, extra=1), dict(request, operations=[dict(LIGHT, path="/tmp/x")]),
                    dict(request, operations=[dict(PAUSE, clip="../x")]), dict(request, operations=[{"type": "apply"}]),
                    dict(request, project="../troca"), dict(request, basis=dict(SCENE, expected_version="7")),
                    dict(request, basis={"kind": "scene", "scene_id": "estacao"}),
                    dict(request, record={"request": "Oi", "brief": {"subtexto": "não"}})):
        with pytest.raises(ValidationError):
            TakeRequest(**invalid)
        with pytest.raises(ToolError):
            asyncio.run(server.mcp.call_tool("plan_low_poly_take", invalid))


def test_hash_depends_on_normalized_base_used_resources_and_constraints_only():
    raw = args("Faça ela hesitar.", [EVENT, PAUSE], [LOCK])
    req = TakeRequest(**raw)
    inputs = read_inputs(server, req, capabilities(server.mcp))
    before = deepcopy(inputs)
    first = compile_take(req, inputs)
    assert inputs == before
    assert req == TakeRequest(**raw)
    assert first["plan_hash"] and len(first["plan_hash"]) == 64
    inputs.resources["irrelevante"] = "outra impressao"
    inputs.cinema["note"] = "Mensagem traduzida com relógio e URL de exibição."
    reordered = json.loads(json.dumps(raw), object_pairs_hook=lambda pairs: dict(reversed(pairs)))
    reordered["record"]["request"] = "Let her hesitate."
    assert compile_take(TakeRequest(**reordered), inputs)["plan_hash"] == first["plan_hash"]
    for key in ("ual1", "universal_female", "universal_pro"):
        other = deepcopy(inputs)
        other.resources[key] = "0"*64
        assert compile_take(req, other)["plan_hash"] != first["plan_hash"]
    assert plan("Faça ela hesitar.", [EVENT, PAUSE])["plan_hash"] != first["plan_hash"]
    assert plan("Faça ela hesitar.", [EVENT, PAUSE], [LOCK],
                dict(NEW, scene=dict(INITIAL, width=1280)))["plan_hash"] != first["plan_hash"]


def test_roll_cut_restrictions_and_edit_candidates(workspace):
    project = seed(workspace)
    data = json.loads((project/".timeline.json").read_text())
    assert plan("Atrase o corte.", [dict(CUT, output_frame=145)], basis=TIMELINE)["status"] == "blocked"
    op = {"type": "edit", "clips": [data["clips"][0]]}
    assert plan("Encurte.", [op], basis=TIMELINE)["status"] == "planned"
    assert plan("Encurte sem encurtar.", [op], ["total_frames"], TIMELINE)["status"] == "needs_clarification"
    local = dict(op, clips=[dict(first=1, last=120, camera="camera")])
    assert plan("Corte.", [local], basis=dict(NEW, expected_version=7))["status"] == "planned"
    assert plan("Corte.", [local])["status"] == "blocked"
    result = plan("Só na montagem, faça ela hesitar.", [PAUSE, CUT], basis=TIMELINE)
    assert result["status"] == "needs_clarification" and result["operations"] == [CUT]
    for replacement in [dict(first=75), dict(transition="dissolve", transition_frames=5)]:
        other = deepcopy(data)
        other["clips"][2].update(replacement)
        (project/".timeline.json").write_text(json.dumps(other))
        assert plan("Atrase.", [CUT], basis=TIMELINE)["status"] == "blocked"


@pytest.mark.parametrize("clip, restriction", [
    ("ual1/Crawl_Fwd_Loop", "review"), ("ual1/Walk_Formal_Loop", "review"),
    ("ual1/Spell_Double_Shoot_Loop", "review"), ("ual2/Zombie_Idle_Loop", "review"),
    ("ual1/Crouch_Bwd_R_Loop", "isolated"),
])
def test_metadata_restrictions_survive_packaging(clip, restriction, monkeypatch):
    import take_plan
    original = Path.read_bytes
    reads = []

    def read_local(path):
        if path.suffix == ".glb":
            assert path.parent == Path(server.APP_DIR) / "web/assets"
            reads.append(path.name)
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", read_local)
    monkeypatch.setattr(take_plan, "UNIVERSAL_MOTIONS", take_plan.UNIVERSAL_MOTIONS | {clip.split("/")[1]})
    request = TakeRequest(**args("Faça ela hesitar.", [EVENT, dict(PAUSE, clip=clip)]))
    inputs = read_inputs(server, request, capabilities(server.mcp))
    inputs.resources[clip] = "f"*64
    inputs.clips[clip]["state"] = "packaged"
    inputs.clips[clip]["variants"]["in_place"]["state"] = "packaged"
    result = compile_take(request, inputs)
    assert result["status"] == "blocked" and result["plan_hash"] is None
    assert result["issues"][0]["restriction"] == restriction
    assert result["issues"][0]["resource"] == clip
    assert [op["type"] for op in result["operations"]] == ["event"]
    assert plan("Faça ela hesitar.", [EVENT, PAUSE])["status"] == "planned"
    assert set(reads) == set(take_plan.ASSETS.values())


def test_legacy_reviewed_motion_still_loads_but_cannot_be_added(workspace):
    project = seed(workspace)
    legacy = deepcopy(INITIAL)
    legacy["objects"][0]["actor"]["motion"] = "Crawl_Fwd_Loop"
    (project/"plataforma"/"revisions"/REV/"scene.json").write_text(json.dumps(legacy))
    assert plan("Só a luz.", [LIGHT], basis=SCENE)["status"] == "planned"
    assert plan("Proponha outra cena.", [LIGHT], basis=dict(NEW, scene=legacy))["status"] == "blocked"
    element = dict(legacy["objects"][0], id="outra")
    assert plan("Acrescente uma atriz.", [{"type": "stage", "element": element}])["status"] == "blocked"


def test_context_local_reader_does_not_replace_or_leak_into_writer(workspace):
    from concurrent.futures import ThreadPoolExecutor

    root = seed(workspace, True)/".history"
    writer = server.open_revision_store(root)
    with ThreadPoolExecutor(1) as pool, server.planning_reads():
        reader = server.open_revision_store(root)
        assert reader is not writer
        assert pool.submit(server.open_revision_store, root).result() is writer
        with server.planning_reads():
            assert server.open_revision_store(root) is not reader
        assert server.open_revision_store(root) is reader
    assert server.open_revision_store(root) is writer


def test_take_literal_and_clip_digest():
    literal = "  Faça ela hesitar.\nSem mudar a duração.\n"
    req = TakeRequest(**args(literal, [EVENT, PAUSE]))
    inputs = read_inputs(server, req, capabilities(server.mcp))
    result = compile_take(req, inputs)
    assert result["record"]["request"] == literal
    inputs.resources["ual1/Idle_Loop"] = "c"*64
    assert compile_take(req, inputs)["plan_hash"] != result["plan_hash"]
    inputs.resources.pop("ual1/Idle_Loop")
    missing = compile_take(req, inputs)
    assert missing["issues"][0]["code"] == "ASSET_UNAVAILABLE"
    assert missing["plan_hash"] is None


def test_acting_scope_protects_the_camera_and_freeze_blocks_a_collapsed_event():
    assert plan("Só a atuação.", [EVENT, PAUSE], scope="acting")["status"] == "planned"
    cue = {"at": 3.25, "target": "camera", "lens": 85}
    event = dict(EVENT, event=dict(EVENT["event"], participants=["camera"], cues=[cue]))
    assert plan("Só atuação.", [event], scope="acting")["issues"][0]["code"] == "SCOPE"
    animation = dict(INITIAL["animation"], speed_windows=[dict(start=2, end=4, rate=0)])
    frozen = dict(NEW, scene=dict(INITIAL, animation=animation))
    result = plan("Faça ela hesitar.", [EVENT, LIGHT], basis=frozen)
    assert result["issues"][0]["channel"] == "time"
    assert result["operations"] == [LIGHT]


def test_two_cuts_cannot_erase_the_middle_shot(workspace):
    seed(workspace)
    result = plan("Desloque os dois cortes.", [dict(CUT, before_clip=2, output_frame=60), dict(CUT, output_frame=60)],
                  basis=TIMELINE)
    assert result["status"] == "needs_clarification" and result["issues"][0]["operation"] == 2


FREEZE = dict(NEW, scene=dict(INITIAL, animation=dict(INITIAL["animation"],
              speed_windows=[dict(start=3.125, end=3.375, rate=0)])))
IDLE = dict(PAUSE, interval={"first": 73, "last": 78})
WALK = dict(PAUSE, interval={"first": 79, "last": 84}, clip="ual1/Walk_Loop")
POSE = {"target": "object:viajante", "channel": "pose"}
EDIT_LOCK = {"target": "timeline", "channel": "edit", "interval": {"first": 76, "last": 82}}
LOCAL_EDIT = {"type": "edit", "clips": [{"camera": "camera", "first": 1, "last": 120}]}


def assert_partial(result, valid, code):
    assert result["plan_hash"] is None and not result["applied"]
    assert [op["type"] for op in result["operations"]] == valid
    assert code in {issue["code"] for issue in result["issues"]}
    assert (result["question"] or "").count("?") <= 1
    assert result["diff"][-1]["channel"] == "lighting"


@pytest.mark.parametrize("protection", [None, "actor", "pose", "time"])
def test_body_intervals_share_source_only_during_freeze(workspace, protection):
    from paths import source_instant

    animation = server.Animation.model_validate(FREEZE["scene"]["animation"])
    assert {source_instant(q, animation) for q in range(76, 83)} == {76}
    ops = [EVENT, IDLE, LIGHT] if protection else [EVENT, IDLE, WALK, LIGHT]
    rules = [dict(POSE, channel=protection, interval=WALK["interval"])] if protection else []
    result = plan("Preserve o gesto durante a pausa. Mude a luz.", ops, rules, FREEZE)
    assert_partial(result, ["event", "light"] if protection else ["event", "perform", "light"], "CHANNEL_CONFLICT")
    [issue] = result["issues"]
    assert issue["operation"] == (2 if protection else 3)
    assert issue["interval"] == (IDLE if protection else WALK)["interval"]
    assert result["status"] == "needs_clarification"
    assert all(d["operation"] != issue["operation"] for d in result["diff"])
    if not protection:
        assert result["diff"][1]["interval"] == IDLE["interval"]
    control = plan("Sem pausa global.", ops, rules, NEW)
    assert control["status"] == "planned" and control["plan_hash"]
    assert [d["interval"] for d in control["diff"] if d["channel"] == "pose"] == [
        o["interval"] for o in ops if o["type"] == "perform"]
    assert not workspace.exists()


def test_pose_protection_accounts_for_interpolation_before_mark(workspace):
    cue = dict(target="object:viajante", at=3.25, location=[2, 3, 0])
    independent = dict(cue, target="object:parceiro")
    protected = dict(POSE, interval={"first": 25, "last": 25})
    for location in ([2, 3, 0], [0, 0, 0]):
        event = dict(EVENT, event=dict(EVENT["event"], cues=[independent, dict(cue, location=location)]))
        result = plan("Preserve a pose em Q25. Mude a luz.", [event, LIGHT], [protected])
        assert_partial(result, ["light"], "CHANNEL_CONFLICT")
        [issue] = result["issues"]
        assert issue["channel"] == "pose" and issue["target"] == "object:viajante"
        assert "marcha" in issue["message"] and issue["operation"] == 1
        assert len(result["diff"]) == 1
    partner = dict(EVENT, event=dict(EVENT["event"], cues=[independent]))
    control = plan("Marque só o parceiro.", [partner, LIGHT], [protected])
    assert control["status"] == "planned" and control["plan_hash"]
    assert not any(d["target"] == protected["target"] for d in control["diff"])
    assert not workspace.exists()


def test_filtered_connection_does_not_certify_unverified_edit_or_block_independent_light(workspace):
    from take_plan import http_connection

    seed(workspace)
    before = snapshot(workspace)
    basis = dict(SCENE, expected_version=123)
    filtered = type(server.mcp)("sem-montagem", tools=[
        tool for tool in server.mcp._tool_manager.list_tools() if "timeline" not in tool.name])
    token = http_connection.set(filtered)
    try:
        for base in (basis, dict(NEW, expected_version=123)):
            unsupported = plan("Mude a luz mantendo a versão indicada.", [LIGHT], basis=base)
            assert_partial(unsupported, ["light"], "UNSUPPORTED_CAPABILITY")
            assert unsupported["status"] == "blocked"
            assert unsupported["issues"][0]["expected"] == 123
        protected = plan("Preserve o corte e mude a luz.", [LIGHT], [EDIT_LOCK], SCENE)
        assert_partial(protected, ["light"], "UNSUPPORTED_CAPABILITY")
        assert protected["preserve"] == [EDIT_LOCK]
        assert "proteção" in protected["issues"][0]["message"]
        for base in (basis, SCENE):
            mixed = plan("Mude a luz e proponha um corte sem tocar no começo.", [LOCAL_EDIT, LIGHT], [EDIT_LOCK], base)
            assert_partial(mixed, ["light"], "UNSUPPORTED_CAPABILITY")
            assert mixed["preserve"] == [EDIT_LOCK]
            assert len(mixed["diff"]) == 1 and mixed["diff"][0]["operation"] == 2
    finally:
        http_connection.reset(token)
    stale = plan("Mude a luz.", [LIGHT], basis=basis)
    assert stale["status"] == "conflict" and stale["plan_hash"] is None and not stale["applied"]
    assert stale["issues"][0]["expected"] == 123 and stale["issues"][0]["found"] == 7
    valid = plan("Mude a luz.", [LIGHT], basis=dict(SCENE, expected_version=7))
    assert valid["status"] == "planned" and valid["plan_hash"]
    assert snapshot(workspace) == before


def test_edit_intervals_remain_in_output_frames_even_during_freeze(workspace):
    project = seed(workspace)
    (project/"plataforma"/"revisions"/REV/"scene.json").write_text(json.dumps(FREEZE["scene"]))
    before = snapshot(workspace)
    rule = dict(EDIT_LOCK, interval=WALK["interval"])
    result = plan("Atrase só o corte.", [dict(CUT, output_frame=79)], [rule], TIMELINE)
    assert result["status"] == "planned" and result["plan_hash"]
    assert result["diff"][0]["interval"] == IDLE["interval"]
    assert snapshot(workspace) == before


def test_dolly_aim_also_writes_location_until_end_of_shot(workspace):
    fixtures = Path(__file__).parent / "fixtures"
    data = {**json.loads((fixtures / "platform-yes.json").read_text()),
            **json.loads((fixtures / "platform-cameras.json").read_text())}
    (seed(workspace) / "plataforma" / "revisions" / REV / "scene.json").write_text(json.dumps(data))
    before = snapshot(workspace)

    def propose(name, first, last):
        target = "camera:" + name
        change = dict(type="camera", target=target, look_at=[.36, -.4, 1.46])
        lock = dict(target=target, channel="location", interval=dict(first=first, last=last))
        return plan("Ajustar mira e luz.", [change, LIGHT], [lock], SCENE)

    for first in [86, 105, 240]:
        result = propose("avanco", first, first)
        assert result["status"] == "needs_clarification"
        assert result["operations"] == [LIGHT] and not result["plan_hash"]
        assert result["issues"][0]["channel"] == "location"
    free = propose("avanco", 1, 85)
    assert free["plan_hash"]
    eye = next(item for item in free["diff"] if item["channel"] == "location")
    assert eye["interval"] == {"first": 86, "last": 240}
    assert eye["dependency"] == "look_at"
    assert eye["before"][0] == pytest.approx(2.64)
    assert eye["after"][0] == pytest.approx(2.7996638655)
    for name in ["zoom", "recusa", "geral"]:
        result = propose(name, 1, 240)
        assert result["plan_hash"]
        assert [item["channel"] for item in result["diff"]] == ["look_at", "lighting"]
    assert snapshot(workspace) == before
