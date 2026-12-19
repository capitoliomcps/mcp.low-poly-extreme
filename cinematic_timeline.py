"""Project edit list. All trim points use displayed video frames, inclusive."""
import asyncio
import base64
import timeline_audio as sound
from anyio import CancelScope
import hashlib
from mcp.server.mcpserver.context import Context
import json
import os
import re
import struct
from pathlib import Path
import tempfile
from typing import Annotated, Literal
from uuid import uuid4

from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
import scene_catalog
from scene_spec import Slug, Revision, SceneSpec

Frame = Annotated[int, Field(strict=True, ge=1, le=1800)]
Version = Annotated[int, Field(strict=True, ge=0)]
RenderMode = Literal["color", "clay"]
IndexHash = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class Clip(BaseModel):
    model_config = ConfigDict(extra="forbid")
    scene_id: Slug
    revision: Revision
    first: Frame
    last: Frame
    camera_id: Slug | None = None
    primary: bool = False
    transition: Literal["cut","dissolve","black","white"] = "cut"
    transition_frames: Annotated[int, Field(strict=True, ge=0, le=1800)] = 0


Clips = Annotated[list[Clip], Field(max_length=100)]


def saved_format(raw):
    """Mirror web/scene.js on a saved source, without applying new-scene defaults."""
    clock = raw.get("animation", {})
    if not isinstance(clock, dict):
        raise ValueError("Confira a animação da cena salva.")
    return {"width": 1280, "height": 720, **raw,
            "animation": {"frames": 1, "fps": 24, **clock}}


_HISTORY = ".timeline-versions"
_APPEND = "append_low_poly_timeline_version"
_HISTORY_GET = "get_low_poly_timeline_version"
NonEmptyClips = Annotated[list[Clip], Field(min_length=1, max_length=100)]
SavedVersion = Annotated[int, Field(strict=True, ge=1)]


def _location(api):
    """Local evaluator opt-in. Never accept a project path from the MCP caller."""
    enabled = os.environ.get("LOW_POLY_DISPOSABLE_TIMELINE")
    if not enabled or not os.environ.get("LOW_POLY_WORKSPACE_DIR"):
        return None
    try:
        root = Path(enabled)
        name = TypeAdapter(Slug).validate_python(root.name)
        folder = api.workspace() / name
        if (not root.is_absolute() or not root.is_dir() or root.is_symlink()
                or root.resolve() != folder or api.workspace_path(name) != folder
                or api.project_location(api.workspace(),name)["configured"]
                or os.path.lexists(folder/".timeline.json")):
            return None
        info = folder.stat()
        return name, info.st_dev, info.st_ino
    except (ValueError, OSError):
        return None


_SEALS = ".timeline-seals"


def _publish(folder, destination, data):
    # Same filesystem, exclusive publication. No open-for-write of a retained file.
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        draft = Path(tmp)/"record"
        with draft.open("x",encoding="utf8") as stream:
            json.dump(data,stream,allow_nan=False,sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        draft.chmod(0o444)
        os.link(draft,destination)
        fd = os.open(destination.parent,os.O_RDONLY|os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def prepare_disposable(api):
    """Local evaluator only. This function is deliberately not registered on MCP."""
    binding = _location(api)
    if not binding:
        raise api.Refusal("Selecione uma pasta descartável local.")
    project = binding[0]
    folder = api.workspace_path(project)
    with scene_catalog._locked(folder):
        if _location(api)!=binding or any(folder.iterdir()):
            raise api.Refusal("A preparação requer uma pasta vazia.")
        identity = uuid4().hex
        seals = folder/_SEALS
        # Only a complete genesis may become visible under the reserved name.
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            initial = Path(tmp)/"initial"
            initial.mkdir()
            _publish(folder,initial/"000000000000.json",dict(project=project,id=identity,version=0))
            initial.rename(seals)
        return identity


def _identity(api,project):
    seals = api.workspace_path(project)/_SEALS
    if not os.path.lexists(seals):
        return None
    try:
        path = seals/"000000000000.json"
        if seals.is_symlink() or not seals.is_dir() or path.is_symlink() or not path.is_file():
            raise ValueError
        record = json.loads(path.read_bytes())
        identity = record["id"]
        if not re.fullmatch("[a-f0-9]{32}",identity) or record != dict(project=project,id=identity,version=0):
            raise ValueError
        return identity
    except (ValueError,TypeError,KeyError,OSError):
        raise api.Refusal("Não foi possível conferir o início do histórico.") from None


def _disposable(api):
    binding = _location(api)
    if binding:
        try:
            identity = _identity(api,binding[0])
        except api.Refusal:
            # A broken opt-in must never prevent unrelated projects from starting.
            # Reads and writes for this history still fail closed.
            return None
        if identity and identity==os.environ.get("LOW_POLY_TIMELINE_ID"):
            return (*binding,identity)
    return None


def _origins(api,project,clips,cache):
    from take_plan import digest
    keys = sorted({(c.scene_id,c.revision) for c in clips})
    for key in keys:
        if key not in cache:
            cache[key] = _capture_source(api,project,*key)[-1]
    return digest([cache[key] for key in keys])


def _audit_chain(api, project, *, resume=False):
    from take_plan import digest
    folder = api.workspace_path(project)
    history, seals = folder/_HISTORY, folder/_SEALS
    identity = _identity(api,project)
    exists = os.path.lexists(history)
    if not identity and not exists:
        return [],False
    try:
        if (history.is_symlink() or (exists and not history.is_dir()) or os.path.lexists(folder/".timeline.json")):
            raise ValueError
        rows, parent, prior, cache = [], None, None, {}
        files = sorted(history.iterdir()) if exists else []
        confirmed = sorted(seals.iterdir())[1:] if identity else []
        pending = bool(identity and len(files)==len(confirmed)+1)
        if identity:
            if (pending and not resume) or (not pending and len(files)!=len(confirmed)):
                raise ValueError
        elif not files:
            raise ValueError
        for n,path in enumerate(files,1):
            if path.name != f"{n:012}.json" or path.is_symlink() or not path.is_file():
                raise ValueError
            entry = json.loads(path.read_bytes())
            clips = TypeAdapter(NonEmptyClips).validate_python(entry["clips"])
            audio = entry["audio"]
            if (audio is not None and not isinstance(audio,dict)) or (prior and audio != prior):
                raise ValueError
            origins = _origins(api,project,clips,cache) if identity else None
            expected = _entry(project,n,parent,clips,audio,identity,origins)
            if digest(entry)!=digest(expected):
                raise ValueError
            if n<=len(confirmed):
                check = confirmed[n-1]
                if (check.name!=path.name or check.is_symlink() or not check.is_file()
                        or digest(json.loads(check.read_bytes()))!=digest(entry["history"])):
                    raise ValueError
            if audio is not None and prior is None:
                sound.capture(api,project,audio["id"],audio)
            rows.append((n,clips,audio,entry["history"]))
            parent,prior = entry["history"]["sha256"],audio
        return rows,pending
    except (ValueError,TypeError,KeyError,OSError) as exc:
        raise api.Refusal("Histórico divergente ou confirmação pendente. Confira os selos e a última solicitação.") from exc


def _chain(api,project):
    return _audit_chain(api,project)[0]


def _entry(project,version,parent,clips,audio,identity=None,origins=None):
    from take_plan import digest
    payload = dict(project=project,clips=[c.model_dump() for c in clips],audio=audio)
    inputs = [project,version,parent,payload["clips"],audio]
    history = dict(version=version,parent_sha256=parent)
    if identity:
        history.update(id=identity,sources_sha256=origins)
        inputs.extend([identity,origins])
    return dict(payload,history=dict(history,sha256=digest(inputs)))


def next_writer(api,project):
    mcp = api.take_plan.http_connection.get() or api.mcp
    names = {t.name for t in mcp._tool_manager.list_tools()
             if "model" in ((t.meta or {}).get("ui",{}).get("visibility",["model"]))}
    if "get_low_poly_timeline" not in names:
        return None
    folder = api.workspace_path(project)
    if os.path.lexists(folder/_HISTORY) or os.path.lexists(folder/_SEALS):
        binding = _disposable(api)
        if binding and binding[0]==project and {_APPEND,_HISTORY_GET}<=names:
            return _APPEND
        return None
    if "save_low_poly_timeline" in names:
        return "save_low_poly_timeline"


def _view(api, project, row):
    version, clips, audio, history = row
    if audio is not None:
        sound.capture(api,project,audio.get("id"),audio)
    return dict(plan(api,project,version,clips,audio),history=history)


def _append(api, binding, project, expected_version, clips, audio_id):
    if not binding or binding[0] != project or _disposable(api) != binding:
        raise api.Refusal("Projeto descartável sem habilitação para acréscimos.")
    folder = api.workspace_path(project)
    history = folder/_HISTORY
    with scene_catalog._locked(folder):
        if _disposable(api) != binding:
            raise api.Refusal("Projeto descartável indisponível.")
        rows,pending = _audit_chain(api,project,resume=True)
        previous = rows[:-1] if pending else rows
        if len(previous)!=expected_version:
            raise api.Refusal("Confira a versão e a última solicitação.")
        prior = previous[-1][2] if previous else None
        if prior and audio_id not in (None,prior["id"]):
            raise api.Refusal("Preserve a faixa vinculada.")
        audio = sound.capture(api,project,audio_id)[0] if audio_id and not prior else prior
        n = expected_version+1
        parent = previous[-1][3]["sha256"] if previous else None
        data = _entry(project,n,parent,clips,audio,binding[-1],_origins(api,project,clips,{}))
        result = _view(api,project,(n,clips,audio,data["history"]))
        if previous and previous[-1][1:3] == (clips,audio):
            raise api.Refusal("Lista e áudio idênticos. Releia a versão existente.")
        if pending and data["history"]!=rows[-1][3]:
            raise api.Refusal("Confirmação pendente. Confira a solicitação original.")
        filename = f"{n:012}.json"
        try:
            if not pending:
                history.mkdir(exist_ok=True)
                _publish(folder,history/filename,data)
            _publish(folder,folder/_SEALS/filename,data["history"])
        except OSError:
            raise api.Refusal("Acréscimo não confirmado. Confira o histórico antes de reenviar o mesmo pedido.") from None
        return result


def read_edit(api, project):
    rows = _chain(api,project)
    if rows:
        return rows[-1][:3]
    return _legacy_edit(api,project)


def _legacy_edit(api, project):
    path = api.workspace_path(project, ".timeline.json")
    if not path.exists():
        return 0, [], None
    try:
        data = api.read_json(path)
        version = TypeAdapter(Version).validate_python(data["version"])
        clips = TypeAdapter(Clips).validate_python(data["clips"])
        if "audio" in data and not isinstance(data["audio"], dict):
            raise ValueError
        return version, clips, data.get("audio")
    except (KeyError, ValueError, TypeError, OSError) as exc:
        raise api.Refusal("O arquivo de montagem está ilegível. Restaure .timeline.json.") from exc


def read(api, project):
    """Legacy visual consumers only need the trims and the CAS version."""
    return read_edit(api, project)[:2]


def plan(api, project, version, clips, audio=None, *, captured=None):
    from choreography import coverage_rules

    heads = scene_catalog._heads(api, project)
    total, entries, fmt = 0, [], None
    pending = {}
    for i, clip in enumerate(clips, 1):
        if captured is None:
            path = api.revision_path(project, clip.scene_id, clip.revision)
            spec = SceneSpec.model_validate(saved_format(api.read_json(path / "scene.json")))
        else:
            spec = captured[clip.scene_id, clip.revision][0]
        # Retain whole obligations even if the cut omits part of a gesture.
        if rules := coverage_rules(spec):
            pending[(clip.scene_id, clip.revision)] = dict(
                scene_id=clip.scene_id, revision=clip.revision,
                rules=[rule.model_dump(mode="json") for rule in rules])
        if not clip.first <= clip.last <= spec.animation.frames:
            raise api.Refusal(f"Trecho {i} fora da cena. Use entrada e saída de 1 a {spec.animation.frames}, em ordem.")
        camera = None if clip.primary else clip.camera_id or spec.active_camera
        if (clip.primary and clip.camera_id) or (camera and camera not in {c.id for c in spec.cameras}):
            raise api.Refusal(f"Confira a câmera do trecho {i}. Escolha somente uma câmera existente.")
        current = (spec.width, spec.height, spec.animation.fps)
        if fmt and current != fmt:
            raise api.Refusal(f"Trecho {i} incompatível. Use o mesmo tamanho e FPS do primeiro trecho.")
        fmt = current
        length = clip.last - clip.first + 1
        overlap = clip.transition_frames
        if (clip.transition == "cut") != (overlap == 0):
            raise api.Refusal(f"Trecho {i}: use zero quadros para corte seco e ao menos um para transição.")
        if overlap and (not entries or overlap >= length or overlap > total - entries[-1]["start_frame"] - entries[-1]["transition_frames"]):
            raise api.Refusal(f"Trecho {i}: reduza a transição. Preserve um quadro sem mistura em cada trecho e deixe a primeira entrada em corte seco.")
        total -= overlap
        entries.append(dict(**clip.model_dump(), start_frame=total+1, end_frame=total+length,
                            source_frames=spec.animation.frames, active_camera=camera, cameras=[c.id for c in spec.cameras],
                            source_changed=heads.get(clip.scene_id, {}).get("head_revision") != clip.revision))
        total += length
        if total > 1800:
            raise api.Refusal("Reduza a montagem para até 1800 quadros.")
    result = dict(project=project, version=version, clips=entries, frames=total, fps=fmt[2] if fmt else None,
                  coverage_pending=list(pending.values()))
    if audio is not None:
        try:
            sound.check_duration(audio, total, result["fps"])
        except ValueError as exc:
            raise api.Refusal(str(exc)) from exc
        result["audio"] = audio
    return result


def frame_sources(edit, output_frame):
    """Displayed video samples, outgoing first. Each viewer applies its own scene clock."""
    if type(output_frame) is not int or not 1 <= output_frame <= edit["frames"]:
        raise ValueError("Quadro fora da montagem.")
    return [dict(index=i, scene_id=c["scene_id"], revision=c["revision"], camera=c["active_camera"],
                 frame=c["first"] + output_frame - c["start_frame"])
            for i, c in enumerate(edit["clips"]) if c["start_frame"] <= output_frame <= c["end_frame"]]


def save(api, project, expected_version, clips, *, audio_id=None, remove_audio=False):
    folder = api.workspace_path(project)
    if not folder.is_dir():
        raise api.Refusal("Abra um projeto existente antes de editar a montagem.")
    with scene_catalog._locked(folder):
        if os.path.lexists(folder/_HISTORY) or os.path.lexists(folder/_SEALS):
            raise api.Refusal("O histórico aditivo não pode ser substituído.")
        version, previous, prior = _legacy_edit(api, project)
        if expected_version != version:
            raise api.Refusal("Outra edição alterou a montagem. Recarregue antes de salvar.")
        if remove_audio and audio_id is not None:
            raise api.Refusal("Escolha vincular ou remover o áudio.")
        audio = None
        if prior is not None and not remove_audio and (audio_id is None or audio_id == prior.get("id")):
            # Re-sending the same ID is a retry, never an implicit repair.
            audio = sound.capture(api, project, prior.get("id"), prior)[0]
        elif audio_id is not None:
            audio = sound.capture(api, project, audio_id)[0]
        changed = previous != clips or prior != audio
        result = plan(api, project, version + int(changed), clips, audio)
        if changed:
            data = dict(version=result["version"], clips=[c.model_dump() for c in clips])
            if audio is not None:
                data["audio"] = audio
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                draft = Path(tmp)/"timeline.json"
                draft.write_text(json.dumps(data), encoding="utf8")
                os.replace(draft, folder/".timeline.json")
        return result


def _capture_source(api, project, scene_id, revision):
    """Keep the validated scene and decoded sidecars together for all consumers."""
    from take_commit import validate_manifest
    from take_plan import digest, frozen_tracks, saved_scene

    checked = validate_manifest(api, project, scene_id, revision)
    path = api.revision_path(project, scene_id, revision)
    meta = api.read_json(path/"revision.json")
    raw = api.read_json(path/"scene.json")
    scene = saved_scene(raw, meta)
    manifest = checked["manifest"]
    if manifest:
        raw = scene.model_dump(mode="json")
        if digest(raw) != manifest["scene_sha256"]:
            raise api.Refusal("A cena mudou durante a captura.")
    # Older revisions can predate impacts entirely. Never simulate a missing
    # optional sidecar, and never reopen one by path after checking its bytes.
    tracks, poses = {}, {}
    if manifest or scene.physics_drop or scene.vehicle_resume or "physics" in meta or "impacts" in meta:
        tracks, poses = frozen_tracks(api, path, scene, meta, strict=manifest is not None)
    if manifest and tracks != {k:v for k,v in manifest["tracks"].items() if k in ("physics","impacts")}:
        raise api.Refusal("As trilhas mudaram durante a captura.")
    source = dict(scene_id=scene_id, revision=revision, **checked, sha256=digest(raw),
                  lighting=scene.lighting, frozen_tracks=tracks)
    return scene, raw, poses, source


def _snapshot(api, project, version, clips, stage, cancelled, audio=None):
    from paths import round_half_up
    from take_plan import digest
    from timeline_guides import timing

    captured = {}
    for clip in clips:
        if cancelled():
            raise api.Refusal("Exportação cancelada.")
        ref = clip.scene_id, clip.revision
        if ref not in captured:
            captured[ref] = _capture_source(api, project, *ref)
    edit = plan(api, project, version, clips, audio, captured=captured)
    identity = [version, [c.model_dump() for c in clips]]
    if audio is not None:
        identity.append(audio)
    edit.update(edit_sha256=digest(identity),
                sources=[], frame_map=[], warnings=[])
    prepared, sources, sequence = {}, {}, []
    for entry in edit["clips"]:
        if cancelled():
            raise api.Refusal("Exportação cancelada.")
        ref = entry["scene_id"], entry["revision"]
        scene, raw, poses, identity = captured[ref]
        if ref not in sources:
            if not identity["manifest"]:
                edit["warnings"].append(f"{ref[0]} {ref[1]} sem manifesto de tomada. Origem legada.")
            sources[ref] = len(sources)
            edit["sources"].append(identity)
        source = sources[ref]
        entry["source_index"] = source
        entry["lighting"] = scene.lighting
        entry["props"] = [o.id for o in scene.objects if o.kind != "actor"]
        entry["actors"] = [o.id for o in scene.objects if o.kind == "actor"]
        take = edit["sources"][source]["manifest"] or {}
        entry["accents"] = []
        for event in take.get("events", []):
            frame = min(scene.animation.frames, int(round_half_up(1 + event["at"]*edit["fps"], 0)))
            if event["phase"] == "action" and entry["first"] <= frame <= entry["last"]:
                entry["accents"].append(dict(event, frame=frame, local=frame-entry["first"]+1,
                                             output=frame-entry["first"]+entry["start_frame"]))
        entry["gestures"] = [channel for channel in take.get("channels", [])
                             if "interval" in channel and channel["interval"]["first"] <= entry["last"]
                             and channel["interval"]["last"] >= entry["first"]]
        camera = entry["active_camera"]
        entry["view"] = next((c for c in raw.get("cameras", []) if c["id"] == camera), raw.get("camera"))
        entry["source_frames_map"], entry["tempo"] = timing(scene.animation, entry["first"], entry["last"])
        edit["width"], edit["height"] = scene.width, scene.height
        # The directed viewer can select all its cameras at one instant.
        key = (ref, None if scene.direction else camera)
        if key not in prepared:
            target = stage/str(len(prepared))
            target.mkdir()
            data = raw if scene.direction else dict(raw, active_camera=camera)
            api.write_json(target/"scene.json", data)
            args = []
            for flag, saved in [("--physics", poses.get("physics_poses")),
                                ("--impacts", poses.get("impact_poses"))]:
                if saved is not None:
                    local = target/("saved"+flag+".json")
                    api.write_json(local, saved)
                    args.extend([flag,str(local)])
                elif flag == "--impacts":
                    args.append("--no-impacts")
                elif raw.get("physics_drop"):
                    raise api.Refusal("Poses da revisão ausentes.")
            api.run_node("build-preview.mjs","--spec",str(target/"scene.json"),"--out",str(target),*args,timeout=90)
            html = target/"scene.html"
            prepared[key] = str(html), _sha(html)
        filename, entry["html_sha256"] = prepared[key]
        sequence.append(dict(input=filename, html_sha256=entry["html_sha256"],
                             camera=camera, first=entry["first"], last=entry["last"]))
    for q in range(1, edit["frames"]+1):
        layers = frame_sources(edit, q)
        row = dict(frame=q, seconds=(q-1)/edit["fps"], layers=layers)
        if audio is not None:
            row["audio_sample"] = sound.position(q, edit["fps"])
        for layer in layers:
            clip = edit["clips"][layer["index"]]
            layer["instant"] = clip["source_frames_map"][layer["frame"]-clip["first"]]
        if len(layers) == 2:
            row.update(effect=clip["transition"], step=q-clip["start_frame"], duration=clip["transition_frames"])
        edit["frame_map"].append(row)
    return edit, sequence, captured


def _sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_delivery(folder, index_sha256):
    """Reopen a sealed package using the digest returned by the export call."""
    folder = Path(folder)
    if folder.is_symlink() or (folder/"index.json").is_symlink():
        raise ValueError("Vínculo inválido na entrega.")
    data = (folder/"index.json").read_bytes()
    if hashlib.sha256(data).hexdigest() != index_sha256:
        raise ValueError("Índice da entrega alterado.")
    index = json.loads(data)
    for name, digest in index["hashes"].items():
        if Path(name).is_absolute() or ".." in Path(name).parts:
            raise ValueError("Caminho inválido no índice.")
        path = folder/name
        if not path.is_file() or path.resolve() != folder.resolve()/name or _sha(path) != digest:
            raise ValueError(f"Arquivo divergente na entrega: {name}.")
    return index


def delivery_summary(folder, project, index_sha256):
    """Read only sealed media and typed identifiers, never echo arbitrary index data."""
    return _delivery_summary(folder, project, index_sha256, verify_delivery(folder, index_sha256))


def _delivery_summary(folder, project, index_sha256, index):
    from take_plan import digest

    if index["project"] != project:
        raise ValueError("Projeto divergente.")
    hashes = index["hashes"]
    actual = set()
    for path in folder.rglob("*"):
        if path.is_symlink():
            raise ValueError("Vínculo inválido na entrega.")
        if path.is_file():
            actual.add(path.relative_to(folder).as_posix())
    if actual != set(hashes) | {"index.json"} or "render.json" not in hashes:
        raise ValueError("Inventário divergente.")
    sha = TypeAdapter(IndexHash)
    slug = TypeAdapter(Slug)
    revision = TypeAdapter(Revision)
    mode = TypeAdapter(RenderMode).validate_python(index["mode"])
    numbers = {k: TypeAdapter(Frame).validate_python(index[k]) for k in ("frames", "fps")}
    for k in ("width", "height", "version"):
        numbers[k] = TypeAdapter(Version).validate_python(index[k])
    sources = [dict(scene_id=slug.validate_python(s["scene_id"]), revision=revision.validate_python(s["revision"]),
                    sha256=sha.validate_python(s["sha256"])) for s in index["sources"]]
    shots = []
    guides = "guide_version" in index
    identity = [index["version"], [{k:c[k] for k in Clip.model_fields} for c in index["clips"]]]
    if "audio" in index:
        identity.append(index["audio"])
    if digest(identity) != index["edit_sha256"]:
        raise ValueError("Identidade da montagem divergente.")
    for i, clip in enumerate(index["clips"], 1):
        source = sources[clip["source_index"]]
        if any(clip[k] != source[k] for k in ("scene_id", "revision")):
            raise ValueError("Origem divergente.")
        camera = clip["active_camera"]
        row = dict(scene_id=source["scene_id"], revision=source["revision"],
                   camera=slug.validate_python(camera) if camera is not None else None,
                   first=TypeAdapter(Frame).validate_python(clip["first"]),
                   last=TypeAdapter(Frame).validate_python(clip["last"]))
        if guides:
            stem = f"shot-{i:03}"
            guide = json.loads((folder/(stem+".json")).read_bytes())
            if (guide["source"] != clip or guide["video"] != stem+".mp4"
                    or guide["sha256"] != hashes[stem+".mp4"]
                    or any(guide[k] != index[k] for k in ("project", "version", "mode", "edit_sha256", "export_sha256"))):
                raise ValueError("Guia divergente.")
            row.update(video_sha256=hashes[stem+".mp4"], guide_sha256=hashes[stem+".json"],
                       text_sha256=hashes[stem+"-combined.txt"])
        shots.append(row)
    if not shots or len(shots) > 100 or "index.json" in hashes:
        raise ValueError("Lista de planos inválida.")
    result = dict(project=project, index_sha256=index_sha256, mode=mode, **numbers,
                  edit_sha256=sha.validate_python(index["edit_sha256"]),
                  export_sha256=sha.validate_python(index["export_sha256"]),
                  video_sha256=hashes["scene.mp4"], verified_files=len(hashes),
                  guides=guides, shots=shots, sources=sources)
    if "audio" in index:
        result["audio_id"] = sha.validate_python(index["audio"]["id"])
        result["pcm_sha256"] = sha.validate_python(index["encoded_audio"]["pcm_s16le_sha256"])
    return result


def reopen_delivery(api, project, index_sha256):
    summary, _, _ = _verified_delivery(api, project, index_sha256)
    return summary


def _verified_delivery(api, project, index_sha256):
    """Look up an immutable export, including after later saves of the project edit."""
    try:
        root = api.workspace_path(project, "montagens")
        for folder in root.iterdir():
            if not re.fullmatch(r"(guides|timeline)-v[0-9]+-(color|clay)-[a-f0-9]{32}", folder.name):
                continue
            path = folder/"index.json"
            if folder.is_symlink() or path.is_symlink() or not path.is_file() or _sha(path) != index_sha256:
                continue
            sealed = verify_delivery(folder, index_sha256)
            result = _delivery_summary(folder, project, index_sha256, sealed)
            for source, original in zip(result["sources"], sealed["sources"], strict=True):
                captured = _capture_source(api, project, source["scene_id"], source["revision"])[-1]
                if captured != original:
                    raise ValueError("Revisão divergente.")
            if "audio_id" in result:
                sound.capture(api, project, result["audio_id"], sealed["audio"])
            return result, sealed, folder
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, IndexError):
        pass
    raise api.Refusal("Entrega ausente ou divergente. Confira o projeto, o hash do índice e os recursos da revisão.")


def _verify_render(edit, report, out, cache, guides, depth, masks):
    """Derive the expected package from the in-memory cut, not the backend's inventory."""
    from take_plan import digest

    mode = edit["mode"]
    passes = [mode] + (["depth"] if depth else []) + (["ids"] if masks else [])
    clips, shots, output = edit["clips"], report["shots"], report["output"]
    expected = {"render.json"}
    checked = {}

    def require(ok, label):
        if not ok:
            raise ValueError(f"Entrega divergente em {label}.")

    def reference(ref):
        key = ref["key"]
        require(isinstance(key, str) and len(key) == 64 and all(c in "0123456789abcdef" for c in key), "chave")
        if key not in checked:
            path = cache/key
            require(not path.is_symlink(), "cache")
            with path.open("rb") as stream:
                header = json.loads(stream.readline(1024*1024))
                require(header["id"] == key, "cache")
                checked[key] = hashlib.sha256(stream.read()).hexdigest()
        require(checked[key] == ref["sha256"], "referência de imagem")

    def media(name, item):
        expected.add(name)
        path = out/name
        require(path.resolve() == out.resolve()/name and path.is_file() and _sha(path) == item["sha256"], name)

    inputs = [clip["html_sha256"] for clip in clips]
    require(report.get("html_sha256") == inputs, "HTML dos planos")
    require(report["passes"] == passes and report["frames"] == len(output) == edit["frames"], "passes ou duração")
    require(len(shots) == len(clips), "planos")
    stems = [f"shot-{i+1:03}" for i in range(len(clips))]
    for name in passes[1:]:
        require(set(report[name]) == set(stems), name)
    aux = {a["file"]:a for a in report["auxiliary"]}
    require(len(aux) == len(report["auxiliary"]), "auxiliares duplicados")
    for i, (clip, refs, stem) in enumerate(zip(clips, shots, stems)):
        require(len(refs) == clip["last"]-clip["first"]+1, stem)
        for j, ref in enumerate(refs):
            layer = dict(frame=clip["first"]+j, shot=i+1, camera=clip["active_camera"])
            for name in passes:
                if name == mode:
                    item = ref
                else:
                    file = f"{stem}/{name}/{j+1:06}.png"
                    item = aux.pop(file)
                    media(file, item)
                    with (out/file).open("rb") as stream:
                        h = stream.read(26)
                    require(h[:8] == b"\x89PNG\r\n\x1a\n" and int.from_bytes(h[16:20]) == edit["width"]
                            and int.from_bytes(h[20:24]) == edit["height"]
                            and h[24:26] in ((b"\x10\x00",) if name=="depth" else (b"\x08\x02", b"\x08\x06")), file)
                    if name == "depth":
                        require(item["settings"]["bit_depth"] == 16, file)
                require(item["pass"] == name and all(item[k] == v for k,v in layer.items()), stem)
                require(item["world"] == ref["world"] and item["pose"] == ref["pose"], stem)
                reference(item)
    require(not aux, "auxiliares excedentes")
    for row, ref in zip(edit["frame_map"], output, strict=True):
        layers = [shots[l["index"]][l["frame"]-clips[l["index"]]["first"]] for l in row["layers"]]
        if len(layers) == 1:
            require(ref == layers[0], "mapa de saída")
        else:
            require(ref["key"] == digest([[l["key"] for l in layers],row["effect"],row["step"],row["duration"]]),
                    "transição")
            reference(ref)
    movies = list(zip(stems,shots)) if guides else []
    movies.append(("scene",output))
    for (stem,refs), item in zip(movies, report["files"], strict=True):
        name = stem+".mp4"
        probe = item["probe"]
        require(item["video"] == name and item["frames"] == probe["decoded_frames"] == len(refs)
                and probe["width"] == edit["width"] and probe["height"] == edit["height"]
                and probe["duration_ts"] == probe["ticks_per_frame"]*len(refs)
                and len(item["psnr_db"]) == len(refs)
                and item["refs_sha256"] == digest([inputs,[[r["key"],r["sha256"]] for r in refs]]), name)
        media(name, item)
        if stem != "scene" or "audio" not in edit:
            sound.verify_silent(out/name)
    require(("audio_sha256" in report) == ("audio" in edit), "presença da faixa de áudio")
    require({str(p.relative_to(out)) for p in out.rglob("*") if p.is_file()} == expected, "inventário")


def export(api, project, expected_version, guides=None, *, mode=None, depth=False, masks=False, control=None):
    """Stage and seal a complete package. Neither a cache hit nor a receipt authorizes publication."""
    from timeline_guides import write_guides
    from take_plan import digest

    if mode is None:
        mode = "clay" if guides else "color"
    if mode not in ("color", "clay"):
        raise api.Refusal("Escolha color ou clay para a montagem.")

    def cancelled():
        return control is not None and (control/"cancel").exists()

    version, clips, audio = read_edit(api, project)
    if not clips or version != expected_version:
        raise api.Refusal("Confira a versão e salve ao menos um trecho antes de exportar.")
    folder = api.workspace_path(project, "montagens")
    folder.mkdir(exist_ok=True)
    cache = folder/".frames-v1"
    if cache.is_symlink():
        raise api.Refusal("Cache de montagem inválido.")
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        stage = Path(tmp)
        out = stage/"delivery"
        out.mkdir()
        if audio is not None:
            _, _, pcm = sound.capture(api, project, audio.get("id"), audio)
        with api.planning_reads():
            edit, sequence, captured = _snapshot(api, project, version, clips, stage, cancelled, audio)
        edit["mode"] = mode
        request = stage/"sequence.json"
        payload = dict(schema="timeline/1", clips=sequence, map=edit["frame_map"],
                       fps=edit["fps"], width=edit["width"], height=edit["height"],
                       cache=str(cache), depth=depth, masks=masks)
        if audio is not None:
            try:
                payload["audio"], reference = sound.encode(stage, edit, pcm)
            except ValueError as exc:
                raise api.Refusal(str(exc)) from exc
        api.write_json(request, payload)
        flags = ["--mode", mode]
        if guides:
            flags.append("--shots")
        if control is not None:
            flags.extend(["--progress",str(control/"progress.json")])
        api.run_node("render.mjs","--sequence",str(request),"--out",str(out),*flags,timeout=1800)
        if cancelled():
            raise api.Refusal("Exportação cancelada.")
        try:
            raw_report = (out/"render.json").read_bytes()
            report = json.loads(raw_report)
            _verify_render(edit, report, out, cache, guides, depth, masks)
            if audio is not None:
                if (report.get("audio_sha256") != payload["audio"]["sha256"]
                        or sound.decoded(out/"scene.mp4", reference["samples"]) != reference):
                    raise ValueError("Áudio divergente no filme.")
                edit["encoded_audio"] = reference
        except (KeyError, TypeError, ValueError, OSError) as exc:
            raise api.Refusal(f"Entrega divergente do pedido. {exc}") from exc
        if cancelled():
            raise api.Refusal("Exportação incompleta ou cancelada.")
        # A film depends on the entire edit (including revision and WAV). Pixel
        # and world keys stay content-based so a sound edit needs no redraw.
        edit["export_sha256"] = digest(dict(
            edit=edit["edit_sha256"], mode=mode, passes=report["passes"], guides=guides,
            inputs=report["html_sha256"], files=report["files"], audio=edit.get("encoded_audio")))
        index = write_guides(edit, out, captured, **guides) if guides else edit
        index.update(render="render.json", passes=report["passes"], files=report["files"])
        index["hashes"] = {str(p.relative_to(out)):_sha(p) for p in sorted(out.rglob("*"))
                           if p.is_file() and p.name != "index.json"}
        if index["hashes"]["render.json"] != hashlib.sha256(raw_report).hexdigest():
            raise api.Refusal("Relatório divergente depois da verificação.")
        for item in [*report["files"], *report["auxiliary"]]:
            if index["hashes"][item.get("video") or item["file"]] != item["sha256"]:
                raise api.Refusal("Arquivo divergente depois da verificação.")
        api.write_json(out/"index.json", index)
        stem = "guides" if guides else "timeline"
        package = folder/f"{stem}-v{version}-{mode}-{uuid4().hex}"
        video = package/"scene.mp4"
        result = dict(version=version, frames=edit["frames"], fps=edit["fps"], file=str(video),
                      mode=mode, edit_sha256=edit["edit_sha256"], export_sha256=edit["export_sha256"],
                      size=(out/video.name).stat().st_size, index=str(package/"index.json"),
                      index_sha256=_sha(out/"index.json"), folder=str(package), shots=len(clips),
                      warnings=index["warnings"], cache=report["cache"])
        with scene_catalog._locked(api.workspace_path(project)):
            if cancelled():
                raise api.Refusal("Exportação cancelada.")
            with api.planning_reads():
                for src in edit["sources"]:
                    if _capture_source(api, project, src["scene_id"], src["revision"])[-1] != src:
                        raise api.Refusal("A revisão mudou durante a exportação.")
            verify_delivery(out, result["index_sha256"])
            current, saved, manifest = read_edit(api, project)
            if (current, saved, manifest) != (version, clips, audio):
                raise api.Refusal("A montagem mudou. Releia a versão antes de exportar.")
            if audio is not None:
                sound.capture(api, project, audio["id"], manifest)
            if cancelled():
                raise api.Refusal("Exportação cancelada.")
            os.replace(out,package)
        return result


async def _run_export(mcp, api, ctx, project, expected_version, guides=None, **options):
    if not api.take_plan.capabilities(mcp)["read_timeline"]:
        raise api.Refusal("Conexão sem leitura da montagem. Exportação indisponível.")
    try:
        ctx.request_context
    except ValueError:  # direct in-process MCP calls have no progress transport
        ctx = None
    with tempfile.TemporaryDirectory() as tmp:
        control = Path(tmp)
        task = asyncio.create_task(asyncio.to_thread(export, api, project, expected_version,
                                                     guides, control=control, **options))
        try:
            last = None
            while not task.done():
                await asyncio.wait([task], timeout=.3)
                progress = control/"progress.json"
                if ctx and progress.exists():
                    row = json.loads(progress.read_text())
                    if last != row:
                        await ctx.report_progress(row["percent"], 100, row["phase"])
                        last = row
            return task.result()
        finally:
            if not task.done():
                (control/"cancel").touch()
                # Cancelling a Future does not stop to_thread. Keep the signal
                # alive through AnyIO level cancellation and repeated Task.cancel().
                with CancelScope(shield=True):
                    while not task.done():
                        try:
                            await asyncio.wait([task])
                        except asyncio.CancelledError:
                            continue
                    if not task.cancelled():
                        task.exception()  # consume a cooperative refusal


def register(mcp, api):
    @mcp.tool(meta={"ui":{"visibility":["app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline_source(scene_id: Slug, revision: Revision, project: Slug = "default") -> dict:
        """Carrega uma revisão fixa com as poses salvas para a prévia da montagem."""
        from scene_continuity import viewer_spec
        path = api.revision_path(project, scene_id, revision)
        raw = saved_format(api.read_json(path/"scene.json"))
        return api.panel_payload({"scene": viewer_spec(api, path, raw)})

    meta = {"ui":{"visibility":["model","app"]}}
    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline(project: Slug = "default") -> dict:
        """Lista cortes, câmeras, revisões fixas e mudanças de origem na montagem do projeto."""
        rows = _chain(api,project)
        if rows:
            return _view(api,project,rows[-1])
        version, clips, audio = _legacy_edit(api,project)
        if audio is not None:
            sound.capture(api, project, audio.get("id"), audio)
        result = plan(api, project, version, clips, audio)
        if identity := _identity(api,project):
            result["history_id"] = identity
        return result

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline_version(project: Slug, version: SavedVersion) -> dict:
        """Reabre por número uma versão local do histórico aditivo. Confere a cadeia desde 1,
        os cortes fixos e o áudio. O campo history identifica versão e hashes encadeados. Em históricos
        antigos sem history.id, somente leitura, não há confirmação externa da ponta nem selo da origem."""
        if not api.take_plan.capabilities(mcp)["read_timeline"]:
            raise api.Refusal("Leitura de montagem indisponível.")
        rows = _chain(api,project)
        if version > len(rows):
            raise api.Refusal("Versão de histórico ausente.")
        return _view(api,project,rows[version-1])

    binding = _disposable(api)
    if binding:
        @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False,
                                              idempotentHint=False, openWorldHint=False))
        def append_low_poly_timeline_version(project: Slug, expected_version: Version, clips: NonEmptyClips,
                                             audio_id: sound.AudioId | None = None) -> dict:
            """Grava localmente uma nova versão de montagem em projeto descartável habilitado.
            Requer autorização de escrita. Não apaga nem substitui versões. Releia get_low_poly_timeline
            e use a versão atual em expected_version (0 antes do primeiro acréscimo). Envie lista completa
            não vazia com scene_id, revision, first e last inclusivos por trecho. Use camera_id nomeada
            ou primary=true para a principal. Omita ambos para a ativa. transition de entrada cut (0),
            dissolve, black ou white com transition_frames de sobreposição. Preserve um quadro puro.
            audio_id vincula o WAV importado a partir de Q1. Uma vez vinculado, permanece em todas
            as versões seguintes. Em conflito ou dúvida releia a ponta. Se faltar confirmação, só o
            reenvio autorizado da mesma lista e versão pode concluí-la. Confira get_low_poly_timeline_version
            por número antes de agir. A exportação usa a versão mais recente."""
            if not api.take_plan.capabilities(mcp).get("timeline_append"):
                raise api.Refusal("Acréscimo de montagem indisponível.")
            return _append(api,binding,project,expected_version,clips,audio_id)

    for name in [_HISTORY_GET] + ([_APPEND] if binding else []):
        tool = mcp._tool_manager.get_tool(name)
        tool.fn_metadata.arg_model.model_config.update(extra="forbid")
        tool.fn_metadata.arg_model.model_rebuild(force=True)
        tool.parameters["additionalProperties"] = False

    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline_audio_info(project: Slug, audio_id: sound.AudioId) -> dict:
        """Verifica o WAV importado pelo ID no projeto, mesmo antes de salvar a montagem.
        Retorna duração e picos absolutos PCM16 [esquerda, direita] por bloco de 50 ms a partir
        da amostra zero. O último bloco pode ser parcial. Não lê a montagem nem devolve mídia."""
        if not api.take_plan.capabilities(mcp)["timeline_audio"]["info"]:
            raise api.Refusal("Consulta de áudio indisponível nesta conexão.")
        audio, _, pcm = sound.capture(api, project, audio_id)
        count = sound.RATE // 20
        peaks = []
        for offset in range(0, len(pcm), 4 * count):
            block = struct.unpack_from(f"<{min(2*count, (len(pcm)-offset)//2)}h", pcm, offset)
            peaks.append([max(map(abs, block[channel::2])) for channel in (0, 1)])
        return dict(project=project, audio=audio, duration_s=audio["samples"]/sound.RATE,
                    block_samples=count, peaks_pcm16=peaks)

    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline_delivery(project: Slug, index_sha256: IndexHash) -> dict:
        """Reabre uma exportação local pelo index_sha256 do recibo, inclusive de versão anterior.
        Confere índice, arquivos, revisões e WAV no projeto. Retorna formato, cortes, origens e hashes
        do filme e das guias quando presentes. Para rever o filme no cliente local, use
        review_low_poly_timeline com o mesmo recibo se cinema.review_timeline estiver ativo."""
        if not api.take_plan.capabilities(mcp)["read_delivery"]:
            raise api.Refusal("Consulta de entrega indisponível nesta conexão.")
        return reopen_delivery(api, project, index_sha256)

    import timeline_review
    timeline_review.register(mcp, api)
    for name in ("get_low_poly_timeline_delivery", "get_low_poly_timeline_audio_info", "review_low_poly_timeline"):
        tool = mcp._tool_manager.get_tool(name)
        tool.fn_metadata.arg_model.model_config.update(extra="forbid", hide_input_in_errors=True)
        tool.fn_metadata.arg_model.model_rebuild(force=True)
        tool.parameters["additionalProperties"] = False

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False,
                                          idempotentHint=True, openWorldHint=False))
    def import_low_poly_timeline_audio(data_base64: str, sha256: sound.AudioId, project: Slug = "default") -> dict:
        """Importe somente WAV local autorizado, PCM16 estéreo 48 kHz até 16 MiB, por cliente local.
        Envie bytes em base64 e SHA-256 sem transcrever mídia no chat. Não muda a montagem.
        Passe o id devolvido como audio_id ao salvar os cortes."""
        if not api.take_plan.capabilities(mcp)["timeline_audio"]["import"]:
            raise api.Refusal("Importação de áudio indisponível nesta conexão.")
        return sound.ingest(api, project, data_base64, sha256)

    @mcp.tool(meta={"ui":{"visibility":["app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    @api.planning_reads()
    def get_low_poly_timeline_audio(expected_version: Version, project: Slug = "default") -> dict:
        """Lê apenas o WAV da versão solicitada para o monitor da montagem."""
        if not api.take_plan.capabilities(mcp)["timeline_audio"]["preview"]:
            raise api.Refusal("Prévia de áudio indisponível nesta conexão.")
        version, _, audio = read_edit(api, project)
        if version != expected_version or audio is None:
            raise api.Refusal("Confira a versão e o áudio da montagem.")
        _, data, _ = sound.capture(api, project, audio.get("id"), audio)
        return dict(project=project, version=version, audio=audio, data_base64=base64.b64encode(data).decode())

    @mcp.tool(meta=meta, annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    def save_low_poly_timeline(clips: Clips, expected_version: Version, project: Slug = "default",
                               audio_id: sound.AudioId | None = None,
                               remove_audio: Annotated[bool, Field(strict=True)] = False) -> dict:
        """Substitui a montagem. Envie scene_id, revision, first e last inclusivos do vídeo por trecho.
        camera_id escolhe uma câmera nomeada, primary=true a principal. Omitir ambos mantém a ativa.
        transition na entrada do trecho: cut (0), dissolve, black ou white. transition_frames
        sobrepõe os trechos e reduz o total. Preserve um quadro puro por trecho.
        Lista vazia limpa a montagem somente por solicitação explícita. Releia a versão e a lista
        completa antes de gravar. Se perder a resposta, releia e compare todos os campos de cada
        trecho e audio. Omita audio_id para preservar a faixa global, inclusive em roll_cut.
        Para trocar informe o id importado. Só remove_audio=true a desvincula.
        A faixa inicia na amostra zero em Q1 e deve cobrir toda a montagem.
        Em conflito reconcilie só os cortes. Confira coverage_pending na vista exibida."""
        if not api.take_plan.capabilities(mcp)["timeline_replace"]:
            raise api.Refusal(api.take_plan.LIMIT)
        return save(api, project, expected_version, clips, audio_id=audio_id, remove_audio=remove_audio)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
    async def export_low_poly_timeline(ctx: Context, expected_version: Version, project: Slug = "default",
                                       mode: RenderMode = "color") -> dict:
        """Renderiza a montagem salva em MP4 local com transições e áudio vinculado.
        color usa a aparência salva. clay aplica o passe de materiais sem alterar as revisões.
        Após interrupção releia a versão e repita a exportação para reutilizar os quadros íntegros.
        Confira o recibo em get_low_poly_timeline_delivery com project e index_sha256."""
        return await _run_export(mcp,api,ctx,project,expected_version,mode=mode)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
    async def export_low_poly_timeline_guides(ctx: Context, expected_version: Version, project: Slug = "default",
            depth: bool = False, masks: bool = False,
            model: Literal["happywan","seedance-2.5","magi-2"] = "happywan",
            look: str = "Rebuild the setting with natural materials and consistent cinematic lighting.",
            mode: RenderMode = "clay") -> dict:
        """Exporta o filme contínuo com áudio vinculado e guias locais mudas por plano em clay ou color.
        Preserva a revisão. Escreva look em inglês para os prompts.
        depth e masks incluem PNGs por plano, sem mistura. Não envia mídia nem consome créditos.
        Use a versão de get_low_poly_timeline. Reabra por project e index_sha256 em get_low_poly_timeline_delivery."""
        if not look.strip():
            raise api.Refusal("Descreva a direção visual em inglês.")
        return await _run_export(mcp,api,ctx,project,expected_version,dict(model=model,look=look),
                                 mode=mode,depth=depth,masks=masks)
