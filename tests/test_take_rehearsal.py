"""Temporary MCP takes. Every scene and history below belongs to a disposable workspace."""
import asyncio
import base64
from hashlib import sha256
import json
import os
from pathlib import Path
import time

from mcp.server.mcpserver.exceptions import ToolError
import pytest

from render_jobs import TemporaryJobs
import server
import take_rehearsal as tr
from test_directed_scene import fixture, platform_request
from test_take_plan import args, seed, snapshot, LIGHT, SCENE, TIMELINE, CUT, REV


ROOT = Path(__file__).parent
REVISION = dict(kind="revision",scene_id="plataforma",revision=REV)
SHOT = dict(first=98,last=98)


def record(name, data):
    if out := os.getenv("TAKE_EVIDENCE"):
        (Path(out)/(name+".json")).write_text(json.dumps(data,ensure_ascii=False,indent=2))


def state(workspace):
    return {k:sha256(v).hexdigest() if v is not None else None for k,v in snapshot(workspace).items()}


@pytest.fixture(autouse=True)
def workspace(tmp_path,monkeypatch):
    folder = tmp_path/"obra"
    store = TemporaryJobs()
    monkeypatch.setattr(tr,"jobs",store)
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(folder))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    yield folder
    store.shutdown()


def platform(folder,variant="yes"):
    project = seed(folder)
    path = project/"plataforma"/"revisions"/REV
    if external := os.getenv("TAKE_INPUTS"):
        data = json.loads((Path(external)/(variant+".json")).read_text())
    else:
        data = dict(fixture(variant),**json.loads((ROOT/"fixtures/platform-cameras.json").read_text()))
    (path/"scene.json").write_text(json.dumps(data))
    clips = [dict(scene_id="plataforma",revision=REV,first=a,last=b,camera_id=c) for a,b,c in
             [(1,48,"geral"),(49,72,"chamado"),(73,144,"escuta"),(145,240,"geral")]]
    (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=clips)))
    return path


def value(result):
    d = result.structured_content
    assert json.loads(result.content[0].text) == d
    assert not d["applied"] and d["artistic"] == "pending"
    return d


def start(data,**kwargs):
    planned = server.plan_low_poly_take(**data)
    assert planned["status"] == "planned",planned["issues"]
    return value(server.rehearse_low_poly_take(**data,plan_hash=planned["plan_hash"],**kwargs))


def read(d,**kwargs):
    return value(server.get_low_poly_take_job(d["project"],d["job_id"],**kwargs))


def job(d):
    return tr.lookup(server,d["project"],d["job_id"])


def finish(d,expected="succeeded"):
    assert "job_id" in d,d
    assert job(d).done.wait(120)
    final = read(d)
    assert final["status"] == expected,final.get("error")
    return final


def check(target=REVISION,project="estacao",**kwargs):
    return value(server.check_low_poly_take(project,target,**kwargs))


def test_hash_targets_and_capabilities(workspace):
    data = args("Luz",[LIGHT])
    assert value(server.rehearse_low_poly_take(**data,plan_hash="0"*64))["error"]["code"] == "HASH_MISMATCH"
    for invalid in [{},dict(target={}),dict(target=[REVISION,REVISION]),
                    dict(target=dict(REVISION,version=7)),dict(target=REVISION,rehearsal_id="0"*32)]:
        with pytest.raises(ToolError):
            asyncio.run(server.mcp.call_tool("check_low_poly_take",dict(project="estacao",**invalid)))
    tools = {t.name:t for t in server.mcp._tool_manager.list_tools()}
    for name in ["check_low_poly_take","rehearse_low_poly_take"]:
        assert tools[name].annotations.read_only_hint is False
        assert tools[name].parameters["additionalProperties"] is False
    limited = type(server.mcp)("limited",tools=[t for k,t in tools.items() if k!="get_low_poly_take_job"])
    token = tr.plan.http_connection.set(limited)
    try:
        caps = tr.plan.capabilities(server.mcp)
        assert not any(caps[k] for k in ("rehearsal","check","panel","jobs"))
        assert "neste servidor" in caps["alternative"] and not caps["checks"]
        assert check()["error"]["code"] == "UNSUPPORTED_CAPABILITY"
        assert start(data)["error"]["code"] == "UNSUPPORTED_CAPABILITY"
    finally:
        tr.plan.http_connection.reset(token)
    assert not workspace.exists() and not tr.jobs.entries


def test_rehearsal_rebuilds_segments_and_binds_png(workspace):
    data = platform_request()
    d = finish(start(data,frames=[98]))
    record("rehearsal",d)
    assert not workspace.exists()
    captures = d["result"]["captures"]
    assert {m["phase"] for c in captures for m in c["marks"]} == {"preparation","accent","consequence"}
    pic = next(c for c in captures if c["frame"]==98)
    assert pic["rows"][0]["status"] == "failed"
    assert pic["rows"][0]["reasons"] == ["too_small"]
    readout = server.get_low_poly_take_job("default",d["job_id"],pic["artifact_id"])
    assert sha256(base64.b64decode(readout.content[1].data)).hexdigest() == pic["sha256"]
    target = dict(kind="rehearsal",rehearsal_id=d["job_id"],plan_hash=d["plan_hash"])
    assert check(dict(target,plan_hash="0"*64),"default")["error"]["code"] == "HASH_MISMATCH"
    q = finish(check(target,"default",events=["resposta"],intervals=[SHOT],modes=["color","depth"]))
    record("check-rehearsal",q)
    assert [w["status"] for w in q["result"]["windows"]] == ["failed","inconclusive"]
    assert read(q,artifact_id=pic["artifact_id"])["status"] == "blocked"
    assert check(dict(target,rehearsal_id=q["job_id"]),"default")["error"]["code"] == "INVALID_TARGET"
    (job(d).root/(pic["artifact_id"]+".png")).write_bytes(b"bad")
    assert read(d)["error"]["code"] == "INVALID_EVIDENCE"
    assert read(d,artifact_id=pic["artifact_id"])["status"] == "blocked"
    assert check(target,"default")["error"]["code"] == "INVALID_EVIDENCE"


@pytest.mark.parametrize("variant",["yes","no"])
def test_revision_window_modes_resolution_and_crop(workspace,variant):
    platform(workspace,variant)
    before = state(workspace)
    empty = finish(check(images=False))
    assert empty["result"]["technical"] == "not_run" and not empty["effects"]["temporary_images"]
    record("no-image-"+variant,empty)
    cam = "camera:escuta" if variant=="yes" else "camera:recusa"
    full = finish(check(events=["resposta"],cameras=["camera",cam]))
    record("revision-"+variant,full)
    if out := os.getenv("TAKE_EVIDENCE"):
        for c in full["result"]["captures"]:
            if c["camera"] == "camera":
                raw = tr.png(job(full),c)
                (Path(out)/f"{variant}-Q{c['frame']}.png").write_bytes(raw)
    declared,other = full["result"]["windows"]
    assert other["role"]=="alternative" and other["status"]=="passed" and not other["blocking"]
    assert [q["frame"] for q in declared["frames"] if q["status"]=="failed"] == (
        [98,99,101,104,105] if variant=="yes" else [])
    assert full["result"]["technical"] == ("failed" if variant=="yes" else "passed")
    if variant=="yes":
        opts = dict(events=["resposta"],intervals=[SHOT],cameras=["camera",cam])
        wide = finish(check(**opts,output=dict(width=1024,height=576)))
        crop = finish(check(**opts,output=dict(width=1024,height=576,crop_width=324)))
        record("wide",wide)
        record("crop",crop)
        assert wide["result"]["technical"]=="passed"
        assert crop["result"]["windows"][1]["status"]=="failed"
        assert all(c["crop_x"]==350 and c["width"]==324 for c in crop["result"]["captures"])
    assert before==state(workspace)


def test_check_cut_and_timeline_rehearsal(workspace):
    platform(workspace)
    before = state(workspace)
    target = dict(kind="timeline",version=7)
    stale = check(dict(target,version=6))
    assert stale["error"]["found"]==7
    d = finish(check(target,events=["chamado"],intervals=[dict(first=72,last=73)]))
    record("timeline",d)
    declared,displayed = d["result"]["windows"]
    assert declared["status"]=="passed"
    assert displayed["status"]=="failed" and displayed["blocking"]
    last = displayed["frames"][-1]
    assert last["frame"]==73 and last["camera"]=="camera:escuta" and last["reasons"]
    proposed = finish(start(args("Atrase o corte",[CUT],basis=TIMELINE),frames=[95]))
    record("timeline-rehearsal",proposed)
    assert any(f["frame"]==95 and f["camera"]=="camera:chamado" and f["status"]=="failed"
               for w in proposed["result"]["windows"] if w["role"]=="displayed" for f in w["frames"])
    assert state(workspace)==before


@pytest.mark.parametrize("compact",[True,False])
def test_expiry_scope_cancel_failure_and_project_bytes(workspace,monkeypatch,compact):
    project = seed(workspace,compact)
    (project/".scene-catalog.json").write_text(json.dumps(dict(version=8,order=["plataforma"],
        titles={"plataforma":"A estação"},archived=[],approved={"outra":{"revision":"a"*12}})))

    def observed():
        with server.planning_reads():
            monitor = server.director_state("estacao","plataforma")
            catalog = server.catalog_summary("estacao")
        return dict(files=state(workspace),head=monitor["revision"],scene=monitor["scene_id"],
                    monitor=tr.plan.digest(monitor),catalog=tr.plan.digest(catalog),
                    identity=tr.plan.digest(monitor["scene"]["objects"]))

    data = args("Luz",[LIGHT],basis=SCENE)
    before = observed()
    trace = dict(before=before)
    valid = finish(start(data))
    assert valid["result"]["technical"]=="not_run"
    trace["completed"]=observed()
    other = start(data,frames=list(range(1,100)))
    running = job(other)
    for _ in range(500):
        if running.progress["phase"]=="rendering":
            break
        time.sleep(.02)
    assert running.progress["phase"]=="rendering"
    trace["progress"]=running.progress
    trace["cancel"]=value(server.cancel_low_poly_take_job("estacao",other["job_id"]))["status"]
    assert trace["cancel"]=="interrupted" and not running.root.exists()
    trace["interrupted"]=observed()
    with monkeypatch.context() as patch:
        patch.setenv("LOW_POLY_NODE",str(workspace/"absent"))
        failed = finish(start(data),"failed")
        assert failed["error"]["code"]=="RENDER_FAILED" and not job(failed).root.exists()
    trace["failed"]=observed()
    trace["other_project"]=read(dict(valid,project="other"))["error"]["code"]
    token = tr.principal.set(object())
    try:
        trace["other_user"]=read(valid)["error"]["code"]
        assert value(server.cancel_low_poly_take_job("estacao",valid["job_id"]))["status"]=="blocked"
    finally:
        tr.principal.reset(token)
    assert trace["other_project"]==trace["other_user"]=="JOB_UNAVAILABLE"
    expired = finish(start(data))
    old = job(expired)
    old.deadline=time.monotonic()-1
    assert read(expired)["error"]["code"]=="JOB_UNAVAILABLE" and not old.root.exists()
    assert check(dict(kind="rehearsal",rehearsal_id=expired["job_id"],plan_hash=expired["plan_hash"]))["status"]=="blocked"
    assert read(valid)==valid
    trace["expired"]=observed()
    record("lifecycle-"+str(compact),trace)
    assert all(trace[k]==before for k in ("completed","interrupted","failed","expired"))


def test_revoke_on_approval_and_head_and_content(workspace):
    project=seed(workspace)
    data=args("Luz",[LIGHT],basis=SCENE)
    plan=server.plan_low_poly_take(**data)
    d=finish(start(data))
    approved=project/".scene-catalog.json"
    approved.write_text(json.dumps(dict(version=1,order=[],titles={},archived=[],approved={"plataforma":{"revision":REV}})))
    before=state(workspace)
    assert read(d)["error"]["code"]=="SCENE_LOCKED"
    assert value(server.rehearse_low_poly_take(**data,plan_hash=plan["plan_hash"]))["error"]["code"]=="SCENE_LOCKED"
    assert before==state(workspace)
    approved.unlink()
    path=project/"plataforma"/"revisions"/REV/"scene.json"
    path.write_text(json.dumps(dict(json.loads(path.read_text()),width=1024)))
    assert value(server.rehearse_low_poly_take(**data,plan_hash=plan["plan_hash"]))["error"]["code"]=="HASH_MISMATCH"
    d=finish(check(images=False))
    newer=path.parent.parent/"eeeeeeeeeeee"
    newer.mkdir()
    (newer/"revision.json").write_text(json.dumps(dict(created_at="2026-12-18")))
    for answer in (read(d),check(),value(server.rehearse_low_poly_take(**data,plan_hash=plan["plan_hash"]))):
        assert answer["error"]["code"]=="STALE_BASE"


def test_hand_behind_prop_is_not_a_visibility_pass(workspace):
    platform(workspace)
    op = dict(type="stage",element=dict(id="painel",kind="cube",location=[-.71,-7,.95],scale=[1,.06,1]))
    d = finish(start(args("Confira a mão",[op],basis=SCENE),cameras=["camera","camera:chamado"]))
    record("occlusion",d)
    primary,alternative = [w for w in d["result"]["windows"] if w["rule"]["event"]=="chamado"]
    row = next(f for f in primary["frames"] if f["frame"]==69)
    assert primary["blocking"] and "prop_occlusion" in row["reasons"]
    other = next(f for f in alternative["frames"] if f["frame"]==69)
    assert other["status"]=="passed" and d["result"]["technical"]=="failed"


def test_dissolve_and_removed_frames_are_never_credited(workspace):
    platform(workspace)
    edit=workspace/"estacao"/".timeline.json"
    spec=json.loads(edit.read_text())
    spec["clips"][2].update(transition="dissolve",transition_frames=2)
    spec["clips"][1]["last"]=71
    edit.write_text(json.dumps(spec))
    snapshot=tr.resolve(server,"estacao",tr.TimelineTarget(version=7,kind="timeline"),None,None)
    _, windows=tr.schedule(snapshot,rehearsal=False,cameras=None,events=["chamado"],modes=["color"],
                           intervals=None,frames=None,images=True,output=None)
    displayed=windows[1]["frames"]
    assert [(r["frame"],r["output_frame"],r["reasons"]) for r in displayed[-3:]]==[
        (71,71,["mixed_transition"]),(72,None,["not_in_edit"]),(73,70,["mixed_transition"])]


def test_approval_during_render_invalidates_job_without_mutation(workspace,monkeypatch):
    project=seed(workspace)
    import threading
    ready,release=threading.Event(),threading.Event()
    def change(*_):
        ready.set()
        release.wait(5)
    monkeypatch.setattr(tr,"render",change)
    d=check(images=False)
    running=job(d)
    assert ready.wait(5)
    (project/".scene-catalog.json").write_text(json.dumps(dict(version=1,order=[],titles={},archived=[],
                                                           approved={"plataforma":{"revision":REV}})))
    approved=state(workspace)
    release.set()
    assert running.done.wait(5) and running.status=="failed" and not running.root.exists()
    assert read(d)["error"]["code"]=="STALE_BASE"
    assert state(workspace)==approved


def test_changed_optics_cannot_reuse_same_named_view_or_hash(workspace):
    path = platform(workspace)
    request = args("Luz",[LIGHT],basis=SCENE)
    old = server.plan_low_poly_take(**request)
    completed = finish(check(events=["resposta"],intervals=[SHOT],cameras=["camera:escuta"]))
    assert completed["result"]["technical"]=="not_run"
    assert completed["result"]["windows"][1]["window_status"]=="inconclusive"
    previous = completed["result"]["captures"][0]
    document = json.loads((path/"scene.json").read_text())
    view = next(c for c in document["cameras"] if c["id"]=="escuta")
    view.update(depth_of_field=.65,focus_distance=3.04)
    (path/"scene.json").write_text(json.dumps(document))
    assert read(completed)["error"]["code"]=="STALE_BASE"
    assert value(server.rehearse_low_poly_take(**request,plan_hash=old["plan_hash"]))["error"]["code"]=="HASH_MISMATCH"
    new = finish(check(events=["resposta"],intervals=[SHOT],cameras=["camera:escuta"]))
    now = new["result"]["captures"][0]
    assert now["rows"][0]["blur"]==.65
    for key in ("optics_hash","sample_hash","source_hash","target_hash","sha256"):
        assert previous[key]!=now[key]
    record("optics",dict(before=previous,after=now))


def test_loss_of_runtime_capability_revokes_only_matching_job(workspace):
    seed(workspace)
    data = finish(check(images=False))
    connection = type(server.mcp)("isolated",tools=[
        t for t in server.mcp._tool_manager.list_tools() if t.name!="check_low_poly_take"])
    active = tr.plan.http_connection.set(connection)
    try:
        assert not tr.plan.capabilities(server.mcp)["check_targets"]
        assert read(data)["error"]["code"]=="UNSUPPORTED_CAPABILITY"
    finally:
        tr.plan.http_connection.reset(active)


def clip(first=10,last=13,scene_id="plataforma",**options):
    return dict(first=first,last=last,scene_id=scene_id,revision=REV,**options)


def editing(*clips):
    return args("Edite",[dict(type="edit",clips=list(clips))],basis=TIMELINE)


def refused(request,old,code):
    d = value(server.rehearse_low_poly_take(**request,plan_hash=old["plan_hash"]))
    assert d["status"]=="blocked" and d["error"]["code"]==code and "job_id" not in d,d
    return d["error"]


@pytest.mark.parametrize("compact",[False,True])
@pytest.mark.parametrize("kind",["physics","impacts"])
def test_verified_track_in_current_and_proposed_sources(workspace,monkeypatch,compact,kind):
    import subprocess
    from revision_store import RevisionStore
    from test_impact_wiring import studio

    drop = kind=="physics"
    scene = (json.loads((ROOT.parent/"examples/extreme-queda.json").read_text()) if drop else
             studio(pose_events={"cone":[dict(at=24,location=[6,.3,0],rotation_z=0)]}))
    filename = "physics-poses.json" if drop else "impact-poses.json"
    path = workspace.parent/"simulation.json"
    path.write_text(json.dumps(scene))
    track = (json.loads(subprocess.check_output(["node",ROOT.parent/"scripts/simulate-drop.mjs",path]))
             if drop else server.simulate_impacts(scene))
    poses = track["poses"] if drop else track["tracks"]["cone"][0]["poses"]
    requests = [args("Luz",[LIGHT],basis=SCENE),editing(clip(1,48,"outra"))]
    trace = []
    for mode in ("original","changed","missing","wrong","unregistered"):
        root = workspace/mode
        monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(root))
        project = root/"estacao"
        if mode=="changed":
            for pose in poses:
                pose[0] += 1
        raw = json.dumps(track).encode()
        digest = sha256(raw).hexdigest()
        for name in ("plataforma","outra"):
            meta = dict(project="estacao",scene_id=name,revision=REV,created_at="2026-01-01")
            if mode!="unregistered":
                meta[kind] = dict(poses_sha256=digest)
            files = {"scene.json":path.read_bytes(),"revision.json":json.dumps(meta).encode()}
            if mode!="missing":
                files[filename] = raw+b" " if mode=="wrong" else raw
            if compact:
                RevisionStore(project/".history").commit("estacao",name,REV,files,metadata=meta)
            else:
                folder = project/name/"revisions"/REV
                folder.mkdir(parents=True)
                for file,content in files.items():
                    (folder/file).write_bytes(content)
        (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=[clip(1,48)])))
        before = state(root)
        if mode in ("original","changed"):
            plans = [server.plan_low_poly_take(**r) for r in requests]
            assert all(p["status"]=="planned" for p in plans)
            assert plans==[server.plan_low_poly_take(**r) for r in requests]
            assert plans[0]["dependencies"]["tracks"]=={kind:digest}
            sources = plans[1]["dependencies"]["sources"]
            assert set(sources)=={"plataforma/"+REV,"outra/"+REV}
            assert all(s["tracks"]=={kind:digest} for s in sources.values())
            if mode=="original":
                old = plans
            else:
                for req,prior in zip(requests,old):
                    refused(req,prior,"HASH_MISMATCH")
            # Use an actual Q24 frame of the proposed source in both stores.
            result = finish(start(requests[1],frames=[24]))
            picture = result["result"]["captures"][0]
            assert picture["scene_id"]=="outra" and picture["frame"]==24
            trace.append(dict(mode=mode,track=digest,plans=[p["plan_hash"] for p in plans],png=picture["sha256"]))
        else:
            for req,prior in zip(requests,old):
                with pytest.raises(server.Refusal,match="Trilha"):
                    server.plan_low_poly_take(**req)
                assert refused(req,prior,"INVALID_TRACK")["track"]==kind
            trace.append(dict(mode=mode,code="INVALID_TRACK"))
        assert before==state(root)
    assert trace[0]["png"]!=trace[1]["png"]
    record(f"track-{kind}-{compact}",trace)


@pytest.mark.parametrize("compact",[False,True])
def test_approve_source_between_reads_then_recompile(workspace,compact,monkeypatch):
    project = seed(workspace,compact)
    data = args("Atrase o corte",[CUT],basis=TIMELINE)
    old = server.plan_low_poly_take(**data)
    run = tr.plan.Compiler.run
    def approve(compiler):
        result = run(compiler)
        (project/".scene-catalog.json").write_text(json.dumps(dict(version=1,order=[],titles={},archived=[],
            approved={"plataforma":{"revision":REV}})))
        return result
    with monkeypatch.context() as patch:
        patch.setattr(tr.plan.Compiler,"run",approve)
        refused(data,old,"STALE_BASE")
    before = state(workspace)
    refused(data,old,"HASH_MISMATCH")
    assert not tr.jobs.entries
    new = finish(start(data,frames=[95]))
    assert old["plan_hash"]!=new["plan_hash"]
    locked = server.plan_low_poly_take(**args("Luz",[LIGHT],basis=SCENE))
    assert locked["issues"][0]["code"]=="SCENE_LOCKED"
    assert state(workspace)==before
    record(f"approval-{compact}",dict(before=old["plan_hash"],after=new["plan_hash"],scene=locked["issues"][0],
                                      status=new["status"],applied=new["applied"]))


def test_saved_lens_and_event_defaults_across_targets(workspace):
    path = platform(workspace)/"scene.json"
    raw = json.loads(path.read_text())
    camera = next(c for c in raw["cameras"] if c["id"]=="escuta")
    camera.pop("lens")
    next(c for c in raw["cameras"] if c.get("event_move")).pop("lens")
    path.write_text(json.dumps(raw))
    effective = tr.plan.saved_scene(raw)
    assert next(c for c in effective.cameras if c.event_move).lens==32
    requests = [args("Luz",[LIGHT],basis=SCENE),editing(clip(97,99,camera_id="escuta"))]
    old = [server.plan_low_poly_take(**r) for r in requests]
    opts = dict(events=["resposta"],intervals=[SHOT],cameras=["camera:escuta"],
                output=dict(width=960,height=540,crop_width=268))
    before = state(workspace)
    revision = finish(check(**opts))
    timeline = finish(check(dict(kind="timeline",version=7),**opts))
    proposal = finish(start(requests[1],frames=[2],cameras=opts["cameras"],output=opts["output"]))
    captures = [next(c for c in d["result"]["captures"] if c["frame"]==98) for d in (revision,timeline,proposal)]
    assert all(c["frame"]==98 and c["pose"]["lens"]==36 and c["rows"][0]["pixels"]["visible"]==0
               and "out_of_frame" in c["rows"][0]["reasons"] for c in captures), [(c["pose"],c["rows"]) for c in captures]
    assert len({c["sha256"] for c in captures})==1
    assert before==state(workspace)
    camera["lens"] = 32
    path.write_text(json.dumps(raw))
    for data,prior in zip(requests,old):
        refused(data,prior,"HASH_MISMATCH")
    for d in (revision,timeline,proposal):
        assert read(d)["status"]=="blocked"
    explicit = finish(check(dict(kind="timeline",version=7),**opts))["result"]["captures"][0]
    assert explicit["pose"]["lens"]==32 and explicit["rows"][0]["pixels"]["visible"]==57
    assert explicit["sha256"]!=captures[0]["sha256"]
    record("lenses",dict(implicit=captures,explicit=explicit))


def test_trim_default_repeat_and_partial_view(workspace):
    project = seed(workspace)
    local = args("Corte",[dict(type="edit",clips=[dict(first=10,last=13,camera="camera")])],
                 basis=dict(SCENE,expected_version=7))
    out = dict(width=320,height=180)
    trace = {}
    for name,data in (("scene",local),("timeline",editing(clip()))):
        d = finish(start(data,output=out))
        pic, = d["result"]["captures"]
        assert pic["frame"]==10 and pic["output_frames"]==[1]
        trace[name] = pic["occurrences"]
    repeat = finish(start(editing(clip(),clip()),frames=[1,5],output=out))
    pic, = repeat["result"]["captures"]
    assert pic["output_frames"]==[1,5]
    assert [(o["output_frame"],o["clip"],o["frame"]) for o in pic["occurrences"]]==[(1,1,10),(5,2,10)]
    trace["repeat"] = pic["occurrences"]
    overlap = editing(clip(),clip(13,16,transition="dissolve",transition_frames=1))
    mixed = finish(start(overlap,frames=[4],output=out))
    pic, = mixed["result"]["captures"]
    assert pic["output_frames"]==[4] and pic["frame"]==13
    assert [(o["clip"],o["layer"]) for o in pic["occurrences"]]==[(1,"outgoing"),(2,"incoming")]
    trace["overlap"] = pic["occurrences"]
    path = project/"outra"/"revisions"/REV
    path.mkdir(parents=True)
    other = dict(name="outra",objects=[dict(kind="cube",id="cubo")])
    (path/"scene.json").write_text(json.dumps(other))
    (path/"revision.json").write_text(json.dumps(dict(project="estacao",scene_id="outra",revision=REV,created_at="2026-01-01")))
    data = editing(clip(),clip(21,24,"outra"))
    assert "fora da cena" in server.plan_low_poly_take(**data)["issues"][0]["message"]
    (path/"scene.json").write_text(json.dumps(dict(other,animation=dict(frames=24))))
    error = start(data,cameras=["camera:ela"],frames=[1,5])["error"]
    assert error["code"]=="INVALID_FILTER" and error["cameras"]==["camera:ela"]
    assert (error["clip"],error["frame"],error["output_frame"])==(2,21,5)
    record("occurrences",dict(**trace,partial=error))


@pytest.mark.parametrize("transition",["black","white","dissolve"])
def test_layers_are_not_a_composited_output(workspace,transition):
    seed(workspace)
    data = editing(clip(),clip(20,23,transition=transition,transition_frames=1,camera_id="ela"))
    d = finish(start(data,frames=[4],output=dict(width=320,height=180)))
    result = d["result"]
    assert result["technical"]=="inconclusive" and not result["windows"]
    mixed, = result["mixed_outputs"]
    assert mixed["output_frame"]==4 and mixed["transition"]==transition
    occurrences = [c["occurrences"][0] for c in result["captures"]]
    assert [(o["frame"],o["layer"],o["clip"]) for o in occurrences]==[(13,"outgoing",1),(20,"incoming",2)]
    assert all(o["roles"]==["source_layer"] and o["output_frame"]==4 and o["output_status"]=="inconclusive"
               for o in occurrences)
    record("layers-"+transition,d)


def test_nonblocking_preference_is_still_measured(workspace):
    path = platform(workspace)/"scene.json"
    raw = json.loads(path.read_text())
    for rule in raw["direction"]["coverage"]:
        if rule["event"]=="resposta":
            rule["visibility"]="preferred"
    path.write_text(json.dumps(raw))
    d = finish(check(events=["resposta"],intervals=[SHOT]))
    result = d["result"]
    assert result["by_role"]["declared"]=="not_run"
    assert result["preferred_by_role"]["declared"]=="failed" and not result["windows"][0]["blocking"]
    assert result["captures"][0]["rows"][0]["status"]=="failed"
    record("preferred",d)


def test_cancel_receipts_do_not_starve_other_users_or_evict_proofs(workspace,monkeypatch):
    seed(workspace)
    valid = finish(check(events=None,images=False))
    def wait(job,*_):
        job.stop.wait(5)
        job.checkpoint()
    with monkeypatch.context() as patch:
        patch.setattr(tr,"render",wait)
        for _ in range(16):
            pending = check(images=False)
            running = job(pending)
            assert value(server.cancel_low_poly_take_job("estacao",running.job_id))["status"]=="interrupted"
            assert not running.root.exists()
    token = tr.principal.set(object())
    try:
        other = finish(check(images=False))
        assert other["job_id"]!=valid["job_id"]
    finally:
        tr.principal.reset(token)
    assert read(valid)==valid
    for _ in range(tr.jobs.capacity-2):
        finish(check(images=False))
    error = check(images=False)["error"]
    assert error["code"]=="LIMIT" and "expiração" in error["message"]
    assert read(valid)==valid
    record("capacity",dict(canceled=16,other_user=other["status"],preserved=True,limit=error))


@pytest.mark.parametrize("target",["scene","proposed","removed"])
def test_track_replaced_after_compiling_before_enqueue(workspace,monkeypatch,target):
    from test_impact_wiring import studio, GOOD
    project = seed(workspace)
    source = project/"plataforma"/"revisions"/REV
    other = project/"outra"/"revisions"/REV
    other.mkdir(parents=True)
    (other/"revision.json").write_text(json.dumps(dict(project="estacao",scene_id="outra",revision=REV,created_at="2026-01-01")))
    (other/"scene.json").write_bytes((source/"scene.json").read_bytes())
    (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=[clip()])))
    path = other if target=="proposed" else source
    scene = studio(pose_events={"cone":[dict(at=24,location=[6,.3,0],rotation_z=0)]})
    (path/"scene.json").write_text(json.dumps(scene))
    meta = json.loads((path/"revision.json").read_text())
    def write(raw):
        meta["impacts"] = dict(poses_sha256=sha256(raw).hexdigest())
        (path/"impact-poses.json").write_bytes(raw)
        (path/"revision.json").write_text(json.dumps(meta))
    raw = json.dumps(GOOD).encode()
    write(raw)
    data = args("Luz",[LIGHT],basis=SCENE) if target=="scene" else editing(clip(scene_id="outra"))
    old = server.plan_low_poly_take(**data)
    run = tr.plan.Compiler.run
    def swap(compiler):
        result = run(compiler)
        write(raw+b" ")
        return result
    monkeypatch.setattr(tr.plan.Compiler,"run",swap)
    refused(data,old,"STALE_BASE")
    assert not tr.jobs.entries


def saved_fixture(root,compact,scene,clips,*,metadata=None,tracks=None):
    from revision_store import RevisionStore
    project = root/"estacao"
    meta = dict(project="estacao",scene_id="plataforma",revision=REV,created_at="2026-01-01",**(metadata or {}))
    files = {"scene.json":json.dumps(scene).encode(),"revision.json":json.dumps(meta).encode(),**(tracks or {})}
    if compact:
        RevisionStore(project/".history").commit("estacao","plataforma",REV,files,metadata=meta)
    else:
        path = project/"plataforma"/"revisions"/REV
        path.mkdir(parents=True)
        for name,data in files.items():
            (path/name).write_bytes(data)
    (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=clips)))
    return project


@pytest.mark.parametrize("compact",[False,True])
def test_omitted_seed_matches_saved_source_and_revokes_on_change(workspace,compact):
    raw = dict(name="costa",preset="coastal_village",width=320,height=180,animation=dict(frames=24,fps=24),objects=[])
    clips = [clip(1,10)]
    project = saved_fixture(workspace,compact,raw,clips)
    before = state(workspace)
    requests = [editing(*clips),args("Luz",[LIGHT],basis=SCENE)]
    old = [server.plan_low_poly_take(**req) for req in requests]
    first = finish(start(requests[0],frames=[1]))
    a, = first["result"]["captures"]
    assert before==state(workspace)
    assert tr.plan.saved_scene(raw).seed==0 and "seed" not in raw
    assert tr.plan.saved_scene(dict(raw,seed=0))==tr.plan.saved_scene(raw)
    # Replace the whole disposable history with the same IDs, including in compact storage.
    project.rename(workspace/"anterior")
    saved_fixture(workspace,compact,dict(raw,seed=1),clips)
    before = state(workspace)
    assert read(first)["error"]["code"]=="HASH_MISMATCH"
    for request,prior in zip(requests,old):
        refused(request,prior,"HASH_MISMATCH")
    second = finish(start(requests[0],frames=[1]))
    b, = second["result"]["captures"]
    assert a["sha256"]!=b["sha256"] and a["source_hash"]!=b["source_hash"]
    assert state(workspace)==before
    record(f"seed-{compact}",dict(omitted=a["sha256"],explicit=b["sha256"],
           original=first["plan_hash"],renewed=second["plan_hash"]))


def test_saved_defaults_are_not_new_scene_defaults(workspace):
    from take_spec import TakeRequest
    raw = dict(name="costa",preset="coastal_village",objects=[dict(kind="cube",id="caixa",rotation_z=35,
               keyframes=[dict(frame=2,location=[1,0,0]),dict(frame=3,rotation_z=0,location=[2,0,0])])])
    saved = tr.plan.saved_scene(raw)
    assert (saved.seed,saved.width,saved.height,saved.animation.frames)==(0,1280,720,1)
    assert [k.rotation_z for k in saved.objects[0].keyframes]==[35,0]
    new = TakeRequest(**args("Luz",[LIGHT],basis=dict(kind="new",scene=raw)))
    scene = tr.plan.read_inputs(server,new,tr.plan.capabilities(server.mcp)).scene
    assert (scene.seed,scene.width,scene.height,scene.animation.frames)==(1,960,540,120)
    assert "rotation_z" not in raw["objects"][0]["keyframes"][0]


@pytest.mark.parametrize("compact",[False,True])
@pytest.mark.parametrize("field",["frames","width","height"])
def test_saved_format_limits_and_invalidation(workspace,compact,field):
    raw = dict(name="mov",animation=dict(fps=24,frames=120),width=320,height=180,
               objects=[dict(id="cube",kind="cube",keyframes=[dict(frame=8,location=[1,0,0])])])
    (raw["animation"] if field=="frames" else raw).pop(field)
    clips = [clip(1,1)]
    project = saved_fixture(workspace,compact,raw,clips)
    before = state(project)
    old = [editing(*clips),args("Luz",[LIGHT],basis=SCENE)]
    plans = [server.plan_low_poly_take(**req) for req in old]
    assert all(p["status"]=="planned" for p in plans)
    timeline = dict(kind="timeline",version=7)
    original = finish(start(old[0],frames=[1]))
    checks = [finish(check(t,images=False)) for t in [timeline,REVISION]]
    shot, = original["result"]["captures"]
    with server.planning_reads():
        timing = server.revision_timing(server.revision_path("estacao","plataforma",REV))
    assert (shot["width"],shot["height"])==(timing["width"],timing["height"])==(raw.get("width",1280),raw.get("height",720))
    source = asyncio.run(server.mcp.call_tool("get_low_poly_timeline_source",dict(project="estacao",scene_id="plataforma",revision=REV)))
    preview = (source.structured_content or json.loads(source.content[0].text))["scene"]
    listed = asyncio.run(server.mcp.call_tool("get_low_poly_timeline",dict(project="estacao")))
    entry, = (listed.structured_content or json.loads(listed.content[0].text))["clips"]
    assert entry["source_frames"]==timing["frames"]
    assert (preview["width"],preview["height"])==(shot["width"],shot["height"])
    assert timing["frames"]==preview["animation"]["frames"]==(1 if field=="frames" else 120)
    if field=="frames":
        assert check(intervals=[dict(first=8,last=8)])["error"]["code"]=="INVALID_WINDOW"
        assert server.plan_low_poly_take(**editing(clip(8,8)))["status"]!="planned"
        raw["animation"]["frames"] = 120
    else:
        raw[field] = 320 if field=="width" else 180
    assert before==state(project)
    project.rename(workspace/"anterior")
    saved_fixture(workspace,compact,raw,clips)
    before = state(project)
    for req,prior in zip(old,plans):
        refused(req,prior,"HASH_MISMATCH")
    assert read(original)["error"]["code"]=="HASH_MISMATCH"
    assert all(read(c)["error"]["code"]=="STALE_BASE" for c in checks)
    assert server.plan_low_poly_take(**editing(clip(8,8)))["status"]=="planned"
    assert state(project)==before


@pytest.mark.parametrize("compact",[False,True])
def test_repeated_output_occurrences_and_mixed_scope(workspace,compact):
    path = platform(workspace.parent/"input")/"scene.json"
    raw = json.loads(path.read_text())
    raw["direction"]["coverage"] = [dict(raw["direction"]["coverage"][2],interval=SHOT)]
    seq = [clip(98,98,camera_id="escuta"),clip(98,98,primary=True)]
    project = saved_fixture(workspace,compact,raw,seq)
    before = state(workspace)
    parent = finish(start(editing(*seq),frames=[1,2]))
    timeline = dict(kind="timeline",version=7)
    targets = [timeline,dict(kind="rehearsal",rehearsal_id=parent["job_id"],plan_hash=parent["plan_hash"])]
    for target in targets:
        partial = finish(check(target,events=["resposta"],intervals=[dict(first=1,last=1)]))["result"]
        displayed = next(w for w in partial["windows"] if w["role"]=="displayed")
        assert partial["technical"]==displayed["status"]=="passed"
        assert displayed["expected_occurrences"]==2 and not displayed["full_window"]
        assert displayed["window_status"]=="inconclusive" and displayed["blocking"]
        shots = []
        for span in (None, [dict(first=1,last=1)]):
            result = finish(check(target,events=["resposta"],cameras=["camera:escuta"],intervals=span))["result"]
            window = next(w for w in result["windows"] if w["role"]=="displayed")
            assert result["technical"]==result["by_role"]["displayed"]==window["status"]=="passed"
            assert not window["full_window"] and window["window_status"]=="inconclusive" and window["blocking"]
            if not span:
                assert window["frames"][1]["reasons"]==["camera_filtered"]
            shots.append([c["sha256"] for c in result["captures"]])
        assert len(shots[0])==1 and shots[0]==shots[1]
        excluded = finish(check(target,events=["resposta"],cameras=["camera:escuta"],
                                intervals=[dict(first=2,last=2)]))["result"]
        assert excluded["technical"]=="not_run" and excluded["by_role"]["alternative"]=="passed"
    full = finish(check(timeline,events=["resposta"]))["result"]
    shown = next(w for w in full["windows"] if w["role"]=="displayed")
    assert shown["full_window"] and full["technical"]=="failed"
    assert [(f["frame"],f["clip"],f["output_frame"],f["status"]) for f in shown["frames"]]==[
        (98,1,1,"passed"),(98,2,2,"failed")]
    assert state(workspace)==before
    seq = [clip(1,5),clip(6,240,camera_id="escuta",transition="black",transition_frames=1)]
    (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=seq)))
    before = state(workspace)
    for images in (False,True):
        answer = finish(check(timeline,events=["resposta"],images=images))["result"]
        assert not answer["mixed_outputs"] and answer["technical"]==("passed" if images else "not_run")
        assert answer["measured_rows"]==(2 if images else 0)
        mix = finish(check(timeline,intervals=[dict(first=5,last=5)],images=images))["result"]
        if images:
            assert mix["technical"]=="inconclusive" and mix["mixed_outputs"][0]["output_frame"]==5
            assert {c["occurrences"][0]["layer"] for c in mix["captures"]}=={"incoming","outgoing"}
        else:
            assert mix["technical"]=="not_run" and not mix["mixed_outputs"] and not mix["captures"]
    assert state(workspace)==before


@pytest.mark.parametrize("compact",[False,True])
@pytest.mark.parametrize("kind",["physics","impacts","resume","raw"])
def test_track_contract_precedes_enqueue_even_with_matching_receipt(workspace,monkeypatch,compact,kind):
    from test_impact_wiring import studio, GOOD
    def unexpected(*args,**kwargs):
        pytest.fail("Take verification may not launch a simulation or renderer for an invalid track")
    monkeypatch.setattr(server,"simulate_impacts",unexpected)
    monkeypatch.setattr(tr.jobs,"start",unexpected)
    if kind=="physics":
        scene = json.loads((ROOT.parent/"examples/extreme-queda.json").read_text())
        data = dict(object="caixa",hz=240,engine="test",schema=1,impact_tick=0,poses=[[0,1,0,0,0,0,1]])
        variants = [dict(data,object="outra"),dict(data,hz=120),dict(data,impact_tick=2),
                    dict(data,poses=[[0,1,0,0,0,0,2]]),dict(data,poses=[])]
        filename = "physics-poses.json"
    elif kind=="impacts":
        scene = studio(pose_events={"cone":[dict(at=1,location=[6,.3,0],rotation_z=0)]})
        segment = GOOD["tracks"]["cone"][0]
        variants = [dict(GOOD,tracks={"outra":[segment]}),dict(GOOD,tracks={}),dict(GOOD,schema=True)]
        for value in (True,2,float("inf"),float("nan"),"1"):
            variants.append(dict(GOOD,tracks={"cone":[dict(segment,at=value)]}))
        for value in (True,float("inf"),"0"):
            variants.append(dict(GOOD,tracks={"cone":[dict(segment,at=1,poses=[[value,0,0,0,0,0,1]])]}))
        filename = "impact-poses.json"
    else:
        from test_vehicle_resume_state import resumed, STATE
        scene = resumed(state=STATE,lead_ticks=.6) if kind=="raw" else resumed()
        starts = [True,24,.939999999,1] if kind=="raw" else [True,24,.94]
        empty = dict(GOOD,tracks={})
        variants = [empty]+[dict(empty,vehicle_tracks={"azul":dict(at=t,hz=240,poses=[STATE[:7]])}) for t in starts]
        kind = "impacts"
        filename = "impact-poses.json"
    for i,track in enumerate(variants):
        root = workspace/str(i)
        monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(root))
        raw = json.dumps(track).encode()
        saved_fixture(root,compact,scene,[clip()],metadata={kind:dict(poses_sha256=sha256(raw).hexdigest())},
                      tracks={filename:raw})
        before = state(root)
        for request in [args("Luz",[LIGHT],basis=SCENE),editing(clip())]:
            with pytest.raises(server.Refusal,match="Trilha"):
                server.plan_low_poly_take(**request)
            refused(request,{"plan_hash":"0"*64},"INVALID_TRACK")
        for target in [REVISION,dict(kind="timeline",version=7)]:
            error = check(target)["error"]
            assert error["code"]=="INVALID_TRACK" and error["track"]==kind
        assert state(root)==before


def test_event_camera_filter_ignores_only_unrelated_occurrences(workspace):
    original = platform(workspace)
    scene = json.loads((original/"scene.json").read_text())
    scene["direction"]["coverage"] = [dict(scene["direction"]["coverage"][2],interval=SHOT)]
    (original/"scene.json").write_text(json.dumps(scene))
    project = original.parents[2]
    path = project/"outra"/"revisions"/REV
    path.mkdir(parents=True)
    (path/"revision.json").write_text(json.dumps(dict(project="estacao",scene_id="outra",revision=REV,
                                                       created_at="2026-01-01")))
    clips = [clip(98,98,camera_id="escuta"),clip(1,2,"outra")]
    other = dict(name="outra",animation=dict(frames=24))
    (path/"scene.json").write_text(json.dumps(other))
    assert "incompatível" in server.plan_low_poly_take(**editing(*clips))["issues"][0]["message"]
    (path/"scene.json").write_text(json.dumps(dict(other,width=scene["width"],height=scene["height"])))
    (project/".timeline.json").write_text(json.dumps(dict(version=7,clips=clips)))
    before = state(workspace)
    target = dict(kind="timeline",version=7)
    opts = dict(cameras=["camera:escuta"])
    d = finish(check(target,events=["resposta"],**opts))["result"]
    assert d["technical"]=="passed" and [c["output_frames"] for c in d["captures"]]==[[1]]
    for error in (start(editing(*clips),frames=[1,2],**opts)["error"],
                  check(target,intervals=[dict(first=2,last=2)],**opts)["error"]):
        assert error["code"]=="INVALID_FILTER" and (error["clip"],error["output_frame"])==(2,2)
    assert state(workspace)==before
