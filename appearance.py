"""Appearance choices preserve authored colors and pause only unresolved insertions."""

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import tempfile
from uuid import uuid4

from pydantic import TypeAdapter

from scene_spec import AppearanceMode, InsertionAppearance, SceneSpec, Slug


def appearance_summary(scene: SceneSpec) -> dict:
    return {
        "scene_mode": scene.appearance,
        "future_items": scene.insertion_appearance,
        "objects": [{"id": obj.id, "kind": obj.kind, "appearance": obj.appearance,
                     "effective_appearance": obj.appearance or scene.appearance} for obj in scene.objects],
    }


def insertion_mode(item, preference):
    return item.appearance or (None if preference == "ask" else preference)


def prepare_insertions(scene: SceneSpec, previous_ids: set[str]) -> tuple[SceneSpec, list[str]]:
    scene = scene.model_copy(deep=True)
    new_ids = [obj.id for obj in scene.objects if obj.id not in previous_ids]
    for obj in scene.objects:
        if obj.id in previous_ids:
            continue
        if obj.appearance is None and (mode := insertion_mode(obj, scene.insertion_appearance)):
            obj.appearance = mode
    return scene, new_ids


def change_appearance(scene: SceneSpec, *, scene_mode=None, object_modes=None, future_items=None, all_mode=None) -> SceneSpec:
    scene = scene.model_copy(deep=True)
    modes = object_modes or {}
    objects = {obj.id: obj for obj in scene.objects}
    for object_id, mode in modes.items():
        TypeAdapter(Slug).validate_python(object_id)
        if object_id not in objects:
            raise ValueError(f"Objeto inexistente: {object_id}.")
        if mode is not None:
            TypeAdapter(AppearanceMode).validate_python(mode)
    if scene_mode is not None:
        scene.appearance = TypeAdapter(AppearanceMode).validate_python(scene_mode)
    if future_items is not None:
        scene.insertion_appearance = TypeAdapter(InsertionAppearance).validate_python(future_items)
    if all_mode is not None:
        all_mode = TypeAdapter(AppearanceMode).validate_python(all_mode)
        if modes or (scene_mode is not None and scene_mode != all_mode) or (future_items is not None and future_items != all_mode):
            raise ValueError("Use Tudo Clay ou Tudo Color sem escolhas individuais conflitantes.")
        scene.appearance = scene.insertion_appearance = all_mode
        for obj in scene.objects:
            obj.appearance = None
    else:
        for object_id, mode in modes.items():
            objects[object_id].appearance = mode
    return scene


def pending_summary(record: dict) -> dict:
    scene = SceneSpec.model_validate(record["scene"])
    new_ids = set(record["new_ids"])
    objects = [{"id": obj.id, "kind": obj.kind, "appearance": obj.appearance}
               for obj in scene.objects if obj.id in new_ids]
    unresolved = [obj["id"] for obj in objects if obj["appearance"] is None] if scene.insertion_appearance == "ask" else []
    first = unresolved[0] if unresolved else None
    question = (f"O elemento {first} fica em Clay ou Color? Você também pode escolher Tudo Clay ou Tudo Color daqui para frente."
                if first else "As escolhas de aparência estão prontas para publicar.")
    return {"request_id": record["request_id"], "scene_id": record["scene_id"],
            "base_revision": record.get("base_revision"), "objects": objects,
            "unresolved": unresolved, "question": question}


class AppearanceDrafts:
    """Directory locks coordinate separate MCP processes without exposing draft geometry."""

    def __init__(self, folder: Path):
        self.folder = folder

    def path(self, request_id: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{32}", request_id):
            raise ValueError("Pedido de aparência inválido.")
        path = self.folder / (request_id + ".json")
        if path != path.resolve():
            raise ValueError("O pedido de aparência contém um vínculo simbólico.")
        return path

    @contextmanager
    def locked(self):
        lock = os.open(self.folder, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield
        finally:
            os.close(lock)

    def read(self, request_id: str) -> dict:
        path = self.path(request_id)
        if not path.is_file():
            raise ValueError("Pedido de aparência não encontrado neste projeto.")
        record = json.loads(path.read_text(encoding="utf-8"))
        if record.get("request_id") != request_id:
            raise ValueError("O pedido de aparência salvo é inválido.")
        return record

    def write(self, record: dict) -> None:
        target = self.path(record["request_id"])
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".choice-", dir=self.folder, delete=False) as staged:
            temporary = Path(staged.name)
            try:
                json.dump(record, staged, ensure_ascii=False, separators=(",", ":"))
                staged.flush()
                os.fsync(staged.fileno())
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)

    def create(self, scene: SceneSpec, new_ids: list[str], scene_id: str, base_revision: str | None,
               direction: dict | None, capture_preview: bool = False) -> dict:
        record = {"request_id": uuid4().hex, "scene_id": scene_id, "base_revision": base_revision,
                  "created_at": datetime.now(timezone.utc).isoformat(), "new_ids": new_ids,
                  "scene": scene.model_dump(mode="json"), "direction": direction,
                  "capture_preview": capture_preview, "status": "pending"}
        with self.locked():
            self.write(record)
        return record

    def pending(self, scene_id: str | None = None) -> list[dict]:
        if not self.folder.is_dir():
            return []
        entries = []
        for path in self.folder.glob("*.json"):
            if path.is_symlink() or not re.fullmatch(r"[0-9a-f]{32}", path.stem):
                continue
            record = self.read(path.stem)
            if record.get("status") == "pending" and (scene_id is None or record["scene_id"] == scene_id):
                entries.append((record["created_at"], pending_summary(record)))
        return [entry for _, entry in sorted(entries, key=lambda item: item[0])]
