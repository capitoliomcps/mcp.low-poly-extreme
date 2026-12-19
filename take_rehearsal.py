"""Temporary, process-local checks of take/1. Never opens a writable project."""
import atexit
from collections import defaultdict
from contextvars import Context, ContextVar
from copy import deepcopy
from hashlib import sha256
import io
import json
import shutil
from uuid import uuid4

from PIL import Image

from choreography import prepare_choreography
import cinematic_timeline as timeline
from paths import round_half_up
from render_jobs import TemporaryJobs, ACTIVE
import scene_catalog
from scene_spec import SceneSpec
import take_plan as plan
from take_spec import SceneBasis, TimelineBasis, RehearsalTarget, TimelineTarget


principal = ContextVar("take_principal", default=object())  # one local stdio owner
jobs = TemporaryJobs()
atexit.register(jobs.shutdown)
ALTERNATIVE = "Use a proposta no chat no mesmo servidor e projeto. A prova permanece pendente."


class Refused(ValueError):
    def __init__(self, code, message, **details):
        super().__init__(message)
        self.take_error = dict(code=code, message=message, **details)


def owner(api, project):
    return principal.get(), api.workspace(), api.workspace_path(project)


def stale(expected, found):
    raise Refused("STALE_BASE", "A base mudou. Recompile o plano afetado.", expected=expected, found=found)


def fixed(api, project, scene_id, revision):
    head = api.latest_revision(project, scene_id)
    if not head or head.name != revision:
        stale(revision, head.name if head else None)
    return _read_revision(api, project, scene_id, revision)


def _read_revision(api, project, scene_id, revision):
    path = api.revision_path(project, scene_id, revision)
    metadata = api.read_json(path / "revision.json")
    expected = dict(project=project, scene_id=scene_id, revision=revision)
    if any(metadata.get(k, v) != v for k, v in expected.items()):
        raise Refused("STALE_BASE", "Identificação divergente na revisão. Confira a base.")
    approval = scene_catalog._approval(scene_catalog._read(api, project, strict=True), scene_id)
    if approval and approval["revision"] != revision:
        stale(revision, approval["revision"])
    raw = api.read_json(path / "scene.json")
    scene = plan.saved_scene(raw, metadata)
    if prepare_choreography(scene) != scene:
        raise Refused("STALE_BASE", "Coreografia divergente. Recompile a base.")
    return scene, path, approval, metadata


def source(api, scene, path=None, approval=None, metadata=None, *, expected_tracks=None):
    # Use the same saved physics as the monitor. Never simulate a missing track.
    data = scene.model_dump(mode="json")
    tracks = {}
    if path:
        tracks, poses = plan.frozen_tracks(api, path, scene, metadata)
        if expected_tracks is not None and tracks != expected_tracks:
            stale(expected_tracks, tracks)
        data.update(poses)
    if (scene.physics_drop and not data.get("physics_poses") or
            scene.body_interaction and not data["body_interaction"].get("track") or
            api.impacts_apply(scene) and not data.get("impact_poses")):
        raise Refused("UNSUPPORTED_CAPABILITY", "A tomada precisa de trilhas físicas verificadas.")
    if any(item.kind == "library_vehicle" for item in scene.objects):
        raise Refused("UNSUPPORTED_CAPABILITY", "Veículo externo sem hash de tomada. " + ALTERNATIVE)
    resources = plan.source_resources(scene)
    rules = plan.coverage(scene)
    return dict(scene=data, rules=rules, resources=resources, approval=approval, tracks=tracks,
                revision=path.name if path else None, scene_id=path.parent.parent.name if path else None)


def timeline_source(api, project, scene_id, revision):
    """Older cuts may outlive the head, but only with a verifiable receipt."""
    from take_commit import validate_manifest

    head = api.latest_revision(project, scene_id)
    if not head:
        stale(revision, None)
    scene, path, approval, metadata = _read_revision(api, project, scene_id, revision)
    manifest = None
    if head.name != revision or "take" in metadata:
        manifest = validate_manifest(api, project, scene_id, revision)["manifest"]
        if not manifest or plan.digest(scene.model_dump(mode="json")) != manifest["scene_sha256"]:
            stale(revision, head.name)
    # Compare the actual sidecar bytes used here, including when they change
    # after validation. Never pass a historical exception to the revision API.
    tracks = None if not manifest else {k: v for k, v in manifest["tracks"].items() if k in ("physics", "impacts")}
    src = source(api, scene, path, approval, metadata, expected_tracks=tracks)
    if manifest and src["resources"] != manifest["resources"]:
        raise Refused("DEPENDENCY_CHANGED", "Os recursos lidos divergem do manifesto da montagem.")
    return scene, src


def timeline_sources(api, project, edit, expected=None):
    sources, cuts = {}, []
    for entry in edit["clips"]:
        key = entry["scene_id"] + "/" + entry["revision"]
        if key not in sources:
            selected, src = timeline_source(api, project, entry["scene_id"], entry["revision"])
            if expected is not None:
                actual = plan.source_dependencies(selected, src["resources"], src["tracks"], src["approval"])
                if actual != expected.get(key):
                    stale(expected.get(key), actual)
            sources[key] = src
        scene = sources[key]["scene"]
        active = None if entry["primary"] else entry["camera_id"] or scene["active_camera"]
        if active != entry["active_camera"] or scene["animation"]["frames"] != entry["source_frames"]:
            raise Refused("STALE_BASE", "A fonte mudou durante a leitura da montagem.")
        cuts.append(dict(entry, source=key, camera=camera_key(active)))
    if not cuts:
        raise Refused("EMPTY_TIMELINE", "A montagem não tem trechos.")
    return dict(sources=sources, cuts=cuts, version=edit["version"], frames=edit["frames"])


def camera_key(name):
    return "camera:" + name if name else "camera"


def check_unused_sources(api, project, dependencies, used):
    # A replacement edit may remove a source that still belongs to the plan’s base.
    remaining = dependencies.keys() - used.keys()
    if remaining:
        catalog = scene_catalog._read(api, project, strict=True)
        for key in sorted(remaining):
            actual = plan.saved_dependencies(api, project, key, catalog)
            if actual != dependencies[key]:
                stale(dependencies[key], actual)


def proposed(api, request, fingerprint, cinema):
    state = plan.read_inputs(api, request, cinema)
    compiler = plan.Compiler(request, state)
    result = compiler.run()
    if result["status"] != "planned":
        raise Refused(result["issues"][0]["code"], "Recompile a proposta antes do ensaio.",
                      issues=result["issues"])
    if result["plan_hash"] != fingerprint:
        raise Refused("HASH_MISMATCH", "Plano ou recursos divergentes. Recompile a proposta.",
                      expected=fingerprint, found=result["plan_hash"], dependencies=result["dependencies"])
    basis, project = request.basis, request.project
    if state.timeline:
        version, current_clips = timeline.read(api, project)
        if version != state.version or [c.model_dump() for c in current_clips] != result["dependencies"]["clips"]:
            raise Refused("STALE_BASE", "A montagem mudou. Recompile antes do ensaio.")
    edits = [op for op in compiler.operations if op["type"] in plan.EDITING]
    if isinstance(basis, TimelineBasis):
        clips = deepcopy(result["dependencies"]["clips"])
        for op in edits:
            if op["type"] == "edit":
                clips = op["clips"]
            else:
                i = op["before_clip"] - 1
                delta = op["output_frame"] - state.timeline["clips"][i]["start_frame"]
                clips[i-1]["last"] += delta
                clips[i]["first"] += delta
        edit = timeline.plan(api, project, state.version, [timeline.Clip(**c) for c in clips])
        snapshot = timeline_sources(api, project, edit, state.sources)
        check_unused_sources(api, project, state.sources, snapshot["sources"])
        return snapshot
    check_unused_sources(api, project, state.sources, {})
    # Legacy single-clip suggestions have no executable segment clock.
    if any(op["type"] == "perform" and "channel" not in op for op in compiler.operations):
        raise Refused("UNSUPPORTED_CAPABILITY", "Atuação sem canal executável. Declare o canal e recompile.")
    path = metadata = None
    if isinstance(basis, SceneBasis):
        base, path, approval, metadata = fixed(api, project, basis.scene_id, basis.base_revision)
        if approval or base != state.scene:
            raise Refused("STALE_BASE", "Base ou aprovação alterada. Recompile.")
    candidate = prepare_choreography(SceneSpec.model_validate(compiler.scene.model_dump()))
    src = source(api, candidate, path, metadata=metadata, expected_tracks=state.tracks)
    if state.origin:
        from take_commit import verified_origin
        if (state.origin != verified_origin(api, project, basis, state)
                or any(src["resources"].get(k) != v for k, v in result["dependencies"]["resources"].items())):
            raise Refused("DEPENDENCY_CHANGED", "A origem ou os recursos do ensaio mudaram.")
    cuts, total = [], 0
    if edits:
        for shot in edits[-1]["clips"]:
            length = shot["last"] - shot["first"] + 1
            cuts.append(dict(shot, source="proposal", start_frame=total+1, end_frame=total+length,
                             transition_frames=0))
            total += length
    return dict(sources={"proposal": src}, cuts=cuts, version=basis.expected_version,
                frames=total or candidate.animation.frames)


def lookup(api, project, job_id):
    try:
        return jobs.get(owner(api, project), project, job_id)
    except ValueError as exc:
        raise Refused("JOB_UNAVAILABLE", "Trabalho ausente ou expirado neste projeto e conexão.") from exc


def resolve(api, project, target, request, fingerprint):
    cinema = plan.capabilities(api.mcp)
    if not cinema["rehearsal" if request else "check"]:
        raise Refused("UNSUPPORTED_CAPABILITY", ALTERNATIVE)
    with api.planning_reads():
        if request:
            return proposed(api, request, fingerprint, cinema)
        if isinstance(target, RehearsalTarget):
            parent = lookup(api, project, target.rehearsal_id)
            if parent.kind != "rehearsal" or parent.status != "succeeded":
                raise Refused("INVALID_TARGET", "O ensaio ainda não concluiu com sucesso.")
            if parent.fingerprint != target.plan_hash:
                raise Refused("HASH_MISMATCH", "Confira o hash do ensaio neste projeto.")
            snapshot = current(api, parent)
            with jobs.lock:
                lookup(api, project, target.rehearsal_id)
                for item in parent.result["captures"]:
                    png(parent, item)
            return snapshot
        if isinstance(target, TimelineTarget):
            if not cinema["read_timeline"]:
                raise Refused("UNSUPPORTED_CAPABILITY", plan.LIMIT)
            version, clips = timeline.read(api, project)
            if target.version != version:
                stale(target.version, version)
            return timeline_sources(api, project, timeline.plan(api, project, version, clips))
        src = source(api, *fixed(api, project, target.scene_id, target.revision))
        return dict(sources={"revision": src}, cuts=[], version=None, frames=src["scene"]["animation"]["frames"])


def current(api, job):
    if lookup(api, job.project, job.job_id) is not job:
        raise Refused("JOB_UNAVAILABLE", "Trabalho indisponível.")
    snapshot = resolve(api, job.project, job.target, job.request, job.fingerprint)
    found = plan.digest([job.project, job.reference, job.fingerprint, snapshot])
    if found != job.snapshot_hash:
        stale(job.snapshot_hash, found)
    return snapshot


def aggregate(items):
    values = {i["status"] for i in items}
    if "failed" in values:
        return "failed"
    if not values or values == {"not_run"}:
        return "not_run"
    return "passed" if values == {"passed"} else "inconclusive"


def transitions(cuts):
    return {c["start_frame"] + step: dict(transition=c["transition"], transition_frame=step+1,
                transition_frames=c["transition_frames"], incoming_clip=i)
            for i, c in enumerate(cuts, 1) for step in range(c["transition_frames"])}


def schedule(snapshot, *, rehearsal, cameras, frames, modes, events, intervals, images, output):
    """Output-frame filters, but coverage windows always refer to their own source."""
    duration = snapshot["frames"]
    if any(f > duration for f in frames or []) or any(i.last > duration for i in intervals or []):
        raise Refused("INVALID_WINDOW", "Intervalo fora da duração do alvo.")
    requested = set(frames or ())
    selected = set(range(1, duration+1)) if not intervals else {
        q for w in intervals for q in range(w.first,w.last+1)}
    cuts = snapshot["cuts"]
    display = defaultdict(list)
    blend = transitions(cuts)
    for index, c in enumerate(cuts, 1):
        for q in range(c["first"],c["last"]+1):
            display[c["source"],q].append((c["start_frame"]+q-c["first"],c["camera"],index))
    # Filters apply to occurrences of the requested obligations. A different
    # clip can share the same output frame during a transition.
    rules_by_source = {key: [r for r in src["rules"] if not events or r["event"] in events]
                       for key, src in snapshot["sources"].items()}
    covered = {key: {q for r in rules for q in range(r["interval"]["first"], r["interval"]["last"]+1)}
               for key, rules in rules_by_source.items()}
    mixed_checks = set()
    if images and not rehearsal:
        for (key, q), positions in display.items():
            if q in covered[key] or (intervals and not events):
                mixed_checks.update(out for out, shown, _ in positions if out in blend and out in selected
                                    and (not cameras or shown in cameras))
    views, known = set(), set()
    samples, windows = {}, []
    diagnostics = 0
    for key, src in snapshot["sources"].items():
        data = src["scene"]
        available = {"camera", *[camera_key(c["id"]) for c in data["cameras"]]}
        views.update(available)
        width, height = (output.width, output.height) if output else (data["width"], data["height"])
        crop = output.crop_width if output else None
        marks = defaultdict(list)
        for event in (data.get("choreography") or {}).get("plan",{}).get("events",[]):
            known.add(event["id"])
            if events and event["id"] not in events:
                continue
            for label, field in [("preparation","setup_at"),("accent","at"),("consequence","resolve_at")]:
                q = min(data["animation"]["frames"], int(round_half_up(1+event[field]*data["animation"]["fps"],0)))
                marks[q].append(dict(event=event["id"], phase=label))
        active = camera_key(data.get("active_camera"))
        if not cuts and not marks and not events:
            marks[1] = []
        if rehearsal and cuts and not frames and cuts[0]["source"] == key:
            # The first visible frame need not be local Q1. Keep phase marks when the cut contains them.
            if not any(display.get((key, q)) for q in marks):
                marks[cuts[0]["first"]] = []
        rules = rules_by_source[key]
        alternatives = sorted(set(cameras or []) & available)

        missing = sorted(set(cameras or ()) - available)
        if missing:
            for (source_key, q), positions in display.items():
                if source_key != key:
                    continue
                for out, _, clip in positions:
                    relevant = (out in requested or q in marks) if rehearsal else (
                        q in covered[key] or (intervals and not events))
                    if out in selected and relevant:
                        raise Refused("INVALID_FILTER", f"Câmera indisponível no trecho {clip}, saída Q{out}.",
                                      cameras=missing, source=key, clip=clip, output_frame=out, frame=q)

        def capture(q, camera, mode, out, shown, clip, role, rule=None):
            identity = (key,q,camera,mode)
            if identity not in samples:
                if len(samples) >= 1800:
                    raise Refused("LIMIT", "Limite de 1800 imagens. Reduza o intervalo ou as vistas.")
                samples[identity] = dict(source=key,frame=q,camera=camera,mode=mode,width=width,height=height,
                    crop_width=crop,artifact_id=uuid4().hex,rules=[],marks=marks.get(q,[]),occurrences=[])
            item = samples[identity]
            # One native PNG can back several edits or readings, never a blended output.
            occurrence = next((o for o in item["occurrences"] if o["output_frame"] == out and o["clip"] == clip), None)
            if occurrence is None:
                occurrence = dict(output_frame=out, clip=clip, frame=q, selected_camera=shown, roles=[])
                if out in blend:
                    mix = blend[out]
                    occurrence.update(**mix, layer="incoming" if mix["incoming_clip"] == clip else "outgoing",
                                      output_status="inconclusive")
                item["occurrences"].append(occurrence)
            roles = occurrence["roles"]
            if camera == shown:
                position = "source_layer" if out in blend else "displayed"
                if position not in roles:
                    roles.append(position)
            if role and role not in roles:
                roles.append(role)
            if rule is not None:
                measured = dict(rule,camera=camera)
                if measured not in item["rules"]:
                    item["rules"].append(measured)
                return item, item["rules"].index(measured)

        for mode in dict.fromkeys(modes):
            for rule in rules:
                declared = rule["camera"]
                for role, camera in ([("declared",declared)] +
                        [("alternative",c) for c in alternatives if c != declared] +
                        ([("displayed",None)] if cuts else [])):
                    rows = []
                    expected = 0
                    for q in range(rule["interval"]["first"],rule["interval"]["last"]+1):
                        mappings = display.get((key,q), []) if cuts else [(q,active,None)]
                        # Count every occurrence before filtering. A trimmed source frame
                        # still belongs to the declared window, even with no mapping.
                        expected += max(1, len(mappings))
                        if not mappings and not intervals:
                            mappings = [(None,None,None)]
                        for out, shown, clip in mappings:
                            if out is not None and out not in selected:
                                continue
                            diagnostics += 1
                            if diagnostics > 20000:
                                raise Refused("LIMIT", "Reduza as janelas de verificação para até 20.000 leituras.")
                            view = camera or shown
                            row = dict(frame=q,output_frame=out,clip=clip,camera=view,status="not_run",reasons=["missing_sample"])
                            rows.append(row)
                            if role == "displayed" and out is None:
                                row["reasons"] = ["not_in_edit"]
                            elif cameras and view not in cameras:
                                row["reasons"] = ["camera_filtered"]
                            elif images and role == "displayed" and out in blend:
                                row.update(status="inconclusive", reasons=["mixed_transition"])
                            elif images and (not rehearsal or q in marks or out in requested):
                                item, idx = capture(q,view,mode,out,shown,clip,role,rule)
                                row.update(artifact_id=item["artifact_id"], index=idx)
                    if rows:
                        windows.append(dict(rule=rule,source=key,role=role,camera=camera,mode=mode,frames=rows,
                                            expected_occurrences=expected))
            if mixed_checks:
                for (source_key, q), positions in display.items():
                    if source_key == key:
                        for out, shown, clip in positions:
                            if out in mixed_checks and (not cameras or shown in cameras):
                                capture(q,shown,mode,out,shown,clip,None)
            if rehearsal and images:
                for q in range(1,data["animation"]["frames"]+1):
                    for out,shown,clip in (display.get((key,q), []) if cuts else [(q,active,None)]):
                        if out not in requested and q not in marks:
                            continue
                        for view in alternatives if cameras else [shown]:
                            capture(q,view,mode,out,shown,clip,"alternative" if view != shown else None)
    if set(cameras or ()) - views or set(events or ()) - known:
        raise Refused("INVALID_FILTER", "Câmera ou evento inexistente no alvo.")
    if rehearsal and not samples:
        raise Refused("INVALID_FILTER", "Nenhuma captura na seleção.")
    return list(samples.values()), windows


def render(job, snapshot, samples):
    groups = defaultdict(list)
    for s in samples:
        src = snapshot["sources"][s["source"]]
        # Legacy scenes can switch cameras only at initialization.
        groups[s["source"], None if src["scene"].get("direction") else s["camera"]].append(s)
    batches = []
    for index, ((key, camera), group) in enumerate(groups.items()):
        job.checkpoint()
        folder = job.root / str(index)
        folder.mkdir()
        scene = dict(snapshot["sources"][key]["scene"],width=group[0]["width"],height=group[0]["height"])
        if camera:
            scene["active_camera"] = camera.split(":")[1] if ":" in camera else None
        spec = folder / "scene.json"
        spec.write_text(json.dumps(scene,allow_nan=False))
        flags = []
        if scene.get("physics_drop"):
            track = folder / "frozen.json"
            track.write_text(json.dumps(scene["physics_poses"]))
            flags = ["--physics", track]
        job.node("build-preview.mjs","--spec",spec,"--out",folder,"--no-impacts",*flags)
        # The bridge verifies the loaded spec against this same batch.
        for sample in group:
            sample["binding"] = plan.digest([job.snapshot_hash, key, sample])
        batches.append(dict(samples=group))
    if not samples:
        return
    manifest = job.root/"samples.json"
    manifest.write_text(json.dumps(batches))
    job.node("take-samples.mjs",job.root)
    for i in range(len(groups)):
        shutil.rmtree(job.root/str(i))
    manifest.unlink()
    (job.root/"progress.json").unlink(missing_ok=True)


def png(job, item):
    path = job.root/(item["artifact_id"]+".png")
    if path.is_symlink() or not path.is_file():
        raise Refused("INVALID_EVIDENCE","Imagem ausente.")
    data = path.read_bytes()
    if sha256(data).hexdigest() != item["sha256"]:
        raise Refused("INVALID_EVIDENCE","A imagem diverge da medição.")
    return data


def read_sample(job, s, src):
    path = job.root/(s["artifact_id"]+".json")
    info = json.loads(path.read_bytes())
    path.unlink()
    width, height = s["crop_width"] or s["width"], s["height"]
    fmt = "crop" if s["crop_width"] else "native"
    if (any(info[k] != s[k] for k in ("frame","mode","camera","binding")) or
            (info["width"],info["height"]) != (width,height) or len(info["rows"]) != len(s["rules"])):
        raise Refused("INVALID_EVIDENCE","Captura incompatível com o pedido.")
    for row, rule in zip(info["rows"],s["rules"]):
        if (any(row[k] != v for k,v in rule.items()) or row["frame"] != s["frame"] or
                row["format"] != fmt or (row["width"],row["height"]) != (width,height) or
                row.get("crop_x",(s["width"]-width)//2) != (s["width"]-width)//2 or
                row.get("mode",s["mode"]) != s["mode"] or
                row.get("source_frame",info["pose"]["source_frame"]) != info["pose"]["source_frame"] or
                row["status"] in {"failed","passed"} and (s["mode"] not in {"color","clay"} or
                row.get("mode") != s["mode"] or "source_frame" not in row)):
            raise Refused("INVALID_EVIDENCE","A medição não corresponde à captura.")
    camera = (src["scene"].get("camera") if s["camera"] == "camera" else
              next(c for c in src["scene"]["cameras"] if camera_key(c["id"]) == s["camera"]))
    outputs = sorted({o["output_frame"] for o in s["occurrences"] if o["output_frame"] is not None})
    item = dict(info, occurrences=s["occurrences"], output_frames=outputs,
                output_frame=outputs[0] if len(outputs)==1 else None, optics_hash=plan.digest(camera), source=s["source"], revision=src["revision"], scene_id=src["scene_id"],
                artifact_id=s["artifact_id"], marks=s["marks"], format=fmt, render_width=s["width"],
                crop_x=(s["width"]-width)//2, source_hash=plan.digest(src), target_hash=job.snapshot_hash)
    item["sample_hash"] = plan.digest(item)
    with Image.open(io.BytesIO(png(job,item))) as image:
        if image.format != "PNG" or image.size != (width,height):
            raise Refused("INVALID_EVIDENCE","Formato incorreto.")
        image.verify()
    return item


def execute(api, job, snapshot, samples, windows):
    render(job,snapshot,samples)
    captures = {}
    for s in samples:
        job.checkpoint()
        captures[s["artifact_id"]] = read_sample(job,s,snapshot["sources"][s["source"]])
    for w in windows:
        for f in w["frames"]:
            if "artifact_id" in f:
                item = captures[f["artifact_id"]]
                row = item["rows"][f["index"]]
                f.update(status=row["status"], reasons=row["reasons"], source_frame=item["pose"]["source_frame"])
        # Keep excluded occurrences for the full-window audit. A filtered
        # occurrence is outside this selection, unlike a missing measurement.
        selected = [f for f in w["frames"] if "camera_filtered" not in f["reasons"]]
        w["full_window"] = len(selected) == w["expected_occurrences"]
        w["status"] = aggregate(selected)
        w["window_status"] = (w["status"] if w["full_window"] or w["status"] != "passed" else "inconclusive")
        w["blocking"] = w["role"] != "alternative" and w["rule"]["visibility"] == "required" and w["window_status"] != "passed"
    def readings(visibility):
        return {role: aggregate(w for w in windows if w["role"] == role and w["rule"]["visibility"] == visibility
                                and any("camera_filtered" not in f["reasons"] for f in w["frames"]))
                for role in ("displayed","declared","alternative")}

    by_role, preferred = readings("required"), readings("preferred")
    selected_role = "displayed" if snapshot["cuts"] else "declared"
    layers = {o["output_frame"] for c in captures.values() for o in c["occurrences"]
              if "source_layer" in o["roles"]}
    mixed = [dict(output_frame=out, **mix, status="inconclusive", reason="mixed_transition")
             for out, mix in transitions(snapshot["cuts"]).items() if out in layers]
    technical = by_role[selected_role]
    if mixed and technical != "failed":
        technical = "inconclusive"
    current(api,job)
    return dict(technical=technical, technical_scope="selection", by_role=by_role, preferred_by_role=preferred,
                measured_rows=sum(len(c["rows"]) for c in captures.values()), mixed_outputs=mixed,
                selection=job.selection, artistic="pending",
                check="gesture_visibility",windows=windows, captures=list(captures.values()),timeline_version=snapshot["version"],
                resources={k:s["resources"] for k,s in snapshot["sources"].items()})


def public(job):
    return dict(temporary_take=True, project=job.project, kind=job.kind, job_id=job.job_id,
                rehearsal_id=job.job_id if job.kind == "rehearsal" else None,
                plan_hash=job.fingerprint, target_hash=job.snapshot_hash, target=job.reference,
                status=job.status,progress=job.progress,created_at=job.created_at,expires_at=job.expires_at,
                effects={"temporary_images":job.images}, applied=False, artistic="pending",
                error=job.error, result=job.result)


def start(api, project, *, request=None, fingerprint=None, target=None, cameras=None, frames=None,
          modes=None, output=None, events=None, intervals=None, images=True):
    snapshot = resolve(api,project,target,request,fingerprint)
    kind = "rehearsal" if request else "check"
    reference = (request.basis.model_dump(mode="json",exclude={"scene"},exclude_none=True) if request
                 else target.model_dump(mode="json"))
    if isinstance(target, RehearsalTarget):
        parent = lookup(api,project,target.rehearsal_id)
        output = output or parent.output
        modes = modes or parent.modes
        fingerprint = parent.fingerprint
    modes = modes or ["color"]
    samples, windows = schedule(snapshot,rehearsal=bool(request),cameras=cameras,frames=frames,modes=modes,
                                events=events,intervals=intervals,images=images,output=output)
    def prepare(job):
        job.target, job.request, job.fingerprint = target,request,fingerprint
        job.reference = reference
        job.snapshot_hash = plan.digest([project, reference, fingerprint, snapshot])
        job.output, job.modes, job.images = output,modes,bool(samples)
        job.selection = dict(events=events,cameras=cameras,frames=frames,modes=modes,
                             output=output.model_dump() if output else None,
                             intervals=[i.model_dump() for i in intervals or []])
    # Never transfer a caller's planning snapshot to the worker.
    context = Context()
    context.run(principal.set, principal.get())
    context.run(plan.http_connection.set, plan.http_connection.get())
    job = jobs.start(owner(api,project),project,kind,prepare,
                     lambda j: context.run(execute,api,j,snapshot,samples,windows))
    with jobs.lock:
        return deepcopy(public(job))


def read(api, project, job_id, artifact_id=None, cancel=False):
    job = lookup(api,project,job_id)
    if cancel:
        with jobs.lock:
            if job.status in ACTIVE:
                job.stop.set()
        job.done.wait(5)
    # Access, including the image path, is always scoped and revalidated.
    # Revocation interrupts a live job and discards previously valid captures.
    try:
        current(api,job)
    except Exception:
        jobs.expire(job)
        raise
    with jobs.lock:
        lookup(api,project,job_id)
        report = public(job)
        image = None
        if artifact_id:
            captures = (job.result or {}).get("captures",[])
            selected = next((i for i in captures if i["artifact_id"] == artifact_id),None)
            if not selected:
                raise Refused("INVALID_EVIDENCE","Captura indisponível neste trabalho.")
            image = png(job,selected)
            report["result"] = dict(captures=[selected])
        elif job.result:
            for item in job.result["captures"]:
                png(job,item)
        answer = deepcopy(report)
        lookup(api,project,job_id)
        return answer, image
