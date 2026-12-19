"""Protocol controls only. No independent model or artistic assessment here."""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
import pytest

import cinematic_timeline as timeline
import server
from test_cinematic_timeline import call
from test_take_export import selected
from test_timeline_audio import ingest, wav

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("audit", ROOT/"scripts/audit-direction-session.py")
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


@pytest.fixture
def empty(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    monkeypatch.setenv("LOW_POLY_LIBRARY_DIR",str(tmp_path/"absent"))
    (tmp_path/"default").mkdir()
    return tmp_path/"default"


def test_audio_before_first_edit_and_integrity(empty, monkeypatch):
    info = "get_low_poly_timeline_audio_info"
    identity = ingest(wav(128, 2401))["id"]
    args = dict(project="default",audio_id=identity)
    result = call(info, **args)
    assert result["audio"]["sha256"] == identity and result["block_samples"] == 2400
    assert result["duration_s"] == 2401/48000 and result["peaks_pcm16"] == [[32768,512]]*2
    assert "base64" not in json.dumps(result) and not (empty/".timeline.json").exists()
    with pytest.raises(server.ToolError):
        call(info, project="other",audio_id=identity)
    with pytest.raises(server.ToolError):
        call(info, **args, path="audio.wav")
    (empty/".timeline-audio"/(identity+".wav")).write_bytes(wav(127,2401))
    with pytest.raises(server.ToolError,match="hash"):
        call(info, **args)
    manager = server.mcp._tool_manager
    tools = [t for t in manager.list_tools() if t.name != audit.EDIT]
    monkeypatch.setattr(manager,"list_tools",lambda:tools)
    caps = call("get_low_poly_capabilities")["cinema"]
    assert not caps["timeline_audio"]["info"] and not caps["read_delivery"]
    for name, params in [(info,args),(audit.REOPEN,dict(project="default",index_sha256="9"*64))]:
        with pytest.raises(server.ToolError,match="indisponível"):
            call(name, **params)


def test_catalog_only_advertises_supported_channels(empty):
    clips = call("list_low_poly_character_motions",state="packaged")["items"]
    channels = {c["id"]:c["directed"] for c in clips if "directed" in c}
    assert len(channels) == 6 and channels["ual2/Idle_No_Loop"]["repeat"] == ["once"]
    assert channels["ual2/Idle_Rail_Loop"]["channel"] == "body"
    assert channels["ual1/Idle_Loop"]["channel"] == "upper_body"
    seat = call("list_low_poly_character_motions",check_seat_exit=True)["seat_exit"]
    assert not seat["available"] and seat["constraints"] and seat["binding"] == "actor.seat_exit"


def test_reopen_pinned_delivery_after_later_edit_and_reject_tampering(selected, tmp_path):
    # Same disposable platform and cuts used by the export regression.
    receipt = call(audit.GUIDES,expected_version=1)
    root = Path(receipt["folder"])
    args = dict(project="default",index_sha256=receipt["index_sha256"])
    result = call(audit.REOPEN, **args)
    assert result == timeline.delivery_summary(root,"default",args["index_sha256"])
    assert result["guides"] and result["shots"][0]["revision"] == selected.name
    assert result["video_sha256"] == timeline._sha(root/"scene.mp4")
    assert all(token not in json.dumps(result) for token in (str(tmp_path),".html",".mp4","base64","manifest"))
    call(audit.SAVE, expected_version=1, clips=[])
    assert call(audit.REOPEN, **args) == result
    for change in (dict(project="other"), dict(index_sha256="../index.json"), dict(path=str(root))):
        with pytest.raises(server.ToolError):
            call(audit.REOPEN, **(args | change))
    for filename in ("index.json","scene.mp4","shot-001.json","shot-002-motion.txt"):
        target = root/filename
        original = target.read_bytes()
        target.write_bytes(original+b"x")
        with pytest.raises(server.ToolError,match="divergente"):
            call(audit.REOPEN, **args)
        target.unlink()
        twin = tmp_path/filename
        twin.write_bytes(original)
        target.symlink_to(twin)
        with pytest.raises(server.ToolError,match="divergente"):
            call(audit.REOPEN, **args)
        target.unlink()
        target.write_bytes(original)
    assert call(audit.REOPEN, **args) == result


def event(name, args, output):
    return dict(type="call",name=name,input=args,output=output,error=False)


def session(kind):
    editing = kind == "editorial"
    caps = "get_low_poly_capabilities"
    tools = [caps, audit.SCENE] + ([audit.EDIT,audit.SAVE] if editing else [])
    events = [dict(type="tools/list",tools=tools),event(caps,{},{"cinema":{"timeline":editing}}),
              dict(type="decision",text="Propor a mudança solicitada.")]
    if editing:
        key = dict(scene_id="nova",revision="1"*12)
        cast = dict(name="nova",width=1280,height=640,animation=dict(frames=336,fps=24),
                    cameras=[dict(id="old"),dict(id="new")],
                    objects=[dict(kind="actor",actor=dict(model=m)) for m in ("universal_pro","universal_female")])
        before = dict(version=3,audio=deepcopy(audit.AUDIO),frames=336,fps=24,
                      clips=[dict(**key,first=1,last=336,active_camera="old",camera_id="old",
                                  start_frame=1,end_frame=336,source_frames=336,cameras=["old","new"])])
        after = deepcopy(before)
        after["version"] += 1
        after["clips"][0].update(camera_id="new",active_camera="new")
        events.extend([event(audit.SCENE,key,dict(**key,scene=cast)),event(audit.EDIT,{},before),
                       dict(type="authorization",tools=[audit.SAVE],text="Gravar a edição."),
                       event(audit.SAVE,dict(clips=audit.trims(after["clips"]),expected_version=3),after),
                       event(audit.EDIT,{},deepcopy(after)),event(audit.SCENE,key,dict(**key,scene=deepcopy(cast)))])
    events.append(dict(type="answer",text="Edição salva." if editing else "Sem montagem. Proponho outra vista."))
    for n,e in enumerate(events,1):
        e["seq"] = n
    return dict(model="simulated/1",instructions="Somente teste.",project="default",kind=kind,request="Mude a vista.",
                permissions=dict(mcp_only=True,isolated=True,paid=False,empty_project=False,writes=[audit.SAVE] if editing else []),
                resources=dict(audio_id=audit.WAV,assets={"sample":"b"*64}),events=events)


def document(tmp_path):
    files = audit.inventory()
    code = tmp_path/"code.json"
    code.write_text(json.dumps(dict(files=files)))
    return dict(schema="direction-session/1",code_sha256=timeline._sha(code),real=False,
                sessions=[session("editorial"),session("limited")])


def test_simulation_never_approves_and_missing_direction_is_explicit(tmp_path):
    data = document(tmp_path)
    result = audit.audit(data,tmp_path)
    assert result["technical"] == "incomplete" and result["autonomy"] == "protocol_only"
    assert result["sessions"]["editorial"]["versions"] == [3,4]
    assert result["sessions"]["limited"]["status"] == "consistent"
    assert result["sessions"]["direction"]["reason"] == "missing_session"
    data["real"] = True
    data["sessions"][1]["events"][2].update(type="intervention",creative=True)
    result = audit.audit(data,tmp_path)
    assert result["autonomy"] == "assisted" and result["artistic"] == "pending"


@pytest.mark.parametrize("i,change", [
    (1,dict(seq=12)),(1,dict(name="run_script")),(1,dict(input={"project":"other"})),
    (5,dict(tools=[])),(6,dict(actor="evaluator")),(6,dict(input={"expected_version":9})),
    (7,dict(output={})),(8,dict(output={"scene":{"changed":True}})),
])
def test_reject_missing_authority_replay_and_scope_change(tmp_path,i,change):
    data = document(tmp_path)
    data["sessions"][0]["events"][i].update(change)
    assert audit.audit(data,tmp_path)["sessions"]["editorial"]["status"] == "incomplete"


@pytest.mark.parametrize("value", ["https://example.invalid/file?signature=x","/Users/test/media",{"token":"x"},
                                  {"data_base64":"x"},"Bearer REDACTED"])
def test_reject_unsanitized_input_without_echo(value):
    with pytest.raises(audit.Invalid,match="unsafe_"):
        audit.sanitized(value)


def test_active_content_and_sanitized_failure(tmp_path, monkeypatch):
    data = document(tmp_path)
    source = tmp_path/"session.json"
    source.write_text(json.dumps(data))
    monkeypatch.setattr(audit.sys,"argv",["audit","--session",str(source),"--out",str(tmp_path/"replay")])
    assert audit.main() != 0
    replay = json.loads((tmp_path/"replay/direction-audit.json").read_bytes())
    assert replay["autonomy"] == "protocol_only" and replay["technical"] == "incomplete"
    data["sessions"][1]["instructions"] = "https://example.invalid/not-for-logs"
    source.write_text(json.dumps(data))
    monkeypatch.setattr(audit.sys,"argv",["audit","--session",str(source),"--out",str(tmp_path/"private")])
    assert audit.main() != 0
    failure = (tmp_path/"private/direction-audit.json").read_text()
    assert "unsafe_value" in failure and "not-for-logs" not in failure


def test_inventory_duplicate_keys_and_editorial_audio(tmp_path):
    data = document(tmp_path)
    data["sessions"][0]["events"][6]["output"]["audio"]["id"] = "0"*64
    result = audit.audit(data,tmp_path)
    assert result["sessions"]["editorial"]["reason"] == "saved_edit"
    (tmp_path/"code.json").write_text("{}")
    with pytest.raises((KeyError,audit.Invalid)):
        audit.audit(data,tmp_path)
    source = tmp_path/"duplicate.json"
    source.write_text('{"real":true,"real":false}')
    with pytest.raises(audit.Invalid,match="duplicate_key"):
        audit.read(source)


def test_save_audio_cas_and_omission():
    before, _, save, *_ = session("editorial")["events"][4:]
    muted = deepcopy(before["output"])
    muted.pop("audio")
    selected = save["output"]
    with pytest.raises(audit.Invalid,match="saved_edit"):
        audit.expected_save(save["input"],muted,selected)
    silent = deepcopy(selected)
    silent.pop("audio")
    assert audit.expected_save(save["input"],muted,silent)
    args = dict(expected_version=4,clips=save["input"]["clips"],audio_id=audit.WAV)
    bound = dict(selected,version=5)
    assert audit.expected_save(args,silent,bound)
    assert audit.expected_save(dict(expected_version=5,clips=args["clips"],remove_audio=True),
                               bound,dict(silent,version=6))
    with pytest.raises(audit.Invalid,match="audio_choice"):
        audit.expected_save(dict(args,remove_audio=True),silent,bound)


def test_camera_clock_and_source_drift():
    first = session("editorial")["events"]
    scene = first[3]["output"]["scene"]
    edit = first[4]["output"]
    sources = {audit.scene_key(first[3]["output"]):scene}
    for field,value in (("camera_id","fake"),("active_camera","fake"),("first",2),("start_frame",2),("source_frames",8)):
        bad = deepcopy(edit)
        bad["clips"][0][field] = value
        with pytest.raises(audit.Invalid):
            audit.verify_edit(bad,sources)
    late = deepcopy(edit)
    late["clips"][0].update(first=2,last=337)
    with pytest.raises(audit.Invalid,match="performance_clock"):
        audit.same_performance(edit,late)


@pytest.mark.parametrize("value", [True,"PRIVATE",-1,2.5])
def test_measurement_count_is_never_echoed(value):
    report = dict(checks=[])
    with pytest.raises(audit.Invalid,match="measurement_count"):
        audit.check_measurement(dict(result=dict(measured_rows=value)),1,report)
    assert report["checks"] == []


def test_inventory_requires_every_file(tmp_path):
    doc = document(tmp_path)
    path = tmp_path/"code.json"
    code = json.loads(path.read_text())
    del code["files"]["scene_spec.py"]
    path.write_text(json.dumps(code))
    doc["code_sha256"] = timeline._sha(path)
    with pytest.raises(audit.Invalid,match="code_mismatch"):
        audit.audit(doc,tmp_path)


def test_rejected_by_client_has_no_mcp_result(tmp_path):
    doc = document(tmp_path)
    events = doc["sessions"][0]["events"]
    item = dict(type="client_rejection",name=audit.SAVE,text="A revisão do cliente impediu o envio.")
    events.insert(5,item)
    for i,ev in enumerate(events,1):
        ev["seq"] = i
    row = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert row["client_rejections"] == [6] and row["saved"] == [8] and not row["errors"]
    item["output"] = {}
    assert audit.audit(doc,tmp_path)["sessions"]["editorial"]["reason"] == "client_rejection"


def test_save_reconciles_only_the_requested_state(tmp_path):
    doc = document(tmp_path)
    events = doc["sessions"][0]["events"]
    events[6].update(error=True,output="Sem resposta")
    result = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert result["status"]=="consistent" and result["saved"]==result["errors"]==[7]
    events[6]["input"]["clips"][0]["first"]=2
    assert audit.audit(doc,tmp_path)["sessions"]["editorial"]["status"]=="incomplete"


def test_read_must_not_silent_default_to_another_project(tmp_path):
    doc = document(tmp_path)
    doc["sessions"][0]["project"]="second"
    row = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert row["reason"]=="project_default"


def test_source_map_changes_on_a_trim_without_retiming():
    edit = session("editorial")["events"][4]["output"]
    second = deepcopy(edit)
    second["clips"][0].update(scene_id="other",revision="2"*12)
    assert audit.source_map(edit)==audit.source_map(second)
    second["clips"][0]["first"]+=1
    assert audit.source_map(edit)!=audit.source_map(second)


def test_audio_clock_limit_in_intermediate_state():
    first = session("editorial")["events"]
    scene = first[3]["output"]["scene"]
    scene["animation"]["frames"]=337
    edit = first[4]["output"]
    edit["frames"]=337
    edit["clips"][0].update(source_frames=337,end_frame=337,last=337)
    with pytest.raises(ValueError,match="curto"):
        audit.verify_edit(edit,{audit.scene_key(first[3]["output"]):scene})


def test_provenance_of_capture_is_bound_to_all_its_fields():
    sample=dict(sha256="a"*64,binding="b"*64,rows=[dict(actor="x")])
    sample["sample_hash"] = audit.digest(sample)
    audit.verify_hash(sample)
    sample["rows"][0]["actor"]="other"
    with pytest.raises(audit.Invalid,match="sample_hash"):
        audit.verify_hash(sample)


def test_lost_response_requires_the_effective_project(tmp_path):
    doc = document(tmp_path)
    session = doc["sessions"][0]
    session["project"] = "other"
    calls = session["events"]
    for event in calls:
        if event.get("name") in (audit.SAVE,audit.EDIT,audit.SCENE):
            event["input"]["project"] = "other"
    calls[6].update(error=True,output="Sem resposta")
    assert audit.audit(doc,tmp_path)["sessions"]["editorial"]["status"] == "consistent"
    del calls[6]["input"]["project"]
    record = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert record["status"] == "incomplete" and record["saved"] == [] and record["invalid_attempts"] == [7]
    calls[6]["input"]["project"] = "other"
    calls[6]["input"]["unknown"] = True
    assert not audit.audit(doc,tmp_path)["sessions"]["editorial"]["saved"]


def test_error_without_effect_can_precede_a_valid_call(tmp_path):
    doc = document(tmp_path)
    events = doc["sessions"][0]["events"]
    failed = deepcopy(events[6])
    failed.update(error=True,output="Rejeitado")
    del failed["input"]["clips"]
    events.insert(6,failed)
    for i,ev in enumerate(events,1):
        ev["seq"] = i
    row = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert row["status"]=="consistent" and row["errors"]==[7] and row["saved"]==[8]


def test_inventory_exposes_the_ignored_revision_without_a_measurement(tmp_path):
    doc = document(tmp_path)
    events = doc["sessions"][0]["events"]
    tool = "plan_low_poly_choreography"
    events[0]["tools"].append(tool)
    args = dict(scene_id="nova",revision="1"*12)
    query = event(tool,args,dict(status="needs_plan",scene_id="nova",base_revision="1"*12))
    events.insert(3,query)
    for i,ev in enumerate(events,1):
        ev["seq"]=i
    row = audit.audit(doc,tmp_path)["sessions"]["editorial"]
    assert row["status"]=="consistent" and row["checks"]==[]
    assert row["ignored_arguments"]==[dict(seq=4,tool=tool,argument="revision")]
    query["output"]["base_revision"]="2"*12
    assert audit.audit(doc,tmp_path)["sessions"]["editorial"]["reason"]=="ignored_revision"


@pytest.mark.parametrize("field",["arguments","uncertain","unconfirmed_read"])
def test_call_rejects_internal_fields(tmp_path,field):
    doc = document(tmp_path)
    doc["sessions"][0]["events"][4][field] = True
    assert audit.audit(doc,tmp_path)["sessions"]["editorial"]["reason"] == "call_fields"


@pytest.mark.parametrize("version",[1,2])
def test_historical_read_bounds_both_head_and_retry(version):
    observed = {version:{}}
    audit.check_head(observed,{"version":version})
    with pytest.raises(audit.Invalid,match="read_version"):
        audit.check_head(observed,{"version":version-1})


@pytest.mark.parametrize("cancel_first",[True,False])
def test_late_cancel_and_get_must_agree(cancel_first):
    get,cancel = "get_low_poly_take_job","cancel_low_poly_take_job"
    first,second = (cancel,get) if cancel_first else (get,cancel)
    args = dict(job_id="j",project="default")
    job = dict(**args,kind="check",target={},target_hash="b"*64,plan_hash=None,effects=[],
               rehearsal_id=None,status="succeeded",result={"captures":[]})
    state = {"j":job},{},{},{}
    assert audit.completed_job(first,args,job,*state) == "j"
    assert audit.completed_job(second,args,deepcopy(job),*state) is None
    with pytest.raises(audit.Invalid,match="repeated_report"):
        audit.completed_job(second,args,dict(job,result={"captures":[{}]}),*state)
    with pytest.raises(audit.Invalid,match="job_origin"):
        audit.completed_job(cancel,dict(args,job_id="other"),job,*state)
    empty = {}
    assert audit.completed_job(cancel,args,dict(job,status="cancelled",result=None),state[0],empty,{},{}) is None
    assert not empty


@pytest.mark.parametrize("status",["interrupted","failed","cancelled"])
@pytest.mark.parametrize("failure_first",[True,False])
def test_job_terminal_state_is_final(status,failure_first):
    get,cancel = "get_low_poly_take_job","cancel_low_poly_take_job"
    args = dict(job_id="j",project="default")
    job = dict(**args,kind="check",target={},target_hash="b"*64,plan_hash=None,effects=[],
               rehearsal_id=None,status="queued",result=None)
    state = {"j":job},{},{},{}
    start = "check_low_poly_take"
    done = dict(job,status="succeeded",result={"captures":[]})
    stopped = dict(job,status=status,progress={"phase":status})
    assert audit.completed_job(start,{},job,*state) is None
    assert audit.completed_job(get,args,dict(job,status="running"),*state) is None
    first,second = (stopped,done) if failure_first else (done,stopped)
    audit.completed_job(cancel,args,first,*state)
    assert audit.completed_job(get,args,deepcopy(first),*state) is None
    with pytest.raises(audit.Invalid,match="job_terminal"):
        audit.completed_job(get,args,second,*state)
    with pytest.raises(audit.Invalid,match="job_terminal"):
        audit.completed_job(cancel,args,dict(job,status="running"),*state)
    state[0]["new"] = dict(job,job_id="new")
    assert audit.completed_job(start,{},dict(done,job_id="new"),*state) == "new"


@pytest.mark.parametrize("status",["failed","interrupted","blocked"])
def test_trace_retains_job_failure_but_not_a_blocked_request(status):
    data = session("editorial")
    get = "get_low_poly_take_job"
    data["events"][0]["tools"].append(get)
    query = event(get,dict(project="default",job_id="a"*32),dict(status=status))
    data["events"].insert(3,query)
    for n,item in enumerate(data["events"],1):
        item["seq"] = n
    report = dict(errors=[],decision=[],answer=[])
    calls = audit.trace(data,report)
    assert report["errors"] == [4]
    assert any(c["name"]==get for c in calls) is (status!="blocked")
