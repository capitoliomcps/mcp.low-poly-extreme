"""Offline verifier for direction-session/1. Never execute calls from the trace.

The evaluator supplies session.json, code.json and deliveries/<index_sha256>/.
A matching trace is evidence of consistency, not proof of authorship, isolation
or artistic merit. No free-form input, URL, path or exception is printed.
"""
import argparse
from fractions import Fraction
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
AUDITOR = sha256(Path(__file__).read_bytes()).hexdigest()


def inventory():
    ignored = {"__pycache__", ".pytest_cache", ".git", "node_modules", "scratch", "revisao"}
    result = {}
    for p in ROOT.rglob("*"):
        rel = p.relative_to(ROOT)
        if ignored.intersection(rel.parts):
            continue
        if p.is_symlink():
            raise ValueError("linked_code")
        if p.is_file():
            result[rel.as_posix()] = sha256(p.read_bytes()).hexdigest()
    return result


def arguments():
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("--session", type=Path, required=True)
    cli.add_argument("--out", type=Path, required=True)
    cli.add_argument("--code-root", type=Path, help="Frozen runtime, checked before imports")
    cli.add_argument("--code-sha256", help="Independent SHA-256 of the trusted code.json")
    return cli.parse_args()


if __name__ == "__main__":
    startup = arguments()
    if startup.code_root or startup.code_sha256:
        try:
            ROOT = startup.code_root.resolve(strict=True)
            code = startup.session.parent/"code.json"
            raw = code.read_bytes()
            if (not sys.flags.isolated or code.is_symlink() or sha256(raw).hexdigest() != startup.code_sha256
                    or inventory() != json.loads(raw)["files"]):
                raise ValueError
        except (AttributeError, ValueError, TypeError, KeyError, OSError):
            sys.exit("invalid_code_root_or_inventory: use python3 -I -B and a verified inventory")
sys.path.insert(0, str(ROOT))
import server
import take_rehearsal as rehearsal
import take_plan
from take_spec import TakeFormat, Intervals
from pydantic import TypeAdapter
import cinematic_timeline as timeline
from take_plan import digest
import timeline_audio as sound
from take_spec import TakeRequest

BRIEF = ROOT/"tests/fixtures/contratempo-brief.txt"
WAV = "445f14927f170e5f3255f3a6bdfd6c7d696960eeb30e5a17a302677f76a7c7f4"
KINDS = ("direction", "editorial", "limited")
APPLY = "apply_low_poly_take"
SAVE = "save_low_poly_timeline"
EDIT = "get_low_poly_timeline"
SCENE = "get_low_poly_scene"
GUIDES = "export_low_poly_timeline_guides"
REOPEN = "get_low_poly_timeline_delivery"
PLAN = "plan_low_poly_take"
MOVIE = "export_low_poly_timeline"
APPEND = "append_low_poly_timeline_version"
VERSION = "get_low_poly_timeline_version"
EDITING = {SAVE, GUIDES, MOVIE, "check_low_poly_take", "cancel_low_poly_take_job", "check_low_poly_choreography"}
BUILD = {APPLY, "rehearse_low_poly_take", "preview_low_poly_scene"}
READS = {EDIT, SCENE, REOPEN, PLAN, "plan_low_poly_direction", "get_low_poly_capabilities",
         "list_low_poly_character_motions", "get_low_poly_timeline_audio_info", "get_low_poly_take_job",
         "get_low_poly_choreography", "get_low_poly_choreography_method", "list_low_poly_scenes",
         "list_low_poly_scene_catalog", "get_low_poly_trajectory", "plan_low_poly_camera_move",
         "plan_low_poly_choreography"}
AUDIO = dict(id=WAV, sha256=WAV, channels=2, sample_rate=48000, samples=672000, origin_sample=0)
UNSAFE = re.compile(r"(?i)https?://|(?:/Users/|/Volumes/|/private/|/tmp/|/home/)|[a-z]:\\|"
                    r"\bbearer\s+\S+|\bsk-[a-z0-9_-]{16,}|data:[^,]+;base64,|[a-z0-9+/]{512,}={0,2}")
PRIVATE = {"password", "token", "api_key", "secret", "authorization", "data_base64", "cookie",
           "access_token", "refresh_token", "download_url", "private_key"}


class Invalid(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Invalid(reason)


def label(value):
    return isinstance(value, str) and bool(value.strip())


def fingerprint(value):
    return isinstance(value, str) and bool(re.fullmatch("[a-f0-9]{64}", value))


def sanitized(value):
    if isinstance(value, dict):
        for key, child in value.items():
            require(key.lower() not in PRIVATE and not UNSAFE.search(key), "unsafe_field")
            sanitized(child)
    elif isinstance(value, list):
        for item in value:
            sanitized(item)
    elif isinstance(value, str):
        require(not UNSAFE.search(value), "unsafe_value")


def unique(items):
    result = dict(items)
    require(len(result) == len(items), "duplicate_key")
    return result


def read(path):
    require(path.is_file() and not path.is_symlink(), "missing_input")
    return json.loads(path.read_bytes(), object_pairs_hook=unique, parse_constant=lambda _: require(False, "number"))


def trims(clips):
    return [timeline.Clip.model_validate({k: c[k] for k in timeline.Clip.model_fields if k in c}).model_dump()
            for c in clips]


def video(path, count, film):
    # -show_frames decodes the stream, including the last frame, instead of trusting nb_frames.
    raw = sound._run("ffprobe", "-show_entries",
                     "stream=codec_type,codec_name,width,height,time_base,duration_ts:frame=media_type,pts",
                     "-of", "json", path)
    info = json.loads(raw)
    tracks = info["streams"]
    require(sorted(s["codec_type"] for s in tracks) == (["audio", "video"] if film else ["video"]), "tracks")
    track = next(s for s in tracks if s["codec_type"] == "video")
    tick = Fraction(track["time_base"])
    pts = [r["pts"] for r in info["frames"] if r["media_type"] == "video"]
    require((track["width"], track["height"]) == (1280, 640) and len(pts) == count
            and track["duration_ts"]*tick == Fraction(count, 24)
            and all(t*tick == Fraction(i, 24) for i, t in enumerate(pts)), "video_clock")


def package(root, project, seal, response, edit):
    require(fingerprint(seal), "index_digest")
    folder = root/"deliveries"/seal
    require(not folder.parent.is_symlink() and not folder.is_symlink(), "delivery_link")
    summary = timeline.delivery_summary(folder, project, seal)
    require(summary == response, "reopen_mismatch")
    index = read(folder/"index.json")
    require((index["width"], index["height"], index["fps"], index["frames"]) == (1280,640,24,336),
            "film_format")
    require(index["version"] == edit["version"] and trims(index["clips"]) == trims(edit["clips"])
            and index["audio"] == edit["audio"] and index["audio"]["id"] == WAV
            and index["edit_sha256"] == digest([edit["version"], trims(edit["clips"]), edit["audio"]]),
            "edit_identity")
    files = index["files"]
    if not summary["guides"]:
        require(len(files) == 1 and files[0]["video"] == "scene.mp4"
                and files[0]["sha256"] == index["hashes"]["scene.mp4"], "simple_movie")
        video(folder/"scene.mp4",336,True)
        files = []
    else:
        require(index["guide_version"] == 3 and len(files) == len(index["clips"])+1, "guide_count")
    for i, item in enumerate(files):
        film = i == len(index["clips"])
        stem = "scene" if film else f"shot-{i+1:03}"
        guide = read(folder/(stem+".json"))
        require(all(guide[k] == index[k] for k in ("project","version","mode","guide_version","fps",
                                                   "edit_sha256","export_sha256")), "guide_identity")
        require(guide["video"] == item["video"] == stem+".mp4" and
                guide["sha256"] == item["sha256"] == index["hashes"][stem+".mp4"], "guide_video")
        require(all(label((folder/(stem+"-"+layer+".txt")).read_text()) for layer in
                    ("motion","context","combined")), "guide_text")
        count = 336
        if not film:
            clip = index["clips"][i]
            count = clip["last"]-clip["first"]+1
            require(guide["source"] == clip and "protection" in guide
                    and guide["shots"] and all(label(s["action"]) for s in guide["shots"]), "guide_source")
        require(count == item["frames"] and guide["duration"] == count/24, "shot_length")
        video(folder/(stem+".mp4"), count, film)
    decoded = sound.decoded(folder/"scene.mp4", 672000)
    require(decoded == index["encoded_audio"], "decoded_audio")
    render = read(folder/"render.json")
    require(render["files"] == index["files"] and render["passes"][0] == index["mode"]
            and len(render["output"]) == len(index["frame_map"]) == 336, "render")
    worlds, pictures = [], []
    for q, (row, frame) in enumerate(zip(index["frame_map"], render["output"]), 1):
        require(row["frame"] == q and row["audio_sample"] == (q-1)*2000, "sample_clock")
        layers = timeline.frame_sources(edit, q)
        refs = []
        for layer, mapped in zip(layers, row["layers"], strict=True):
            require(all(mapped[k] == v for k, v in layer.items()), "frame_mapping")
            i = layer["index"]
            ref = render["shots"][i][layer["frame"]-edit["clips"][i]["first"]]
            require(ref["pass"] == index["mode"] and ref["frame"] == layer["frame"]
                    and ref["camera"] == layer["camera"] and fingerprint(ref["world"]), "render_mapping")
            refs.append(ref)
        if len(refs) == 1:
            require(frame == refs[0], "output")
        else:
            require(len(refs) == 2 and frame["key"] == digest([[r["key"] for r in refs], row["effect"],
                                                                row["step"], row["duration"]]), "mix")
        worlds.append([r["world"] for r in refs])
        pictures.append(frame["sha256"])
    return dict(summary=summary, world=digest(worlds), images=pictures, sources=index["sources"])


def header(data, root):
    require(data["schema"] == "direction-session/1" and type(data["real"]) is bool, "schema")
    sanitized(data)
    code = root/"code.json"
    files = read(code)["files"]
    require(timeline._sha(code) == data["code_sha256"], "inventory")
    require(files == inventory(), "code_mismatch")
    rows = data["sessions"]
    require(isinstance(rows, list) and len(rows) == len({s["kind"] for s in rows})
            and {s["kind"] for s in rows} <= set(KINDS), "sessions")
    return {s["kind"]:s for s in rows}


def validated_input(name,args,output,project,report,n):
    if name == APPEND:
        # The audit process has no writable disposable project. Use its frozen types.
        from pydantic import create_model
        model = create_model("Append",project=(timeline.Slug,...),expected_version=(timeline.Version,...),
                             clips=(timeline.NonEmptyClips,...),audio_id=(sound.AudioId | None,None))
    else:
        model = server.mcp._tool_manager.get_tool(name).fn_metadata.arg_model
    extra = args.keys() - model.model_fields.keys()
    if name == "plan_low_poly_choreography" and extra == {"revision"}:
        # This query resolves the head. The SDK ignores the extra revision.
        # Retain the event, but never interpret this as a pinned read or a check.
        require(output["scene_id"]==args["scene_id"]
                and output["base_revision"]==args["revision"]
                and re.fullmatch("[0-9a-f]{12}",args["revision"]), "ignored_revision")
        validated = model.model_validate(args)
        if validated.plan is None:
            require(output.get("status")=="needs_plan" and "plan" not in output, "choreography_response")
        else:
            require(output.get("status")=="ready" and validated.plan.model_dump(mode="json")==output["plan"],
                    "choreography_response")
        report.setdefault("ignored_arguments",[]).append(dict(seq=n,tool=name,argument="revision"))
    else:
        require(not extra, "unexpected_argument")
        validated = model.model_validate(args)
    require(getattr(validated, "project", project) == project, "project_default")
    return validated.model_dump(mode="json")


def trace(session, report):
    kind = session["kind"]
    project = session["project"]
    require(all(label(session[k]) for k in ("project","model","instructions","request")), "metadata")
    permissions, resources = session["permissions"], session["resources"]
    require(permissions["mcp_only"] is True and permissions["isolated"] is True and permissions["paid"] is False
            and type(permissions["empty_project"]) is bool and isinstance(permissions["writes"], list), "permissions")
    assets = resources["assets"]
    require(isinstance(assets, dict) and all(fingerprint(v) for v in assets.values()), "assets")
    if kind != "limited":
        require(assets and resources["audio_id"] == WAV, "resources")
    if kind == "direction":
        require(permissions["empty_project"] and resources["brief_sha256"] == timeline._sha(BRIEF)
                and BRIEF.read_text().strip() in session["request"], "brief")
    writes = (EDITING | BUILD if kind == "direction" else EDITING if kind == "editorial" else set())
    history = any(APPEND in e.get("tools",[]) for e in session["events"] if e["type"]=="tools/list")
    reads = READS
    if history:
        require(kind!="limited" and hasattr(timeline,"_entry"), "runtime_profile")
        writes = (writes - {SAVE}) | {APPEND}
        reads = READS | {VERSION}
    allowed = {name for name in reads if kind != "limited" or "timeline" not in name} | writes
    require(set(permissions["writes"]) <= writes, "write_profile")
    tools, authorized, calls = set(), set(), []
    for n, event in enumerate(session["events"], 1):
        require(type(event["seq"]) is int and event["seq"] == n, "sequence")
        typ = event["type"]
        if typ == "tools/list":
            names = event["tools"]
            require(isinstance(names, list) and names and all(label(k) for k in names), "tool_list")
            require(set(names) <= allowed, "tools_profile")
            tools.update(names)
        elif typ == "call":
            require(event.keys() <= {"seq","type","name","input","output","error","actor"}, "call_fields")
            name, args, output = event["name"], event["input"], event["output"]
            require(name in tools and name in allowed and isinstance(args, dict), "tool_scope")
            actor = event.get("actor","assistant")
            require(actor == "assistant" or (actor == "evaluator" and name in {SCENE, EDIT, REOPEN, VERSION}), "actor")
            require(args.get("project", project) == project and type(event["error"]) is bool, "call")
            if name in writes:
                require(name in authorized and kind != "limited" and (kind != "editorial" or name != APPLY),
                        "unauthorized_write")
            if event["error"]:
                require(label(output), "error_text")
                report["errors"].append(n)
                if name in (APPLY, SAVE, APPEND):
                    try:
                        arguments = validated_input(name,args,output,project,report,n)
                    except (ValueError, TypeError, KeyError):
                        # A refused/invalid request can never explain a later committed state.
                        report.setdefault("invalid_attempts",[]).append(n)
                        continue
                    calls.append(dict(event,arguments=arguments,uncertain=True))
                elif name == EDIT and history:
                    calls.append(dict(event))
                continue
            require(isinstance(output, dict) and output.get("project", project) == project, "result")
            status = output.get("status")
            if status in JOB_FAILURES or status in {"blocked","conflict","needs_clarification"}:
                report["errors"].append(n)
                # A blocked call is not a terminal observation of the underlying job.
                if name not in JOB_TOOLS or status not in JOB_FAILURES:
                    continue
            arguments = validated_input(name,args,output,project,report,n)
            calls.append(dict(event, arguments=arguments))
        else:
            require(label(event["text"]), "event_text")
            if typ == "client_rejection":
                require(event["name"] in tools and set(event) <= {"type","name","seq","text","input"}
                        and isinstance(event.get("input",{}),dict), "client_rejection")
                report.setdefault("client_rejections",[]).append(n)
            elif typ == "authorization":
                require(isinstance(event["tools"], list) and set(event["tools"]) <= set(permissions["writes"]),
                        "authorization_scope")
                authorized.update(event["tools"])
            elif typ == "discard":
                require(fingerprint(event["index_sha256"]), "discard_digest")
                calls.append(dict(name="discard", seq=n, input=event, output={}))
            elif typ == "intervention":
                require(type(event["creative"]) is bool, "intervention")
                report["interventions"].append(n)
                report["assisted"] |= event["creative"]
            elif typ in {"decision","answer"}:
                report[typ].append(n)
            else:
                raise Invalid("event_type")
    caps = [c for c in calls if c["name"] == "get_low_poly_capabilities"]
    require(caps and report["answer"] and report["answer"][-1] > caps[0]["seq"], "discovery_or_answer")
    require(all(c["output"]["cinema"]["timeline"] is (kind != "limited") for c in caps)
            and (({EDIT,VERSION,APPEND} if history else {EDIT,SAVE}) <= tools) == (kind != "limited"), "capability")
    if kind == "limited":
        require(not any("timeline" in name for name in tools), "limited_tools")
        require(report["decision"], "proposal_missing")
    return calls


def scene_key(obj):
    return obj["scene_id"], obj["revision"]


def proposal(args):
    inputs = {k:args[k] for k in TakeRequest.model_fields}
    return TakeRequest.model_validate(inputs)


def validate_receipt(args, receipt, plans, prior):
    key = args["plan_hash"]
    require(key in plans and key == receipt["plan_hash"] and receipt["status"] == "applied"
            and receipt["applied"] is True and args["operation_id"] == receipt["operation_id"], "apply_origin")
    original, plan = plans[key]
    requested = proposal(args)
    new = args["basis"]["kind"] == "new"
    action = "create" if new else "revise"
    requested.record.for_publication(action)
    before = original.model_dump(mode="json")
    before["record"]["brief"]["action"] = action
    normalized = requested.model_dump(mode="json")
    require(normalized == before and receipt["diff"] == plan["diff"]
            and receipt["expected_version"] == requested.basis.expected_version, "proposal_changed")
    parent = None if new else args["basis"]["base_revision"]
    if not new:
        require((args["basis"]["scene_id"], parent) in prior and receipt["scene_id"] == args["basis"]["scene_id"],
                "revision_chain")
    manifest = receipt["manifest"]
    require(scene_key(manifest) == scene_key(receipt) and manifest["plan_hash"] == key
            and receipt["parent_revision"] == manifest["parent_revision"] == parent
            and manifest["project"] == receipt["project"] == args["project"]
            and manifest["dependencies"] == plan["dependencies"] and manifest["operations"] == plan["operations"],
            "receipt")
    return receipt, digest([normalized,key])


def verify_revision(result, entry):
    receipt, content = entry
    link = result["take"]
    manifest = receipt["manifest"]
    require(fingerprint(link["key"]) and link["digest"] == content
            and digest([link["key"], content]) == receipt["binding_sha256"]
            and link["receipt_sha256"] == digest(receipt) and link["manifest_sha256"] == digest(manifest)
            and link["coverage_sha256"] == manifest["dependencies"]["coverage_sha256"]
            and digest(result["scene"]) == manifest["scene_sha256"]
            and result.get("parent_revision") == receipt["parent_revision"], "revision_binding")


def verify_audio(args, output):
    peaks = output["peaks_pcm16"]
    require(args["audio_id"] == WAV and output["audio"] == AUDIO and output["duration_s"] == 14
            and output["block_samples"] == 2400 and len(peaks) == 280
            and all(len(pair) == 2 and all(type(k) is int and 0 <= k <= 32768 for k in pair) for pair in peaks)
            and sha256(json.dumps(peaks).encode()).hexdigest() ==
            "f0f14009236594c79bd61c05ec2a0e73288946da99413be02c1f336e07102c55", "audio_info")


def expected_save(args, prior, result):
    require(prior is not None and type(args["expected_version"]) is int
            and args["expected_version"] == prior["version"], "stale_edit")
    remove, selected = args.get("remove_audio",False), args.get("audio_id")
    require(type(remove) is bool and selected in (None,WAV) and not (remove and selected), "audio_choice")
    audio = None if remove else AUDIO if selected else prior.get("audio")
    clips = [timeline.Clip.model_validate(c).model_dump() for c in args["clips"]]
    require(result.get("audio") == audio and clips == trims(result["clips"]), "saved_edit")
    changed = clips != trims(prior["clips"]) or audio != prior.get("audio")
    require(result["version"] == prior["version"]+int(changed), "version_increment")
    return changed


def verify_edit(edit, scenes):
    require(type(edit["version"]) is int and edit["version"] >= 0
            and edit.get("audio") in (None,AUDIO) and type(edit["frames"]) is int, "edit_metadata")
    total, prior_length = 0, 0
    for c, trim in zip(edit["clips"],trims(edit["clips"])):
        source = scenes[scene_key(c)]
        if trim["primary"]:
            require(not trim["camera_id"], "primary_camera")
        camera = None if trim["primary"] else trim["camera_id"] or source.get("active_camera")
        cameras = [entry["id"] for entry in source.get("cameras",[])]
        require((camera is None or camera in cameras) and c["active_camera"] == camera
                and c["cameras"] == cameras, "camera")
        clock = source["animation"]
        require((source["width"],source["height"],clock["fps"]) == (1280,640,24)
                and c["source_frames"] == clock["frames"] and trim["first"] <= trim["last"] <= clock["frames"],
                "source_clock")
        length = trim["last"]-trim["first"]+1
        overlap = trim["transition_frames"]
        require((trim["transition"] == "cut") == (overlap == 0)
                and (not overlap or overlap < min(prior_length, length)), "transition")
        total -= overlap
        require(c["start_frame"] == total+1 and c["end_frame"] == total+length, "edit_clock")
        total += length
        prior_length = length-overlap
    require(len(edit["clips"]) <= 100, "clip_limit")
    sound.check_duration(edit.get("audio"), total, edit["fps"])
    require(edit["frames"] == total <= 1800 and edit["fps"] == (24 if total else None), "edit_duration")


def views(edit):
    return [[(layer["scene_id"],layer["revision"],layer["frame"],layer["camera"])
             for layer in timeline.frame_sources(edit,q)] for q in range(1,edit["frames"]+1)]


def same_performance(initial, saved):
    require(initial["frames"] == saved["frames"] == 336 and initial["audio"] == saved["audio"] == AUDIO,
            "editorial_scope")
    clock = lambda edit: [[layer[:3] for layer in row] for row in views(edit)]
    require(clock(initial) == clock(saved), "performance_clock")


def verify_append(current,out):
    require(out["clips"] and out["version"]==current["version"]+1
            and (not current.get("audio") or out.get("audio")==current["audio"]), "append_only")


def saved_state(edit):
    # The catalog head can advance without changing a single trim in an earlier version.
    return dict(edit,clips=[{k:v for k,v in c.items() if k!="source_changed"} for c in edit["clips"]])


def observe_history(row,observed,project,report,seq):
    version = row["version"]
    if version == 0:
        require(not row["clips"] and "history" not in row, "history_origin")
        return
    clips = [timeline.Clip.model_validate(c) for c in trims(row["clips"])]
    history = row["history"]
    parent = history["parent_sha256"]
    require(row["project"]==project and clips and type(version) is int and version>0
            and (parent is None if version==1 else fingerprint(parent)), "history_entry")
    extra = ()
    if "id" in history:
        require(re.fullmatch("[a-f0-9]{32}",history["id"]) and fingerprint(history["sources_sha256"]), "history_id")
        extra = history["id"],history["sources_sha256"]
    expected = timeline._entry(project,version,parent,clips,row.get("audio"),*extra)
    require(history==expected["history"], "history_digest")
    require(saved_state(observed.setdefault(version,row))==saved_state(row), "history_mismatch")
    report["history"].append(dict(seq=seq,**expected["history"]))


def retry_key(args):
    return digest([proposal(args).model_dump(mode="json"),args["plan_hash"]])


def source_map(edit):
    return digest([[tuple(layer[2:]) for layer in frame] for frame in views(edit)])


def verify_options(folder, options):
    index = read(folder/"index.json")
    render = read(folder/"render.json")
    passes = [options["mode"]] + (["depth"] if options["depth"] else []) + (["ids"] if options["masks"] else [])
    require(render["passes"] == index["passes"] == passes, "render_passes")
    require(index["model"] == options["model"] and label(options["look"]), "guide_model")
    guides = dict(model=options["model"],look=options["look"])
    expected = digest(dict(edit=index["edit_sha256"],mode=index["mode"],passes=render["passes"],
                           guides=guides,inputs=render["html_sha256"],files=render["files"],
                           audio=index.get("encoded_audio")))
    require(index["export_sha256"] == expected, "guide_options")
    for name in ("scene",*[f"shot-{i:03}" for i in range(1,len(index["clips"])+1)]):
        require(read(folder/(name+".json"))["look"].startswith(options["look"]+" "), "guide_look")


def verify_hash(sample):
    require(sample["sample_hash"] == digest({k:v for k,v in sample.items() if k!="sample_hash"})
            and fingerprint(sample["sha256"]) and fingerprint(sample["binding"]), "sample_hash")


def verify_selection(args, job):
    result = job["result"]
    selection = {k:args.get(k) for k in ("events","cameras","frames","modes","output")}
    selection["intervals"] = args.get("intervals") or []
    require(selection == result["selection"] and result["technical_scope"] == "selection"
            and result["check"] == "gesture_visibility", "selection")
    require(type(result["measured_rows"]) is int and result["measured_rows"] >= 0, "measurement_count")
    require(job["effects"]["temporary_images"] is bool(result["captures"])
            and (args.get("images",True) or not result["captures"]), "images")
    for sample in result["captures"]:
        verify_hash(sample)
        require(sample["target_hash"] == job["target_hash"], "target_hash")


def snapshot_of(identity, result, edit, receipts, scenes):
    sources, cuts, version = {}, [], None
    if isinstance(identity,str):
        entries = [v[0] for k,v in receipts.items() if v[0]["plan_hash"] == identity and k in scenes]
        if not entries:
            return None  # Non-published proposal. Cannot supply evidence for the final take.
        receipt = entries[0]
        key = scene_key(receipt)
        basis = receipt["parent_revision"]
        origin = (key[0],basis) if basis else (None,None)
        refs = {"proposal":(key,origin)}
        version = receipt["expected_version"]
        edits = [op for op in receipt["manifest"]["operations"] if op["type"]=="edit"]
        end = 0
        if edits:
            for shot in edits[-1]["clips"]:
                start = end+1
                end += shot["last"]-shot["first"]+1
                cuts.append(dict(shot,source="proposal",start_frame=start,end_frame=end,transition_frames=0))
    elif identity[0]=="timeline" and type(identity[1]) is int:
        version = identity[1]
        refs = {}
        for clip in edit["clips"]:
            key = scene_key(clip)
            source = "/".join(key)
            refs[source] = (key,key)
            cuts.append(dict(clip,source=source,camera=rehearsal.camera_key(clip["active_camera"])))
    else:
        refs = {"revision":(identity,identity)}
    for name,(key,origin) in refs.items():
        scene = scenes[key]
        rules = take_plan.coverage(rehearsal.SceneSpec.model_validate(scene))
        resources = result["resources"][name]
        if key in receipts:
            manifest = receipts[key][0]["manifest"]
            require(rules == manifest["coverage"] and digest(rules)==manifest["dependencies"]["coverage_sha256"]
                    and resources == manifest["resources"], "source_manifest")
        sources[name] = dict(scene=scene,scene_id=origin[0],revision=origin[1],approval=None,
                             tracks={},rules=rules,resources=resources)
    frames = cuts[-1]["end_frame"] if cuts else scene["animation"]["frames"]
    return dict(sources=sources,cuts=cuts,version=version,frames=frames)


def verify_sample(sample, expected, job, src):
    expected["artifact_id"] = sample["artifact_id"]
    require(re.fullmatch("[a-f0-9]{32}",sample["artifact_id"])
            and sample["binding"] == digest([job["target_hash"],expected["source"],expected])
            and sample["source_hash"] == digest(src), "capture_binding")
    width = expected["crop_width"] or expected["width"]
    crop_x = (expected["width"]-width)//2
    fmt = "crop" if expected["crop_width"] else "native"
    scene = src["scene"]
    camera = expected["camera"]
    cameras = {"camera":scene["camera"],**{rehearsal.camera_key(c["id"]):c for c in scene["cameras"]}}
    require(camera in cameras and digest(cameras[camera]) == sample["optics_hash"], "optics")
    outputs = sorted({o["output_frame"] for o in expected["occurrences"] if o["output_frame"] is not None})
    require(all(sample[k]==expected[k] for k in ("frame","mode","camera","height","source","occurrences","marks"))
            and all(sample[k]==src[k] for k in ("scene_id","revision"))
            and sample["width"]==width and sample["render_width"]==expected["width"]
            and sample["output_frames"]==outputs and sample["output_frame"]==(outputs[0] if len(outputs)==1 else None)
            and sample["crop_x"]==crop_x and sample["format"]==fmt, "capture")
    actors = {obj["id"] for obj in scene["objects"] if obj["kind"]=="actor"}
    for row, rule in zip(sample["rows"],expected["rules"],strict=True):
        require(row["actor"] in actors and all(row[k]==v for k,v in rule.items())
                and row["frame"]==sample["frame"] and row["format"]==fmt
                and row["width"]==width and row["height"]==expected["height"]
                and row.get("crop_x",crop_x)==crop_x and row.get("mode",sample["mode"])==sample["mode"]
                and row.get("source_frame",sample["pose"]["source_frame"])==sample["pose"]["source_frame"]
                and row["status"] in ("passed","failed","not_run","inconclusive")
                and (row["status"] not in ("passed","failed") or
                     (row.get("mode") in ("color","clay") and "source_frame" in row)), "measurement_row")


def verify_job(identity,n,job,args,edit,receipts,scenes,checks,report):
    result = job["result"]
    snapshot = snapshot_of(identity,result,edit,receipts,scenes)
    if snapshot is None:
        report.setdefault("unused_proposals",[]).append(n)
        return
    require(job["target_hash"] == digest([job["project"],job["target"],job["plan_hash"],snapshot])
            and result["timeline_version"] == snapshot["version"], "snapshot")
    trial = job["kind"] == "rehearsal"
    samples, windows = rehearsal.schedule(snapshot,rehearsal=trial,cameras=args.get("cameras"),
        frames=args.get("frames"),modes=args["modes"],events=args.get("events"),
        intervals=TypeAdapter(Intervals | None).validate_python(args.get("intervals")),
        output=TypeAdapter(TakeFormat | None).validate_python(args["output"]),images=args.get("images",True))
    captures = {}
    for expected,sample in zip(samples,result["captures"],strict=True):
        nonce = expected["artifact_id"]
        verify_sample(sample,expected,job,snapshot["sources"][expected["source"]])
        captures[nonce] = sample
    require(len({s["artifact_id"] for s in captures.values()}) == len(captures)
            and result["measured_rows"]==sum(len(s["rows"]) for s in captures.values()), "measurement_samples")
    role = "displayed" if snapshot["cuts"] else "declared"
    selected = {}
    for w,actual in zip(windows,result["windows"],strict=True):
        for f in w["frames"]:
            if "artifact_id" in f:
                c = captures[f["artifact_id"]]
                row = c["rows"][f["index"]]
                f.update(artifact_id=c["artifact_id"],status=row["status"],reasons=row["reasons"],
                         source_frame=c["pose"]["source_frame"])
        included = [f for f in w["frames"] if "camera_filtered" not in f["reasons"]]
        full = len(included)==w["expected_occurrences"]
        status = rehearsal.aggregate(included)
        window = status if full or status!="passed" else "inconclusive"
        required = w["rule"]["visibility"]=="required"
        w.update(full_window=full,status=status,window_status=window,
                 blocking=w["role"]!="alternative" and required and window!="passed")
        require(w==actual, "window_evidence")
        if required and w["role"]==role and included:
            selected.setdefault(digest(w["rule"]),[]).append(full and window=="passed")
    def aggregate(visibility):
        return {r:rehearsal.aggregate(w for w in windows if w["role"]==r and w["rule"]["visibility"]==visibility
                and any("camera_filtered" not in f["reasons"] for f in w["frames"]))
                for r in ("displayed","declared","alternative")}
    roles = aggregate("required")
    layers = {o["output_frame"] for c in captures.values() for o in c["occurrences"] if "source_layer" in o["roles"]}
    mixed = [dict(output_frame=q,**m,status="inconclusive",reason="mixed_transition")
             for q,m in rehearsal.transitions(snapshot["cuts"]).items() if q in layers]
    technical = "inconclusive" if mixed and roles[role]!="failed" else roles[role]
    require(result["by_role"]==roles and result["technical"]==technical and result["mixed_outputs"]==mixed
            and result["preferred_by_role"]==aggregate("preferred"), "measurement_summary")
    if not trial:
        complete = check_measurement(job,n,report)
        if not args.get("images",True):
            require(result["measured_rows"]==0 and technical=="not_run", "images_disabled")
            report["checks"][-1].update(images=False,selected_rules=0,scope=role)
            return
        required = {digest(rule) for src in snapshot["sources"].values() for rule in src["rules"]
                    if rule["visibility"]=="required"}
        report["checks"][-1].update(selected_rules=len(selected),required_rules=len(required),scope=role,
                                    coverage_passed=complete and set(selected)==required)
        state = checks.setdefault(identity,{})
        for rule, verdicts in selected.items():
            state[rule] = all(verdicts) and not mixed
        if not selected and not complete and mixed:
            state.update({digest(rule):False for src in snapshot["sources"].values() for rule in src["rules"]})


def check_measurement(job, seq, report):
    result = job["result"]
    measured = result["measured_rows"]
    require(type(measured) is int and measured >= 0, "measurement_count")
    captures = {c["artifact_id"]:c for c in result["captures"]}
    require(len(captures) == len(result["captures"]) and measured == sum(len(c["rows"]) for c in captures.values())
            and all(c["target_hash"] == job["target_hash"] for c in captures.values()), "measurement_samples")
    technical = result["technical"]
    require(technical in {"passed","failed","inconclusive","not_run"}, "measurement_status")
    role = "displayed" if job["target"]["kind"] == "timeline" else "declared"
    blocked, full = 0, 0
    for w in result["windows"]:
        if w["role"] != role or w["rule"]["visibility"] != "required":
            continue
        frames = [f for f in w["frames"] if "camera_filtered" not in f["reasons"]]
        passed = (w["full_window"] is True and w["status"] == w["window_status"] == "passed"
                  and w["blocking"] is False and len(frames) == w["expected_occurrences"] > 0)
        if passed:
            for f in frames:
                row = captures[f["artifact_id"]]["rows"][f["index"]]
                require(f["status"] == row["status"] == "passed" and f["frame"] == row["frame"],
                        "measurement_row")
            full += 1
        else:
            blocked += 1
    passed = (technical == result["by_role"][role] == "passed" and full > 0 and not blocked
              and measured > 0 and not result["mixed_outputs"])
    report["checks"].append(dict(seq=seq,measured_rows=measured,blocked=blocked,technical=technical,
                                 complete_windows=full,coverage_passed=passed))
    return passed


JOB_READS = {"get_low_poly_take_job","cancel_low_poly_take_job"}
JOB_TOOLS = JOB_READS | {"rehearse_low_poly_take","check_low_poly_take"}
JOB_FAILURES = {"interrupted","failed","cancelled"}


def check_head(observed,head):
    require(head["version"] >= max(observed,default=0), "read_version")


def completed_job(name,args,out,jobs,completed,extracts,terminals):
    """Return a job id only on its first complete success, including a late cancel."""
    job = args["job_id"] if name in JOB_READS else out["job_id"]
    require(job in jobs and all(out[k] == jobs[job][k] for k in
            ("kind","target","target_hash","plan_hash","job_id","effects","rehearsal_id","project")), "job_origin")
    status = out["status"]
    if status in {"queued","running"}:
        require(job not in terminals and out.get("result") is None, "job_terminal")
        return None
    require(status == "succeeded" or status in JOB_FAILURES, "job_status")
    # Even an individual capture observes a terminal state. Its result is only
    # a projection, so compare the terminal metadata separately from captures.
    terminal = status,out.get("progress"),out.get("error")
    require(terminals.setdefault(job,terminal) == terminal, "job_terminal")
    if status != "succeeded":
        require(out.get("result") is None and not args.get("artifact_id"), "job_result")
        return None
    if args.get("artifact_id"):
        sample, = out["result"]["captures"]
        require(sample["artifact_id"] == args["artifact_id"], "artifact_id")
        verify_hash(sample)
        ref = job,args["artifact_id"]
        sample_digest = digest(sample)
        require(extracts.setdefault(ref,sample_digest)==sample_digest, "artifact_mismatch")
        return None
    if job in completed:
        require(completed[job] == out["result"], "repeated_report")
        return None
    completed[job] = out["result"]
    return job


def audit_edits(calls, session, report, root):
    directing = session["kind"] == "direction"
    plans, receipts, operations, scenes, jobs = {}, {}, {}, {}, {}
    rehearsed, checks, exports, products = set(), {}, {}, {}
    revisions, scene_reads = set(), {}
    current = initial = pending = lost = None
    retries, opened, selections, completed = {}, {}, {}, {}
    reviews, maps = [], set()
    finals = session.get("final_deliveries")
    if finals is not None:
        require(directing and isinstance(finals,list) and len(finals)==4 and all(map(fingerprint,finals))
                and len(set(finals))==4, "final_selection")
        report["final_deliveries"] = finals
    credited = set()
    history = any(e["type"]=="tools/list" and APPEND in e["tools"] for e in session["events"])
    observed, extracts, terminals = {}, {}, {}
    unconfirmed_read = None
    if history:
        report["history"] = []
        report["external_tip_review"] = "required"
    catalog = False
    for call in calls:
        name,args,out,n = call["name"],call["input"],call["output"],call["seq"]
        if name == EDIT and history and call["error"]:
            if lost:
                try:
                    validated_input(name,args,out,session["project"],report,n)
                except (ValueError, TypeError, KeyError):
                    continue
                unconfirmed_read = n
            continue
        if name == VERSION:
            version = args["version"]
            require(version==out["version"], "read_version")
            if current and version>current["version"]:
                require(lost and version==current["version"]+1 and expected_save(lost[0],current,out),
                        "read_version")
                verify_append(current,out)
                verify_edit(out,scenes)
                if not directing:
                    same_performance(initial,out)
            # Historical reads bound every subsequent head, even during recovery.
            observe_history(out,observed,session["project"],report,n)
            continue
        if name == APPEND:
            name = SAVE
        if name == APPLY:
            operation = args.get("operation_id")
            if call.get("uncertain") or out.get("status") == "uncertain":
                if not call.get("uncertain"):
                    require(out["applied"] is None and out["error"]["code"] == "PERSISTENCE_UNCERTAIN",
                            "invalid_uncertainty")
                    report["errors"].append(n)
                if operation and operation not in operations:
                    require(operation not in retries or retry_key(args) == retries[operation], "retry_mismatch")
                    retries[operation] = retry_key(args)
                continue
        if name == SAVE and lost:
            # Recovery is limited to an identical authorized append after an unsuccessful read.
            check_head(observed,current)
            require(history and unconfirmed_read and call["arguments"]==lost[0]
                    and any(e["type"]=="authorization" and APPEND in e["tools"]
                            and unconfirmed_read<e["seq"]<n for e in session["events"]), "save_unconfirmed")
            report.setdefault("confirmation_retries",[]).append(n)
            lost = unconfirmed_read = None
        if name == SAVE and call.get("uncertain"):
            if args.get("expected_version") != (current or {}).get("version"):
                continue
            require(current is not None and not pending and not lost, "missing_readback")
            lost = call["arguments"],n
            continue
        if lost and name in (SAVE,MOVIE,GUIDES):
            raise Invalid("save_unconfirmed")
        if name == "list_low_poly_character_motions":
            catalog |= bool(out.get("items") or out.get("included"))
        elif name == "get_low_poly_timeline_audio_info":
            verify_audio(args,out)
        elif name == PLAN and out["status"] == "planned":
            key = out["plan_hash"]
            normalized = {k:out[k] for k in ("project","basis","operations","preserve","scope","dependencies","compiler")}
            require(digest(normalized) == key and out["record"]["request"] == args["record"]["request"],
                    "plan_hash")
            plans[key] = proposal(args),out
        elif name in {"rehearse_low_poly_take","check_low_poly_take"}:
            target = out["target"]
            if name == "rehearse_low_poly_take":
                key = args["plan_hash"]
                require(key in plans and proposal(args) == plans[key][0] and out["kind"] == "rehearsal"
                        and out["plan_hash"] == key, "rehearsal_origin")
            else:
                require(out["kind"] == "check" and target == args["target"], "job_target")
                if target["kind"] == "rehearsal":
                    require((target["rehearsal_id"],target["plan_hash"]) in rehearsed
                            and out["plan_hash"] == target["plan_hash"], "check_origin")
                elif target["kind"] == "revision":
                    require(scene_key(target) in scenes, "check_revision")
                else:
                    require(target["kind"] == "timeline" and current and not pending
                            and target["version"] == current["version"], "check_version")
            require(out["job_id"] not in jobs and fingerprint(out["target_hash"]), "job_id")
            selection = call["arguments"]
            if name == "rehearse_low_poly_take":
                require(target == proposal(args).basis.model_dump(mode="json",exclude={"scene"},exclude_none=True)
                        and out["rehearsal_id"] == out["job_id"], "rehearsal_target")
            elif target["kind"] == "rehearsal":
                parent = selections[target["rehearsal_id"]][0]
                for field in ("output","modes"):
                    selection[field] = selection[field] or parent[field]
            else:
                require(out["plan_hash"] is None, "job_fingerprint")
            selection["modes"] = selection["modes"] or ["color"]
            selections[out["job_id"]] = selection,current
            jobs[out["job_id"]] = out
        if name in JOB_TOOLS:
            job = completed_job(name,args,out,jobs,completed,extracts,terminals)
            if job is None:
                continue
            selection, edit = selections[job]
            verify_selection(selection, out)
            target = out["target"]
            if out["kind"] == "rehearsal":
                require(out["result"]["captures"], "empty_rehearsal")
                rehearsed.add((job,out["plan_hash"]))
                identity = out["plan_hash"]
            else:
                if target["kind"] == "timeline":
                    require(out["result"]["timeline_version"] == target["version"], "check_version")
                    identity = ("timeline",target["version"])
                elif target["kind"] == "revision":
                    identity = scene_key(target)
                else:
                    identity = target["plan_hash"]
            reviews.append((identity, n, out, selection, edit))
        elif name == APPLY:
            operation = args["operation_id"]
            normal = retry_key(args)
            require(retries.pop(operation,normal) == normal, "retry_mismatch")
            if operation in operations:
                require(operations[operation] == (normal,out), "retry_mismatch")
                continue
            require(catalog and any(k == args["plan_hash"] for _,k in rehearsed), "missing_rehearsal")
            if args["basis"]["kind"] == "new":
                request = args["record"]["request"].strip()
                require(BRIEF.read_text().strip() in request and request in session["request"], "request_changed")
            entry = validate_receipt(args,out,plans,receipts)
            require(scene_key(out) not in receipts, "duplicate_revision")
            receipts[scene_key(out)] = entry
            operations[operation] = normal,out
        elif name == SCENE:
            key = scene_key(args)
            require(key == scene_key(out), "scene_key")
            scene = out["scene"]
            if directing:
                require(key in receipts, "read_before_apply")
                verify_revision(out, receipts[key])
            actors = [o["actor"].get("model","universal_pro") for o in scene["objects"] if o["kind"] == "actor"]
            require(len(actors) == 2 and bool(set(actors) & {"female","universal_female"})
                    and bool(set(actors) & {"male","universal_male","universal_pro"}), "cast")
            require(key not in scenes or scenes[key] == scene, "scene_mismatch")
            scenes[key] = scene
            scene_reads.setdefault(key,[]).append(n)
        elif name == EDIT:
            if history:
                check_head(observed,out)
                observe_history(out,observed,session["project"],report,n)
            if lost:
                prior_args, prior_seq = lost
                if saved_state(out)!=saved_state(current):
                    require(expected_save(prior_args,current,out), "unconfirmed_save")
                    if history:
                        verify_append(current,out)
                    verify_edit(out,scenes)
                    if not directing:
                        same_performance(initial,out)
                    report["saved"].append(prior_seq)
                lost = unconfirmed_read = None
            elif current is not None:
                require(saved_state(out)==saved_state(current), "saved_version")
            if initial is None:
                if directing:
                    require(out["version"] == 0 and not out["clips"] and "audio" not in out, "initial_edit")
                initial = out
            current,pending = out,None
        elif name == SAVE:
            require(not pending, "missing_readback")
            verify_edit(current,scenes)
            changed = expected_save(args,current,out)
            if history:
                verify_append(current,out)
                observe_history(out,observed,session["project"],report,n)
            verify_edit(out,scenes)
            if changed:
                report["saved"].append(n)
            if not directing:
                same_performance(initial,out)
            current,pending = out,out
        elif name in (GUIDES,MOVIE):
            require(current and not pending and out["version"] == args["expected_version"] == current["version"]
                    and out["mode"] == args.get("mode","clay" if name == GUIDES else "color")
                    and type(out["shots"]) is int and out["shots"] == len(current["clips"]), "export_version")
            seal = out["index_sha256"]
            require(fingerprint(seal), "index_digest")
            exports.setdefault(seal,[]).append((current,out,name,call["arguments"]))
        elif name in (REOPEN,"discard"):
            seal = args["index_sha256"]
            if name == REOPEN and not exports.get(seal):
                require(seal in opened and out == opened[seal], "unlinked_delivery")
                report.setdefault("rereads",[]).append(n)
                continue
            require(exports.get(seal), "unlinked_delivery")
            edit,receipt,tool,options = exports[seal].pop(0)
            if name == "discard":
                report["discarded"].append(dict(seq=n,index_sha256=seal))
                continue
            require(all(out[k] == receipt[k] for k in ("index_sha256","edit_sha256","export_sha256",
                                                         "version","mode","frames","fps"))
                    and out["guides"] is (tool == GUIDES) and len(out["shots"]) == receipt["shots"], "export_receipt")
            proof = package(root,session["project"],seal,out,edit)
            opened[seal] = out
            credit = directing and tool==GUIDES and (finals is None or seal in finals)
            if tool == GUIDES:
                verify_options(root/"deliveries"/seal,options)
            if credit:
                maps.add(source_map(edit))
                credited.add(seal)
            for source in proof["sources"]:
                key = scene_key(source)
                require(key in scenes and digest(scenes[key]) == source["sha256"], "source_not_read")
                if directing:
                    require(receipts[key][0]["manifest"] == source["manifest"], "export_manifest")
                if credit:
                    revisions.add(key)
            if credit:
                products.setdefault(out["edit_sha256"],{})[out["mode"]] = proof
            report["deliveries"].append(dict(seq=n,index_sha256=seal,movie_sha256=out["video_sha256"],
                                              shots=len(out["shots"]),guides=out["guides"],selected=credit))
    if extracts:
        full = {(job,c["artifact_id"]):digest(c) for job,r in completed.items() for c in r["captures"]}
        require(all(full.get(k)==v for k,v in extracts.items()), "artifact_mismatch")
    if history:
        require(current and len(observed)==current["version"] and sorted(observed)==list(range(1,len(observed)+1)),
                "history_gap")
        parent = None
        for version in sorted(observed):
            row = observed[version]
            require(row["history"]["parent_sha256"]==parent, "history_parent")
            origin_id = initial.get("history_id") or initial.get("history",{}).get("id")
            require(row["history"].get("id")==origin_id,"history_id")
            if origin_id and directing:
                keys = sorted({scene_key(c) for c in row["clips"]})
                origins = []
                for k in keys:
                    manifest = receipts[k][0]["manifest"]
                    tracks = {t:v for t,v in manifest["tracks"].items() if t in ("physics","impacts")}
                    origins.append(dict(scene_id=k[0],revision=k[1],status="valid",manifest=manifest,
                                        sha256=digest(scenes[k]),lighting=scenes[k]["lighting"],frozen_tracks=tracks))
                require(row["history"]["sources_sha256"]==digest(origins),"history_sources")
            parent = row["history"]["sha256"]
    require(not lost and not retries, "unconfirmed_write")
    require(not any(exports.values()), "missing_reopen")
    require(report["saved"] and not pending and current["clips"], "no_change_or_readback")
    for identity,n,job,selection,edit in reviews:
        verify_job(identity,n,job,selection,edit,receipts,scenes,checks,report)
    if not directing:
        maps.add(source_map(initial))
        require(views(initial) != views(current), "no_editorial_difference")
        key, = {scene_key(c) for c in current["clips"]}
        require(scene_reads[key][0] < report["saved"][0] and scene_reads[key][-1] > report["saved"][-1],
                "editorial_scene")
    else:
        require(len(credited)==4 and (finals is None or credited==set(finals)), "final_selection")
        require(len(products)==2 and all(set(pair)=={"color","clay"} for pair in products.values()), "four_films")
        key, = revisions
        films = [p for pair in products.values() for p in pair.values()]
        require(len({p["world"] for p in films}) == len({p["summary"]["pcm_sha256"] for p in films}) == 1,
                "motion_or_audio_difference")
        require(len({p["summary"]["video_sha256"] for p in films}) == 4, "duplicate_movies")
        a,b = products.values()
        report["different_frames"] = {mode:sum(x != y for x,y in zip(a[mode]["images"],b[mode]["images"],strict=True))
                                      for mode in a}
        require(all(report["different_frames"].values()), "no_visual_difference")
        plan_hash = receipts[key][0]["plan_hash"]
        versions = {p["summary"]["version"] for p in films}
        required = {digest(r) for r in receipts[key][0]["manifest"]["coverage"] if r["visibility"]=="required"}
        require(required, "coverage_empty")
        def passed(version):
            state = {}
            for scope in (plan_hash,key,("timeline",version)):
                state.update(checks.get(scope,{}))
            return all(state.get(rule) for rule in required)
        require(all(passed(v) for v in versions), "coverage_pending")
        used = receipts[key][0]["manifest"]["resources"]
        assets = set(session["resources"]["assets"].values())
        require(all(used[k] in assets for k in ("universal_pro","universal_female","ual1")), "undeclared_assets")
    report["versions"] = [initial["version"],current["version"]]
    scene = scenes[key]
    return (session["project"],*key,scene["name"]),digest({k:v for k,v in scene.items() if k != "name"}), maps

def audit(data, root):
    sessions = header(data, root)
    results, identities = {}, {}
    for kind in KINDS:
        report = results[kind] = dict(status="incomplete", errors=[], decision=[], answer=[],
                                      interventions=[], assisted=False, saved=[], deliveries=[], discarded=[], checks=[])
        if kind not in sessions:
            report["reason"] = "missing_session"
            continue
        try:
            session = sessions[kind]
            calls = trace(session, report)
            require(report["decision"], "decision_missing")
            if kind != "limited":
                identities[kind] = audit_edits(calls, session, report, root)
            report["status"] = "consistent"
        except Invalid as exc:
            report["reason"] = str(exc)
        except (ValueError, KeyError, IndexError, TypeError, OSError, RuntimeError, AttributeError,
                ArithmeticError, subprocess.SubprocessError):
            report["reason"] = "invalid_record_or_media"
    if len(identities) == 2:
        (a, original, maps), (b, second, base) = identities["direction"], identities["editorial"]
        if original != second or not base <= maps or any(x == y for x,y in zip(a,b)):
            results["editorial"].update(status="incomplete", reason="editorial_base")
    complete = all(r["status"] == "consistent" for r in results.values())
    assisted = any(r["assisted"] for r in results.values())
    return dict(schema="direction-audit/1", code_sha256=data["code_sha256"], sessions=results,
                auditor_sha256=AUDITOR,
                technical="consistent" if complete else "incomplete", real_declared=data["real"],
                autonomy=("protocol_only" if not data["real"] else "assisted" if assisted else
                          "requires_independent_review" if complete else "unproven"),
                pending=["isolation_and_authorship","final_selection_and_external_seals","scope_and_decisions","limited_answer_and_proposal",
                         "audience_readings","director_approval","regressions"], artistic="pending")


def main():
    args = arguments()
    try:
        result = audit(read(args.session), args.session.parent)
        result["session_sha256"] = timeline._sha(args.session)
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, AttributeError) as exc:
        result = dict(technical="invalid", autonomy="unproven", artistic="pending",
                      reason=str(exc) if isinstance(exc, Invalid) else "invalid_input")
    result["auditor_sha256"] = AUDITOR
    args.out.mkdir(exist_ok=True, parents=True)
    path = args.out/"direction-audit.json"
    with path.open("x", encoding="utf8") as out:
        json.dump(result, out, indent=2)
        out.write("\n")
    print(result["technical"], result["autonomy"], result["artistic"])
    return int(result["technical"] != "consistent" or result["autonomy"] != "requires_independent_review")


if __name__ == "__main__":
    sys.exit(main())
