"""Local, manual review. Notes never execute commands or alter a revision."""
import base64
import hashlib
import io
import json
import os
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator

import cinematic_timeline as timeline
import scene_catalog
from scene_spec import Revision, Slug
from take_commit import principal

Id = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Coord = Annotated[float, Field(ge=0, le=1, strict=True)]
Label = Annotated[str, Field(max_length=80)]
State = Literal["open", "working", "resolved"]
FILE = ".review-notes.json"
PAGE = 20


class Data(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class Region(Data):
    x: Coord
    y: Coord
    x2: Coord | None = None
    y2: Coord | None = None

    @model_validator(mode="after")
    def ordered(self):
        if (self.x2 is None) != (self.y2 is None) or (
            self.x2 is not None and not (self.x < self.x2 and self.y < self.y2)
        ):
            raise ValueError("Marque uma área com largura e altura positivas.")
        return self


class Anchor(Data):
    scene_id: Slug
    revision: Revision
    camera: Slug | None = None
    first: timeline.Frame
    frame: timeline.Frame
    last: timeline.Frame
    timeline_version: timeline.Version | None = None
    clip: Annotated[int, Field(ge=0, le=99, strict=True)] | None = None
    region: Region | None = None

    @model_validator(mode="after")
    def valid(self):
        if not self.first <= self.frame <= self.last:
            raise ValueError("Inclua o quadro marcado no intervalo.")
        if (self.timeline_version is None) != (self.clip is None):
            raise ValueError("Informe trecho e versão juntos.")
        return self


class NewNote(Data):
    anchor: Anchor
    text: Annotated[str, Field(min_length=1, max_length=1200)]
    preserve: Annotated[str, Field(max_length=500)] = ""
    assignee: Label = ""
    thumbnail: Annotated[str, Field(max_length=96000)]


class Change(Data):
    note_id: Id
    status: State
    assignee: Label = ""


def _hash(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _image(encoded):
    try:
        with Image.open(io.BytesIO(base64.b64decode(encoded, validate=True)), formats=["JPEG"]) as img:
            if max(img.size) > 384:
                raise ValueError
            output = io.BytesIO()
            img.convert("RGB").save(output, "JPEG", quality=78)
            return output.getvalue()
    except (ValueError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("Miniatura inválida. Use JPEG de até 384 px.") from exc


def _origin(api, project, a):
    path = api.revision_path(project, a.scene_id, a.revision)
    scene = timeline.saved_format(api.read_json(path / "scene.json"))
    anim = scene["animation"]
    result = {"fps": anim["fps"], "size": [scene["width"], scene["height"]],
              "source_first": a.first, "source_last": a.last, "source_frame": a.frame}
    # Keep the displayed source clock. The actual pose may depend on multiple tracks.
    if a.timeline_version is None:
        if a.last > anim["frames"] or a.camera != scene.get("active_camera"):
            raise api.Refusal("Confira o intervalo e a câmera da revisão.")
    else:
        version, clips = timeline.read(api, project)
        if version != a.timeline_version:
            raise api.Refusal("A montagem mudou. Reabra a montagem e confira a marca.")
        edit = timeline.plan(api, project, version, clips)
        layer = next((x for x in timeline.frame_sources(edit, a.frame) if x["index"] == a.clip), None)
        if not layer or (layer["scene_id"], layer["revision"], layer["camera"]) != (a.scene_id, a.revision, a.camera):
            raise api.Refusal("A camada não corresponde à montagem exibida.")
        clip = edit["clips"][a.clip]
        if not clip["start_frame"] <= a.first <= a.last <= clip["end_frame"]:
            raise api.Refusal("Mantenha o intervalo no trecho selecionado.")
        offset = clip["first"] - clip["start_frame"]
        result.update(source_first=a.first+offset, source_last=a.last+offset, source_frame=layer["frame"],
                      layers=timeline.frame_sources(edit, a.frame),
                      occurrence={k:clip[k] for k in ("first","last","start_frame","end_frame","transition","transition_frames")})
    rev = anim.get("editorial_reverse") if a.timeline_version is not None else None
    q = result["source_frame"]
    result["authored_frame"] = rev["start_frame"]+rev["end_frame"]-q if rev and rev["start_frame"] <= q <= rev["end_frame"] else q
    result["signature"] = _hash([a.revision, a.camera, scene, result])
    return result


def _atomic(path, payload):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".review-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(payload)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _read(api, project):
    path = api.workspace_path(project, FILE)
    if not path.exists():
        return dict(format=1, version=0, notes={}, operations={})
    try:
        data = json.loads(path.read_bytes())
        notes, operations = data["notes"], data["operations"]
        if (data["format"] != 1 or type(data["version"]) is not int
                or not isinstance(notes, dict) or not isinstance(operations, dict)
                or len(operations) != data["version"]):
            raise ValueError
        # Every operation must have its corresponding history event. In particular,
        # never acknowledge a retry for a note that went missing on disk.
        counts = Counter(op["id"] for op in operations.values())
        if counts.keys() != notes.keys():
            raise ValueError
        for nid, row in notes.items():
            if (row["id"] != nid or operations[nid]["id"] != nid
                    or not isinstance(row["history"], list) or counts[nid] != len(row["history"])
                    or any(row[k] != row["history"][-1][k] for k in ("status", "author", "at", "assignee"))):
                raise ValueError
            Anchor.model_validate(row["anchor"])
        return data
    except (ValueError, KeyError, TypeError, OSError, IndexError) as exc:
        raise api.Refusal("A fila está ilegível. Preserve o arquivo e restaure uma cópia.") from exc


def _list(api, project, status=None, offset=0, note_id=None):
    data = _read(api, project)
    rows = list(reversed(data["notes"].values()))
    if status:
        rows = [r for r in rows if r["status"] == status]
    if note_id:
        if note_id not in data["notes"]:
            raise api.Refusal("Nota não encontrada.")
        rows = [data["notes"][note_id]]
    items = []
    for r in rows[offset:offset+PAGE]:
        row = {k:v for k,v in r.items() if k != "history"}
        if note_id:
            row["history"] = r["history"]
            # Never derive a file name from saved note content.
            path = api.workspace_path(project, ".review-images", note_id+".jpg")
            if path.exists():
                raw = path.read_bytes()
                if hashlib.sha256(raw).hexdigest() == row["image_hash"]:
                    row["thumbnail"] = base64.b64encode(raw).decode()
        items.append(row)
    return dict(project=project,version=data["version"],total=len(rows),items=items)


def _save(api, project, expected_version, operation_id, action):
    folder = api.workspace_path(project)
    if not folder.is_dir():
        raise api.Refusal("Abra primeiro o projeto.")
    actor = _hash(principal.get() or f"stdio:{os.geteuid()}")[:16]
    payload = _hash([actor, action.model_dump()])
    with scene_catalog._locked(folder):
        data = _read(api, project)
        if op := data["operations"].get(operation_id):
            if op["payload"] != payload:
                raise api.Refusal("Identificador já utilizado com outros dados.")
            return dict(note_id=op["id"],version=data["version"],replayed=True)
        if data["version"] != expected_version:
            raise api.Refusal("A fila mudou. Atualize e confira as alterações.")
        if isinstance(action, NewNote):
            note_id = operation_id
            try:
                origin = _origin(api, project, action.anchor)
            except api.Refusal:
                raise
            except (ValueError, KeyError, OSError) as exc:
                raise api.Refusal("Confira a revisão, a câmera e o quadro de origem.") from exc
            try:
                raw = _image(action.thumbnail)
            except ValueError as exc:
                raise api.Refusal(str(exc)) from exc
            target = api.workspace_path(project, ".review-images", note_id+".jpg")
            target.parent.mkdir(exist_ok=True)
            _atomic(target, raw)
            row = dict(id=note_id,origin=origin,anchor=action.anchor.model_dump(),text=action.text,
                       preserve=action.preserve,image_hash=hashlib.sha256(raw).hexdigest(),history=[])
            data["notes"][note_id] = row
            status = "open"
        else:
            note_id, status = action.note_id, action.status
            if note_id not in data["notes"]:
                raise api.Refusal("Nota não encontrada.")
            row = data["notes"][note_id]
        event = dict(status=status,assignee=action.assignee,author=actor,at=datetime.now(timezone.utc).isoformat())
        row.update(event)
        row["history"].append(event)
        data["version"] += 1
        data["operations"][operation_id] = dict(payload=payload,id=note_id)
        _atomic(api.workspace_path(project, FILE), json.dumps(data, ensure_ascii=False).encode())
        return dict(note_id=note_id,version=data["version"],replayed=False)


def register(mcp, api):
    ui = {"ui":{"visibility":["app"]}}

    @mcp.tool(meta=ui, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
    def list_low_poly_review_notes(project: Slug, status: State | None = None, offset: timeline.Version = 0,
                                   note_id: Id | None = None) -> dict:
        """Consulta a fila manual ou abre uma nota do projeto com sua miniatura."""
        return _list(api, project, status, offset, note_id)

    @mcp.tool(meta=ui, annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False,
                                                   idempotentHint=True, openWorldHint=False))
    def save_low_poly_review_note(project: Slug, expected_version: timeline.Version, operation_id: Id,
                                  action: NewNote | Change) -> dict:
        """Registra uma nota ou mudança de estado. Não aplica tomadas nem envia mensagens."""
        return _save(api, project, expected_version, operation_id, action)
