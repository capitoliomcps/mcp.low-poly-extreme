"""Offline sound contract, edit CAS, cache independence and sealed movies."""
import base64
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import io
import json
from pathlib import Path
import subprocess
import wave

import pytest

import cinematic_timeline as timeline
import server
import timeline_audio as sound
from test_cinematic_timeline import call
from test_take_edits import request_edit


def wav(value, count=24000):
    data = io.BytesIO()
    with wave.open(data, "wb") as stream:
        stream.setparams((2, 2, 48000, 0, "NONE", ""))
        stream.writeframes(bytes([0, value, 0, 2])*count)
    return data.getvalue()


def ingest(data):
    return call("import_low_poly_timeline_audio", data_base64=base64.b64encode(data).decode(),
                sha256=sha256(data).hexdigest())


@pytest.fixture
def edit(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    scene = call("create_low_poly_scene", scene=dict(name="box", width=320, height=180,
                 animation=dict(frames=12, fps=24), insertion_appearance="color",
                 camera=dict(location=[0,-4,2], target=[0,0,0]),
                 objects=[dict(id="box",kind="cube",location=[1,0,0],color="#aa3311")]))
    ref = {k:scene[k] for k in ("scene_id","revision")}
    return [dict(**ref,first=1,last=4), dict(**ref,first=5,last=8)]


def save(edit, version, **args):
    return call("save_low_poly_timeline", clips=edit, expected_version=version, **args)


def test_audio_contract(edit):
    path = server.workspace_path("default", ".timeline.json")
    legacy = save(edit, 0)
    assert "audio" not in legacy and "audio" not in json.loads(path.read_bytes())
    original = path.read_bytes()
    data = wav(3)
    audio = ingest(data)
    assert ingest(data) == audio
    assert path.read_bytes() == original
    assert sound.position(73,24) == 144000
    assert sound.position(121,24) == 240000 and sound.position(229,24) == 456000
    assert sound.position(337,24) == 672000
    extra = data+b"data"+(4).to_bytes(4,"little")+b"abcd"
    duplicate = extra[:4]+(len(extra)-8).to_bytes(4,"little")+extra[8:]
    for bad in (data[:-4], b"junk", wav(1,0), data[:24]+b"xxxx"+data[28:], duplicate, data[:34]+b"\x0c"+data[35:]):
        with pytest.raises(server.ToolError, match="WAV"):
            ingest(bad)
    with pytest.raises(server.ToolError, match="hash"):
        call("import_low_poly_timeline_audio",data_base64=base64.b64encode(data).decode(),sha256="a"*64)
    with pytest.raises(server.ToolError):
        save(edit, 1, audio_id="/tmp/example.wav")
    with pytest.raises(server.ToolError, match="ausente"):
        save(edit, 1, audio_id="a"*64)
    with pytest.raises(server.ToolError, match="curto"):
        save(edit, 1, audio_id=ingest(wav(1,2))["id"])
    with pytest.raises(server.ToolError, match="remover"):
        save(edit, 1, audio_id=audio["id"],remove_audio=True)
    assert path.read_bytes() == original
    bound = save(edit, 1, audio_id=audio["id"])
    assert bound["version"] == 2 and bound["audio"] == audio
    with pytest.raises(server.ToolError,match="Outra edição"):
        save(edit,1,remove_audio=True)
    assert save(edit,2) == save(edit,2,audio_id=audio["id"]) == bound
    assert call("get_low_poly_timeline") == bound
    server.workspace_path("other").mkdir()
    with pytest.raises(server.ToolError, match="ausente"):
        call("save_low_poly_timeline", project="other", clips=edit, expected_version=0, audio_id=audio["id"])
    assert base64.b64decode(call("get_low_poly_timeline_audio",expected_version=2)["data_base64"]) == data
    with pytest.raises(server.ToolError,match="versão"):
        call("get_low_poly_timeline_audio",expected_version=1)
    roll = dict(type="roll_cut",before_clip=2,output_frame=6)
    proposal = call("plan_low_poly_take", project="default", **request_edit([roll],2))
    assert proposal["status"] == "planned", proposal.get("issues")
    assert proposal["dependencies"]["audio"] == audio
    assert save(proposal["candidate_clips"],2)["audio"] == audio
    assert save([],3)["audio"] == audio
    assert "audio" not in save(edit,4,remove_audio=True)


def test_partial_and_conflict(edit, monkeypatch):
    a,b = [ingest(wav(i))["id"] for i in (1,2)]
    def writer(identity):
        try:
            return save(edit,0,audio_id=identity)
        except server.ToolError as exc:
            assert "Outra edição" in str(exc)
    with ThreadPoolExecutor(2) as pool:
        winners = list(filter(None,pool.map(writer,[a,b])))
    assert winners == [call("get_low_poly_timeline")]
    selected = winners[0]["audio"]
    registry = server.mcp._tool_manager
    original = registry.list_tools()
    monkeypatch.setattr(registry,"list_tools",lambda:[t for t in original if "timeline_audio" not in t.name])
    caps = server.get_low_poly_capabilities()["cinema"]["timeline_audio"]
    assert not caps["preview"] and not caps["import"] and caps["bind"]
    assert call("get_low_poly_timeline") == winners[0]
    assert save(edit[:1],1)["audio"] == selected
    with pytest.raises(server.ToolError,match="indisponível"):
        call("get_low_poly_timeline_audio",expected_version=2)


def test_bad_resource(edit):
    data = wav(1)
    identity = ingest(data)["id"]
    save(edit,0,audio_id=identity)
    file = server.workspace_path("default",".timeline-audio",identity+".wav")
    state = server.workspace_path("default",".timeline.json")
    before = state.read_bytes()
    file.unlink()
    for message in ("ausente","hash","inacessível"):
        for operation in (lambda:save(edit,1), lambda:call("get_low_poly_timeline"),
                          lambda:call("get_low_poly_timeline_audio",expected_version=1),
                          lambda:timeline.export(server,"default",1)):
            with pytest.raises(server.ToolError, match=message):
                operation()
        assert state.read_bytes() == before
        if message=="ausente":
            file.write_bytes(wav(2))
        elif message=="hash":
            with pytest.raises(server.ToolError,match="hash"):
                ingest(data)
            assert file.read_bytes() == wav(2)
            file.unlink()
            file.symlink_to(state)
    file.unlink()
    ingest(data)
    changed=json.loads(before)
    changed["audio"]["samples"]+=1
    state.write_text(json.dumps(changed))
    with pytest.raises(server.ToolError,match="divergente"):
        save(edit,1)


def test_export_and_races(edit, monkeypatch):
    def output(version, guides=False):
        result=call("export_low_poly_timeline"+("_guides" if guides else ""),expected_version=version)
        return result, timeline.verify_delivery(result["folder"],result["index_sha256"])
    # The global track spans the overlap once, regardless of the number of layers.
    edit[1].update(transition="dissolve",transition_frames=2)
    first,second=ingest(wav(3)),ingest(wav(7))
    save(edit,0,audio_id=first["id"])
    a,one=output(1)
    assert one["audio"]==first and one["encoded_audio"]["samples"]==12000
    assert [row["audio_sample"] for row in one["frame_map"]] == list(range(0,12000,2000))
    save(edit,1,audio_id=second["id"])
    b,two=output(2)
    assert b["cache"]["image_hits"]==8 and not b["cache"]["images"]
    assert b["cache"]["mix_hits"]==2 and not b["cache"]["mixes"]
    assert one["edit_sha256"]!=two["edit_sha256"] and two["audio"]==second
    assert one["files"][0]["refs_sha256"]==two["files"][0]["refs_sha256"]
    assert one["encoded_audio"]!=two["encoded_audio"]
    c,clay=output(2,True)
    assert clay["encoded_audio"]==two["encoded_audio"]
    for item in clay["files"][:-1]:
        assert not subprocess.check_output(["ffprobe","-v","error","-select_streams","a","-show_streams",
                                            str(Path(c["folder"])/item["video"])])
    assert timeline.verify_delivery(a["folder"],a["index_sha256"])==one
    folder=Path(a["folder"]).parent
    keep=set(folder.iterdir())
    run=server.run_node
    def change(script,*args,**kwargs):
        result=run(script,*args,**kwargs)
        if script=="render.mjs":
            if mutation=="media":
                path=server.workspace_path("default",".timeline-audio",second["id"]+".wav")
                path.write_bytes(wav(4))
            elif mutation=="substitute":
                out=Path(args[args.index("--out")+1])
                movie=out/"scene.mp4"
                movie.write_bytes(Path(a["file"]).read_bytes())
                report=json.loads((out/"render.json").read_bytes())
                report["files"][0]["sha256"]=sha256(movie.read_bytes()).hexdigest()
                server.write_json(out/"render.json",report)
            else:
                save(edit,2,audio_id=first["id"])
        return result
    monkeypatch.setattr(server,"run_node",change)
    for mutation in ("substitute","media","version"):
        with pytest.raises(server.ToolError,match="divergente|mudou"):
            timeline.export(server,"default",2)
        assert set(folder.iterdir())==keep
        if mutation=="media":
            server.workspace_path("default",".timeline-audio",second["id"]+".wav").write_bytes(wav(7))


def test_retry_checks_stored_manifest_before_idempotent_return(edit):
    a, b = ingest(wav(1)), ingest(wav(2))
    state = server.workspace_path("default", ".timeline.json")
    save(edit, 0, audio_id=a["id"])
    for origin in (False, 1234):
        data = json.loads(state.read_bytes())
        data["audio"]["origin_sample"] = origin
        state.write_text(json.dumps(data))
        broken = state.read_bytes()
        for clips in (edit, edit[:1]):
            with pytest.raises(server.ToolError, match="Manifesto de áudio"):
                save(clips, 1, audio_id=a["id"])
            assert state.read_bytes() == broken
    assert save(edit, 1, audio_id=b["id"])["audio"] == b
    data = json.loads(state.read_bytes())
    data["audio"]["origin_sample"] = False
    state.write_text(json.dumps(data))
    assert "audio" not in save(edit, 2, remove_audio=True)


@pytest.mark.parametrize("compact", [False, True])
def test_edit_duration_checked_before_hash(tmp_path, monkeypatch, compact):
    from test_take_plan import seed, args, SCENE, NEW, REV, LIGHT
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", str(int(compact)))
    project = seed(tmp_path, compact)
    data = wav(1, 16000)
    audio = call("import_low_poly_timeline_audio", project="estacao", sha256=sha256(data).hexdigest(),
                 data_base64=base64.b64encode(data).decode())
    clip = dict(scene_id="plataforma", revision=REV, first=1, last=8)
    call("save_low_poly_timeline", project="estacao", expected_version=7, clips=[clip], audio_id=audio["id"])
    original = (project/".timeline.json").read_bytes()

    def plan(basis, clips, version=8):
        ops = [] if basis["kind"] == "timeline" else [LIGHT]
        ops.append(dict(type="edit", clips=clips))
        return call("plan_low_poly_take", **args("Cortes.", ops, basis=dict(basis, expected_version=version)))

    fixed = dict(kind="timeline")
    for basis in (fixed, NEW, SCENE):
        local = clip if basis == fixed else dict(first=1, camera="camera")
        good = plan(basis, [dict(local, last=8)])
        assert good["status"] == "planned" and good["plan_hash"]
        bad = plan(basis, [dict(local, last=9)])
        assert bad["status"] == "blocked" and bad["plan_hash"] is None
        assert "Áudio mais curto" in bad["issues"][0]["message"]
    # Nine source frames, but one shared frame yields eight displayed frames.
    mixed = [dict(clip,last=4),dict(clip, first=5,last=9,transition="dissolve",transition_frames=1)]
    assert plan(fixed, mixed)["plan_hash"]
    assert (project/".timeline.json").read_bytes() == original
    call("save_low_poly_timeline", project="estacao", expected_version=8, clips=[clip], remove_audio=True)
    for basis in (fixed, NEW, SCENE):
        local = clip if basis == fixed else dict(first=1, camera="camera")
        assert plan(basis, [dict(local,last=9)], 9)["plan_hash"]


def test_reject_replayed_audio_and_non_silent_shots(edit, monkeypatch):
    import shutil
    clips = [edit[0]]
    a, b = ingest(wav(1)), ingest(wav(2))
    save(clips, 0, audio_id=a["id"])
    original = timeline.export(server, "default", 1)
    base = Path(original["folder"])
    guides = Path(call("export_low_poly_timeline_guides", expected_version=1)["folder"])
    keep = set(base.parent.iterdir())
    run = server.run_node

    def replay(script, *args, **kwargs):
        if script != "render.mjs":
            return run(script, *args, **kwargs)
        out = Path(args[args.index("--out")+1])
        if fault == "shot":
            shutil.copytree(guides, out, dirs_exist_ok=True)
            for path in out.iterdir():
                if path.name != "render.json" and path.suffix != ".mp4":
                    path.unlink()
            shutil.copyfile(out/"scene.mp4", out/"shot-001.mp4")
            report = server.read_json(out/"render.json")
            report["files"][0]["sha256"] = report["files"][1]["sha256"]
            server.write_json(out/"render.json", report)
        else:
            for name in ("scene.mp4","render.json"):
                shutil.copyfile(base/name, out/name)
            if fault == "hidden":
                report = server.read_json(out/"render.json")
                del report["audio_sha256"]
                server.write_json(out/"render.json", report)

    monkeypatch.setattr(server, "run_node", replay)
    fault = "shot"
    with pytest.raises(server.Refusal, match="sem áudio.*shot-001"):
        timeline.export(server, "default", 1, dict(model="happywan", look="Natural"))
    for version, options in ((2, dict(audio_id=b["id"])), (3, dict(remove_audio=True))):
        save(clips, version-1, **options)
        for fault in (["movie"] if version == 2 else ["movie","hidden"]):
            with pytest.raises(server.Refusal, match="Áudio divergente|sem áudio"):
                timeline.export(server, "default", version)
            assert set(base.parent.iterdir()) == keep
            timeline.verify_delivery(base, original["index_sha256"])


def test_cancel_at_last_audio_capture(edit, monkeypatch, tmp_path):
    save(edit, 0, audio_id=ingest(wav(2))["id"])
    capture = sound.capture
    folder = server.workspace_path("default", "montagens")

    def cancel_when_sealed(*args, **kwargs):
        if list(folder.glob("tmp*/delivery/index.json")):
            (tmp_path/"cancel").touch()
        return capture(*args, **kwargs)

    monkeypatch.setattr(sound, "capture", cancel_when_sealed)
    with pytest.raises(server.Refusal, match="cancelada"):
        timeline.export(server, "default", 1, control=tmp_path)
    assert (tmp_path/"cancel").exists() and not list(folder.glob("timeline-*"))
