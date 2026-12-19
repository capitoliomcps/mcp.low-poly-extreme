"""EXT-020-09b • directed revision gate, decoded files and atomic publication."""
import asyncio
from hashlib import sha256
import json
import os
import shutil
from pathlib import Path

from PIL import Image
import pytest

import cinematic_timeline as timeline
import server
from test_take_edits import build_source, invoke, PROJECT


def load(path):
    return json.loads(path.read_bytes())


def record(name, data):
    if root := os.getenv("EXPORT_EVIDENCE"):
        (Path(root)/(name+".json")).write_text(json.dumps(data, indent=2))


@pytest.fixture
def selected(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    src = build_source("yes")
    clips = [dict(**src, first=93, last=96, camera_id="dupla"),
             dict(**src, first=97, last=100, camera_id="escuta", transition="dissolve", transition_frames=2)]
    invoke("save_low_poly_timeline", expected_version=0, clips=clips)
    return server.revision_path(PROJECT, **src)


def test_guides_and_actual_delivery(selected):
    result = invoke("export_low_poly_timeline_guides", expected_version=1, depth=True, masks=True)
    folder = Path(result["folder"])
    index = load(folder/"index.json")
    report = load(folder/"render.json")
    assert sha256((folder/"index.json").read_bytes()).hexdigest() == result["index_sha256"]
    assert index["passes"] == ["clay", "depth", "ids"]
    assert "swiftshader" in report["renderer"].lower()
    assert [x["probe"]["decoded_frames"] for x in index["files"]] == [4,4,6]
    assert index["version"] == 1 and index["sources"][0]["manifest"]["compiler"] == "take/1.11"
    assert len(index["warnings"]) == 3
    assert [[s["frame"] for s in row["layers"]] for row in index["frame_map"]] == [
        [93], [94], [95,97], [96,98], [99], [100]]
    text = (folder/"shot-001-combined.txt").read_text()
    assert "left thumb" in text and "Accent resposta at local frame 3" in text
    assert "finishing" in text and "silhouettes" in text
    assert load(folder/"shot-001.json")["edit_sha256"] == index["edit_sha256"]
    assert report["cache"]["world_restores"] == 16
    for name, digest in index["hashes"].items():
        assert sha256((folder/name).read_bytes()).hexdigest() == digest
    assert len(report["auxiliary"]) == 16
    for item in report["auxiliary"]:
        with Image.open(folder/item["file"]) as image:
            assert image.size == (960,540)
            assert image.mode == "I;16" if item["pass"]=="depth" else image.mode in ("RGB","RGBA")
            assert len(set(image.getdata())) > 2
        base = next(r for shot in report["shots"] for r in shot if r["frame"] == item["frame"])
        assert base["world"] == item["world"] and base["pose"] == item["pose"]
    assert timeline.verify_delivery(folder,result["index_sha256"]) == index
    if root := os.getenv("EXPORT_EVIDENCE"):
        shutil.copytree(folder, Path(root)/"package")
    # A new viewer, no sequence bridge or shared world samples, same Q95.
    reference = folder.parent/"reference"
    reference.mkdir()
    scene = server.read_json(selected/"scene.json")
    scene["active_camera"] = "dupla"
    server.write_json(reference/"scene.json",scene)
    server.run_node("build-preview.mjs","--spec",str(reference/"scene.json"),"--out",str(reference),
                    "--no-impacts",timeout=90)
    for mode, script, flags, file in [("ids","render.mjs",["--mode","ids"],"preview.png"),
                                      ("depth","render-depth.mjs",[],"depth-16.png")]:
        server.run_node(script,"--input",str(reference/"scene.html"),"--out",str(reference),
                        "--frame","95",*flags,timeout=90)
        with Image.open(reference/file) as a, Image.open(folder/"shot-001"/mode/"000003.png") as b:
            if mode=="ids":
                a,b=a.convert("RGB"),b.convert("RGB")
            assert a.tobytes()==b.tobytes()
    (folder/"shot-001-combined.txt").write_text("changed")
    with pytest.raises(ValueError,match="divergente"):
        timeline.verify_delivery(folder,result["index_sha256"])
    record("passes",report)


def test_cache_failures_cancel_and_race(selected, monkeypatch, tmp_path):
    before = invoke("export_low_poly_timeline", expected_version=1)
    path = Path(before["file"])
    folder = path.parent.parent
    saved = path.read_bytes()
    second = invoke("export_low_poly_timeline", expected_version=1)
    assert second["cache"]["image_hits"] == 8 and second["cache"]["mix_hits"] == 2
    assert second["cache"]["viewers"] == 0
    assert second["cache"]["images"] == 0 and saved == Path(second["file"]).read_bytes()
    keep = set(folder.iterdir())
    report = load(path.parent/"render.json")
    key = report["shots"][0][2]["key"]
    (folder/".frames-v1"/key).write_bytes(b"bad")
    control = tmp_path/"control"
    control.mkdir()
    errors = {}
    with monkeypatch.context() as m:
        m.setenv("LOW_POLY_FFMPEG",str(tmp_path/"missing"))
        with pytest.raises(RuntimeError) as err:
            timeline.export(server,PROJECT,1)
        errors["encoder"] = str(err.value)
        assert (folder/".frames-v1"/key).stat().st_size > 3
    with monkeypatch.context() as m:
        m.setenv("LOW_POLY_CHROMIUM_PATH",str(tmp_path/"missing"))
        with pytest.raises(RuntimeError) as err:
            timeline.export(server,PROJECT,1)
        errors["renderer"] = str(err.value)
    (control/"cancel").touch()
    with pytest.raises(server.Refusal,match="cancelada"):
        timeline.export(server,PROJECT,1,control=control)
    run = server.run_node
    def change(script,*args,**kwargs):
        result = run(script,*args,**kwargs)
        if script == "render.mjs":
            out = Path(args[args.index("--out")+1])
            if mutation == "truncated":
                (out/"scene.mp4").write_bytes(saved[:40])
            elif mutation == "divergent":
                (out/"scene.mp4").write_bytes(saved[:-1]+bytes([saved[-1]^1]))
            else:
                invoke("save_low_poly_timeline",expected_version=1,clips=[])
        return result
    monkeypatch.setattr(server,"run_node",change)
    for mutation in ("truncated","divergent","version"):
        with pytest.raises(server.Refusal,match="mudou|divergente") as err:
            timeline.export(server,PROJECT,1)
        errors[mutation] = str(err.value)
        assert path.read_bytes()==saved and set(folder.iterdir())==keep
    record("failures",dict(errors=errors,cold=before["cache"],warm=second["cache"],
                            preserved=sha256(saved).hexdigest()))


def test_manifest_and_connection_gate(selected, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(server.take_plan,"capabilities",lambda _:dict(read_timeline=False))
        with pytest.raises(Exception, match="sem leitura"):
            invoke("export_low_poly_timeline",expected_version=1)
    with pytest.raises(Exception,match="versão"):
        invoke("export_low_poly_timeline",expected_version=0)
    path = selected/"take-manifest.json"
    path.write_text(json.dumps(dict(load(path), compiler="changed")))
    monkeypatch.setattr(server,"run_node",lambda *a,**kw:pytest.fail("rendered an invalid revision"))
    for suffix in ("","_guides"):
        with pytest.raises(ValueError,match="manifesto"):
            timeline.export(server,PROJECT,1,dict(model="happywan",look="Natural") if suffix else None)


def test_cancel_during_capture(selected):
    class Cancel:
        request_context = True
        async def report_progress(self,*args):
            record("cancel",args)
            raise asyncio.CancelledError()
    root = server.workspace_path(PROJECT,"montagens")
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(timeline._run_export(server.mcp,server,Cancel(),PROJECT,1,
                                         dict(model="happywan",look="Natural"),depth=True,masks=True))
    assert not [p for p in root.iterdir() if p.name != ".frames-v1"]


@pytest.fixture
def cube(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    result = invoke("create_low_poly_scene", scene=dict(
        name="cube", width=320, height=180, insertion_appearance="color", appearance="color",
        animation=dict(frames=2, fps=24), camera=dict(location=[0,-4,2], target=[0,0,0], lens=36),
        objects=[dict(id="block", kind="cube", location=[0,0,0], color="#aa3311",
                      keyframes=[dict(frame=2,location=[.015,0,0])])]))
    ref = {k:result[k] for k in ("scene_id","revision")}
    timeline.save(server, PROJECT, 0, [timeline.Clip(**ref, first=1, last=2)])
    return server.revision_path(PROJECT, **ref)


def test_stdio_cancellation_after_index(cube):
    import sys
    import scene_catalog

    root = server.workspace_path(PROJECT)
    folder = root/"montagens"
    export = dict(name="export_low_poly_timeline", arguments=dict(expected_version=1))

    async def run():
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "server.py", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL)

        async def send(method, params, number=None):
            row = dict(jsonrpc="2.0", method=method, params=params)
            if number is not None:
                row["id"] = number
            proc.stdin.write(json.dumps(row).encode()+b"\n")
            await proc.stdin.drain()
            if number is None or number == 2:
                return
            while True:
                answer = json.loads(await asyncio.wait_for(proc.stdout.readline(), 60))
                if answer.get("id") == number:
                    return answer["result"]

        try:
            init = await send("initialize",dict(protocolVersion="2025-11-25",capabilities={},
                                               clientInfo=dict(name="test",version="1")),1)
            assert init["protocolVersion"] == "2025-11-25"
            await send("notifications/initialized", {})
            with scene_catalog._locked(root):
                await send("tools/call", export, 2)
                async with asyncio.timeout(60):
                    while not list(folder.glob("tmp*/delivery/index.json")):
                        await asyncio.sleep(.02)
                for ping in (3,4):
                    await send("notifications/cancelled", dict(requestId=2,reason="test"))
                    await send("ping", {}, ping)
                await asyncio.sleep(.5)
                assert not list(folder.glob("timeline-*"))
            async with asyncio.timeout(30):
                while list(folder.glob("tmp*")):
                    await asyncio.sleep(.05)
            assert not list(folder.glob("timeline-*"))
            control = await send("tools/call", export, 5)
            assert not control.get("isError") and len(list(folder.glob("timeline-*"))) == 1
            record("stdio", dict(protocol=init["protocolVersion"], cancellations=2, after_release=0, control=1))
        finally:
            proc.stdin.close()
            try:
                await asyncio.wait_for(proc.wait(), 8)
            except TimeoutError:
                proc.terminate()
                await proc.wait()
    asyncio.run(run())


def test_swapped_neighbours_and_legacy_guide(cube, monkeypatch, tmp_path):
    result = timeline.export(server, PROJECT, 1)
    out = Path(result["folder"])
    keep = set(out.parent.iterdir())
    wrapper = tmp_path/"swap"
    wrapper.write_text("""#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if 'libx264' in args:
    args[-1:-1] = ['-vf','reverse']
os.execvp('ffmpeg', ['ffmpeg', *args])
""")
    wrapper.chmod(0o700)
    with monkeypatch.context() as m:
        m.setenv("LOW_POLY_FFMPEG", str(wrapper))
        with pytest.raises(RuntimeError, match="Ordem visual"):
            timeline.export(server, PROJECT, 1)
    original = server.run_node
    def change(script, *args, **kw):
        value = original(script, *args, **kw)
        if script == "render.mjs":
            path = cube/"scene.json"
            data = load(path)
            data["camera"]["lens"] = 80
            data["objects"][0]["id"] = "replacement"
            server.write_json(path,data)
        return value
    monkeypatch.setattr(server,"run_node",change)
    with pytest.raises(server.Refusal, match="revisão mudou"):
        timeline.export(server, PROJECT, 1, dict(model="happywan", look="Real"))
    assert set(out.parent.iterdir()) == keep
    timeline.verify_delivery(out,result["index_sha256"])


@pytest.mark.parametrize("compact",[False,True])
@pytest.mark.parametrize("kind",["physics","impacts"])
def test_verified_track_used_by_export(tmp_path, monkeypatch, compact, kind):
    import subprocess
    from test_take_commit import _install, REV, call, proposal, SCENE
    from test_impact_wiring import studio

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY",str(int(compact)))
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    drop = kind == "physics"
    if drop:
        spec = Path("examples/extreme-queda.json").read_bytes()
        raw = subprocess.check_output(["node","scripts/simulate-drop.mjs","examples/extreme-queda.json"])
    else:
        scene = studio(pose_events={"cone":[dict(at=1,location=[6,.3,0],rotation_z=0)]})
        spec = json.dumps(scene).encode()
        raw = json.dumps(server.simulate_impacts(scene)).encode()
    filename = "physics-poses.json" if drop else "impact-poses.json"
    meta = dict(project="estacao",scene_id="plataforma",revision=REV,created_at="2026-01-01")
    meta[kind] = dict(poses_sha256=sha256(raw).hexdigest())
    _install(tmp_path, compact, meta, {"scene.json":spec,filename:raw,"revision.json":json.dumps(meta).encode()})
    receipt = call(proposal(SCENE))
    assert receipt["applied"], receipt
    clip = timeline.Clip(scene_id="plataforma",revision=receipt["revision"],first=6,last=6)
    timeline.save(server,"estacao",0,[clip])
    path = server.revision_path("estacao","plataforma",clip.revision)/filename
    original = server.read_json
    read_bytes = server.revision_bytes
    raw = read_bytes(path)
    data = json.loads(raw)
    for pose in data["poses"] if drop else data["tracks"]["cone"][0]["poses"]:
        pose[0] += 3
    altered = json.dumps(data).encode()

    def substitute(p,*a,**kw):
        if p != path:
            return original(p,*a,**kw)
        if compact:
            return json.loads(altered)
        try:
            p.write_bytes(altered)
            return original(p,*a,**kw)
        finally:
            p.write_bytes(raw)

    def capture():
        r = timeline.export(server, "estacao", 1)
        out = Path(r["folder"])
        source = timeline.verify_delivery(out,r["index_sha256"])["sources"][0]
        return dict(track=source["manifest"]["tracks"][kind], png=load(out/"render.json")["output"][0]["sha256"],
                    mp4=sha256((out/"scene.mp4").read_bytes()).hexdigest())

    first = capture()
    monkeypatch.setattr(server,"read_json",substitute)
    second = capture()
    assert read_bytes(path) == raw
    record(f"{kind}-{int(compact)}", dict(normal=first, substitution=second))
    assert first == second and first["track"] == sha256(raw).hexdigest()
    # Also substitute the bytes precisely at the independent freeze, between
    # manifest validation and preparation. Restoring before promotion is too late.
    reads = 0
    def during_freeze(p):
        nonlocal reads
        if p == path:
            reads += 1
            if reads == 2:
                return altered
        return read_bytes(p)
    monkeypatch.setattr(server,"revision_bytes",during_freeze)
    with pytest.raises(ValueError, match="Trilha|manifesto"):
        capture()
    assert reads == 2 and read_bytes(path) == raw


def test_omitted_layers_never_promoted(selected, monkeypatch):
    guides = dict(model="happywan",look="Real")
    def export():
        return timeline.export(server, PROJECT, 1, guides, depth=True, masks=True)
    valid = export()
    saved = Path(valid["folder"])
    keep = set(saved.parent.iterdir())
    original = server.run_node
    # Replay a real report of two overlapping shots. Drop one element at a
    # time, including a layer that would otherwise disappear in the dissolve.
    def faulty(script, *args, **kw):
        if script != "render.mjs":
            return original(script,*args,**kw)
        out = Path(args[args.index("--out")+1])
        report = load(saved/"render.json")
        for name in ["scene.mp4","shot-001.mp4","shot-002.mp4","shot-001","shot-002"]:
            if (saved/name).is_dir():
                shutil.copytree(saved/name,out/name)
            else:
                shutil.copy2(saved/name,out/name)
        if case in ("depth","ids"):
            report["passes"].remove(case)
            del report[case]
            report["auxiliary"] = [a for a in report["auxiliary"] if a["pass"] != case]
            for folder in out.glob("shot-???"):
                shutil.rmtree(folder/case)
        elif case == "file":
            (out/"shot-001/ids/000003.png").unlink()
        elif case == "auxiliary":
            report["auxiliary"].pop(2)
        elif case == "shot":
            report["shots"][0].pop(2)
        elif case == "mix":
            report["output"][2] = report["output"][3]
        elif case == "video":
            report["files"].pop(0)
            (out/"shot-001.mp4").unlink()
        elif case == "map":
            report["auxiliary"][2]["world"] = report["shots"][1][0]["world"]
        elif case == "camera":
            report["shots"][0][2]["camera"] = "escuta"
        server.write_json(out/"render.json",report)
    monkeypatch.setattr(server,"run_node",faulty)
    errors = {}
    for case in ("depth","ids","file","auxiliary","shot","mix","video","map","camera"):
        with pytest.raises(server.Refusal, match="divergente") as error:
            export()
        errors[case] = str(error.value)
        assert set(saved.parent.iterdir()) == keep
    timeline.verify_delivery(saved,valid["index_sha256"])
    record("omissions",errors)


def test_boundary_accent_at_last_visible_frame(tmp_path, monkeypatch):
    from copy import deepcopy
    from test_take_commit import call, proposal
    from test_take_plan import args, EVENT, NEW, LIGHT
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY","0")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    basis, event = deepcopy(NEW), deepcopy(EVENT)
    basis["scene"].update(width=320,height=180,animation=dict(frames=5,fps=24))
    event["event"].update(setup_at=1/24,at=4.75/24,resolve_at=5/24)
    result = call(proposal(basis,data=args("Acento final",[event,LIGHT],basis=basis)))
    assert result["applied"]
    clip = timeline.Clip(scene_id=result["scene_id"],revision=result["revision"],first=5,last=5)
    timeline.save(server,"estacao",0,[clip])
    r = timeline.export(server,"estacao",1,dict(model="happywan",look="Real"))
    folder = Path(r["folder"])
    index = timeline.verify_delivery(folder,r["index_sha256"])
    accent, = index["clips"][0]["accents"]
    assert (accent["frame"],accent["local"],accent["output"]) == (5,1,1)
    assert "source Q5, edit Q1" in (folder/"shot-001-motion.txt").read_text()


@pytest.mark.parametrize("stamp",[60.2,60.4])
def test_vehicle_cut_fractional_event(tmp_path, monkeypatch, stamp):
    import subprocess
    from test_scene_continuity import create, call
    from take_plan import InvalidTrack, frozen_tracks, saved_scene

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY","0")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    src = create("caixa",width=320,height=180,animation=dict(frames=97,fps=24),
                 camera=dict(location=[7,-8,4],target=[5,3,0],lens=36),
                 vehicle_impact_response=True,objects=[
                     dict(id="azul",kind="car",variant="sedan",location=[-12,0,0],
                          keyframes=[dict(frame=97,location=[12,0,0])]),
                     dict(id="caixa",kind="cube")],
                 pose_events=dict(caixa=[dict(at=1,location=[0,0,0]),dict(at=stamp,location=[6,5,0])]))
    cut = call("continue_low_poly_scene",scene_id=src["scene_id"],base_revision=src["revision"],
               mode="vehicles",frame=40)
    assert cut["summary"]["contact_history"] == "replayed"
    def path(r):
        return server.revision_path(PROJECT,r["scene_id"],r["revision"])
    folder = path(cut)
    source = load(path(src)/"scene.json")
    original = load(path(src)/"impact-poses.json")["tracks"]["caixa"]
    data = load(folder/"scene.json")
    impacts = load(folder/"impact-poses.json")
    segments = impacts["tracks"]["caixa"]
    expected = round(stamp-39,9)
    assert source["pose_events"]["caixa"][1]["at"] == original[1]["at"] == stamp
    assert segments[0]["poses"][:200] == original[0]["poses"][390:590]
    assert segments[1]["poses"][:20] == original[1]["poses"][:20]
    assert segments[1]["at"] == expected

    def preview(scene):
        # Sample both actual world transforms and the query used in the editor.
        cmd = """
        import {engine} from './scripts/node-scene.mjs';
        import {readFileSync} from 'node:fs';
        const {spec,frames}=JSON.parse(readFileSync(0));
        const {buildScene}=await engine(), v=buildScene(spec);
        console.log(JSON.stringify(frames.map(q=>{
          v.draw(q);
          const {x,y,z}=v.getSceneObject('caixa').position;
          return {q,world:[x,-z,y],query:v.getPosePosition('caixa',q).location};
        })));
        """
        request = dict(spec=dict(scene,impact_poses=impacts),frames=[expected-.01,expected,22,23,24])
        return json.loads(subprocess.check_output(["node","--input-type=module","-e",cmd],input=json.dumps(request).encode()))

    def movie(ref,first,last,version):
        clip = timeline.Clip(scene_id=ref["scene_id"],revision=ref["revision"],first=first,last=last)
        timeline.save(server,PROJECT,version,[clip])
        result = timeline.export(server,PROJECT,version+1)
        index = timeline.verify_delivery(result["folder"],result["index_sha256"])
        assert index["files"][0]["probe"]["decoded_frames"] == last-first+1
        return index["files"][0]["sha256"]

    trace = dict(original=stamp,event=data["pose_events"]["caixa"][1]["at"],track=segments[1]["at"],
                 preview=preview(data))
    record("event-"+str(stamp),trace)
    trace["first"] = movie(cut,1,1,0)
    assert trace["event"] == expected
    trace["movie"] = movie(cut,20,24,1)
    # Build a separate legacy fixture. Never update it during reads.
    legacy = dict(scene_id=cut["scene_id"],revision="0123456789ab")
    old = folder.parent/legacy["revision"]
    old.mkdir()
    meta = dict(load(folder/"revision.json"),revision=legacy["revision"])
    data["pose_events"]["caixa"][1]["at"] = stamp-40+1
    server.write_json(old/"scene.json",data)
    server.write_json(old/"revision.json",meta)
    shutil.copy2(folder/"impact-poses.json",old/"impact-poses.json")
    before = {p.name:p.read_bytes() for p in old.iterdir()}
    trace["legacy"] = preview(data)
    assert trace["preview"] == trace["legacy"]
    assert trace["preview"][0]["world"] != trace["preview"][1]["world"]
    for sample in trace["preview"][1:]:
        assert sample["query"] == pytest.approx(sample["world"])
        tick = (sample["q"]-expected)*10
        p = segments[1]["poses"][round(tick)]
        assert sample["world"] == pytest.approx([p[0],-p[2],p[1]],abs=1e-6)
    trace["legacy_movie"] = movie(legacy,20,24,2)
    assert trace["movie"] == trace["legacy_movie"]
    assert before == {p.name:p.read_bytes() for p in old.iterdir()}
    if stamp == 60.2:
        with pytest.raises(InvalidTrack):
            frozen_tracks(server,old,saved_scene(data),dict(meta,take={}))
    data["pose_events"]["caixa"][1]["at"] = expected+1e-10
    with pytest.raises(InvalidTrack):
        frozen_tracks(server,old,saved_scene(data),meta)
    record("event-"+str(stamp),trace)


@pytest.mark.parametrize("compact",["0","1"])
def test_vehicle_cut_terminal_event(tmp_path, monkeypatch, compact):
    from test_scene_continuity import create, call
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY",compact)
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    src = create("caixa",width=320,height=180,vehicle_impact_response=True,
                 animation=dict(frames=97,fps=24,speed_windows=[
                     dict(start=0,end=1,rate=1+1/18),dict(start=2,end=4,rate=2)]),
                 objects=[dict(id="azul",kind="car",variant="sedan",location=[-12,0,0],
                               keyframes=[dict(frame=97,location=[12,0,0])]),
                          dict(id="caixa",kind="cube")],
                 pose_events=dict(caixa=[dict(at=1,location=[0,0,0]),dict(at=124/3+96,location=[8,0,0])]))
    cut = call("continue_low_poly_scene",scene_id=src["scene_id"],base_revision=src["revision"],
               mode="vehicles",frame=40)
    ref = {k:cut[k] for k in ("scene_id","revision")}
    scene,raw,poses,source = timeline._capture_source(server,PROJECT,**ref)
    assert [e.at for e in scene.pose_events["caixa"]] == [1,97.000000001]
    assert [s["at"] for s in poses["impact_poses"]["tracks"]["caixa"]] == [1]
    timeline.save(server,PROJECT,0,[timeline.Clip(**ref,first=q,last=q) for q in (1,97)])
    result = timeline.export(server,PROJECT,1)
    index = timeline.verify_delivery(result["folder"],result["index_sha256"])
    assert index["files"][0]["probe"]["decoded_frames"] == 2
    assert timeline._capture_source(server,PROJECT,**ref) == (scene,raw,poses,source)
    record("terminal-"+compact,dict(source=source,video=index["files"][0]))


@pytest.mark.parametrize("end",[97,240])
@pytest.mark.parametrize("strict",[False,True])
def test_frozen_terminal_segments(tmp_path,end,strict):
    from test_impact_wiring import studio, GOOD
    from take_plan import InvalidTrack, frozen_tracks, saved_scene
    times = [end-1e-9,end,end+1e-9,end+2e-9]
    scene = saved_scene(studio(animation=dict(frames=end,fps=24),
                               pose_events=dict(cone=[dict(at=t,location=[6,1,0]) for t in times])))
    def check(starts, changed=False):
        segments = [dict(GOOD["tracks"]["cone"][0],at=t) for t in starts]
        raw = json.dumps(dict(GOOD,tracks=dict(cone=segments))).encode()
        (tmp_path/"impact-poses.json").write_bytes(raw + (b" " if changed else b""))
        meta = dict(impacts=dict(poses_sha256=sha256(raw).hexdigest()))
        frozen_tracks(server,tmp_path,scene,meta,strict=strict)
    check(times[:2])  # The two visible marks.
    check(times[:3])  # Historical extra segment, exactly on the next authored mark.
    for bad in [times[:1],times[1:3],times[:1]+times[2:3],times[:2]+[end],times,
                [end-1e-9,end+1e-10],times[:2]+[end+1e-10]]:
        with pytest.raises(InvalidTrack):
            check(bad)
    with pytest.raises(InvalidTrack):
        check(times[:2],changed=True)


@pytest.mark.parametrize("name,window,stamp,marks",[
    ("retimed",(.8,1.4,1.5),47.2,[46.2,47.2,48.2]),
    ("computed",(.4,1.6,1.5),1+24*2.225,[53.2,54.4,55.4]),
    ("literal",(.4,1.6,1.5),54.4,[53.2,54.4,55.4]),
    ("fraction",(0,1,1+1/18),124/3,[40.333333333,41.333333333,42.333333333]),
])
def test_vehicle_cut_on_retimed_event(tmp_path, monkeypatch, name, window, stamp, marks):
    import subprocess
    from test_scene_continuity import create, call

    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY","0")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK","0")
    start,end,rate = window
    src = create("caixa",width=320,height=180,vehicle_impact_response=True,
                 animation=dict(frames=97,fps=24,speed_windows=[dict(start=start,end=end,rate=rate)]),
                 objects=[dict(id="azul",kind="car",variant="sedan",location=[-12,0,0],
                               keyframes=[dict(frame=97,location=[12,0,0])]),
                          dict(id="caixa",kind="cube")],
                 pose_events=dict(caixa=[dict(at=1,location=[0,0,0]),dict(at=stamp,location=[8,0,0])]))
    folder = server.revision_path(PROJECT,src["scene_id"],src["revision"])
    cmd = """
    import {engine} from './scripts/node-scene.mjs';
    import {describeTransportClock} from './web/transport-clock.js';
    import {readFileSync} from 'node:fs';
    const {spec,frames}=JSON.parse(readFileSync(0));
    const view=(await engine()).buildScene(spec);
    console.log(JSON.stringify(frames.map(q=>{
      view.draw(q);
      const {x,y,z}=view.getSceneObject('caixa').position;
      return {q,world:[x,-z,y],query:view.getPosePosition('caixa',q).location,
              panel:describeTransportClock(q,spec.animation).sourceFrame,raw:view.getCameraPose().source_frame};
    })));
    """
    def sample_view(path,frames):
        spec = dict(load(path/"scene.json"),impact_poses=load(path/"impact-poses.json"))
        data = json.dumps(dict(spec=spec,frames=frames)).encode()
        return json.loads(subprocess.check_output(["node","--input-type=module","-e",cmd],input=data))
    samples = sample_view(folder,[39,40,41])
    clips = []
    for sample,mark in zip(samples,marks,strict=True):
        q = sample["q"]
        cut = call("continue_low_poly_scene",scene_id=src["scene_id"],base_revision=src["revision"],
                   mode="vehicles",frame=q)
        path = server.revision_path(PROJECT,cut["scene_id"],cut["revision"])
        scene = load(path/"scene.json")
        events = scene["pose_events"]["caixa"]
        tracks = load(path/"impact-poses.json")["tracks"]["caixa"]
        times = [e["at"] for e in events]
        assert times == [t["at"] for t in tracks] and times[0] == 1
        assert times == sorted(set(times)) and len(times) == 1 + (stamp > mark)
        if name=="retimed":
            assert times == ([1,2] if q==39 else [1])
        assert sample["panel"] == mark
        assert sample["raw"] == cut["summary"]["source_frame"]
        assert sample["world"] == pytest.approx(sample["query"])
        assert events[0]["location"] == pytest.approx(sample["world"])
        first,second = sample_view(path,[1,2])
        assert first["world"] == pytest.approx(sample["world"],abs=1e-5)
        assert first["query"] == pytest.approx(first["world"])
        assert second["query"] == pytest.approx(second["world"])
        if stamp <= round(mark+1,9):
            assert second["world"][0] == pytest.approx(8,abs=.01)
        else:
            assert second["world"][0] < 4
        sample.update(events=events,times=times,resume=scene["prop_resume"]["caixa"],continued=[first,second])
        if q==40 and stamp <= mark:
            assert sample["world"] == [8,0,0]
            assert sample["resume"]["velocity"] == sample["resume"]["spin"] == [0,0,0]
            assert cut["summary"]["initial_velocity_m_s"]["caixa"] == [0,0,0]
        elif q==40:
            assert sample["world"][0] < 4 and 1 < times[1] < 2
        clips.append(timeline.Clip(scene_id=cut["scene_id"],revision=cut["revision"],first=1,last=2))
    timeline.save(server,PROJECT,0,clips)
    result = timeline.export(server,PROJECT,1)
    index = timeline.verify_delivery(result["folder"],result["index_sha256"])
    assert index["files"][0]["probe"]["decoded_frames"] == 6
    record(name,dict(samples=samples,film=index["files"][0]))


@pytest.mark.parametrize("detail",[False,True],ids=["full","small"])
@pytest.mark.parametrize("keep",[1,2])
def test_distinguishable_neighbour_clone(cube, monkeypatch, tmp_path, keep, detail):
    spec = load(cube/"scene.json")
    obj = spec["objects"][0]
    if detail:
        spec.update(width=640,height=360,preset="studio")
        obj.update(location=[-.4,0,0],scale=[.03]*3)
    obj["keyframes"][0]["location"][0] = .4 if detail else .04
    name = ("detail-" if detail else "clone-")+str(keep)
    server.write_json(cube/"scene.json",spec)
    good = timeline.export(server,PROJECT,1)
    folder = Path(good["folder"])
    before = set(folder.parent.iterdir())
    wrapper = tmp_path/"clone"
    vf = ("trim=end_frame=1,tpad=stop_mode=clone:stop=1" if keep==1 else
          "trim=start_frame=1,setpts=PTS-STARTPTS,tpad=start_mode=clone:start=1")
    wrapper.write_text(f"""#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if 'libx264' in args:
    args[-1:-1] = ['-vf',{vf!r}]
os.execvp('ffmpeg', ['ffmpeg', *args])
""")
    wrapper.chmod(0o700)
    monkeypatch.setenv("LOW_POLY_FFMPEG",str(wrapper))
    try:
        bad = timeline.export(server,PROJECT,1)
    except RuntimeError as exc:
        assert "Ordem visual" in str(exc)
        if detail:
            assert "repetição de detalhe" in str(exc)
        record(name,dict(control=load(folder/"render.json")["files"],error=str(exc)))
    else:
        record(name,dict(control=load(folder/"render.json")["files"],
                         accepted=load(Path(bad["folder"])/"render.json")["files"]))
        pytest.fail("vizinho duplicado aceito")
    assert set(folder.parent.iterdir()) == before
    timeline.verify_delivery(folder,good["index_sha256"])


@pytest.mark.parametrize("scenario",["swap","warm","replay","replace"])
def test_prepared_html_identity(cube, monkeypatch, scenario):
    first = dict(scene_id=cube.parent.parent.name,revision=cube.name)
    changed = invoke("revise_low_poly_scene",scene_id=first["scene_id"],base_revision=first["revision"],
                     changes={"camera":dict(location=[0,-4,2],target=[0,0,0],lens=72)})
    second = dict(first,revision=changed["revision"])

    def save_pair(a,b,version):
        timeline.save(server,PROJECT,version,[timeline.Clip(**a,first=1,last=2),
            timeline.Clip(**b,first=1,last=2,transition="dissolve",transition_frames=1)])

    def export(version):
        result = timeline.export(server,PROJECT,version,dict(model="happywan",look="Real"))
        out = Path(result["folder"])
        index = timeline.verify_delivery(out,result["index_sha256"])
        report = load(out/"render.json")
        return out,dict(views=[c["view"]["lens"] for c in index["clips"]],
                        actual=[r[0]["pose"]["lens"] for r in report["shots"]],
                        inputs=report.get("html_sha256"), videos=[f["sha256"] for f in report["files"]],
                        hits=report["cache"]["image_hits"])

    save_pair(first,second,1)
    folder = server.workspace_path(PROJECT,"montagens")
    version = 2
    trace = {}
    if scenario in ("warm","replay"):
        previous,trace["control"] = export(version)
        assert trace["control"]["views"] == trace["control"]["actual"] == [36,72]
        if scenario=="warm":
            _,trace["warm"] = export(version)
            assert trace["warm"]["hits"] == 4 and trace["warm"]["videos"] == trace["control"]["videos"]
        else:
            save_pair(second,first,version)
            version += 1
    before = set(folder.glob("guides-*"))
    original = server.run_node
    def interfere(script,*args,**kw):
        if script == "render.mjs":
            path = Path(args[args.index("--sequence")+1])
            a,b = load(path)["clips"]
            if scenario=="replay":
                out = Path(args[args.index("--out")+1])
                for name in ("scene.mp4","shot-001.mp4","shot-002.mp4","render.json"):
                    shutil.copy2(previous/name,out/name)
                return
            if scenario=="replace":
                shutil.copyfile(b["input"],a["input"])
            else:
                request = load(path)
                request["clips"][0]["input"],request["clips"][1]["input"] = b["input"],a["input"]
                server.write_json(path,request)
        return original(script,*args,**kw)
    monkeypatch.setattr(server,"run_node",interfere)
    try:
        _,trace["accepted"] = export(version)
    except (RuntimeError,server.Refusal) as exc:
        assert "HTML" in str(exc)
        trace["rejected"] = str(exc)
    record("html-"+scenario,trace)
    assert "rejected" in trace
    assert set(folder.glob("guides-*")) == before and not list(folder.glob("tmp*"))
