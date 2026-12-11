"""Per-scene library of up to ten named trajectories the director can save, rehearse and go back to.

An entry stores the scene route of one target exactly (keyframe frames, anchors, Bézier handles and modes, camera
look), or ``None`` when the target had no drawn route and moved only by its authored keyframes. Restoring an entry
republishes that same object (or removes the route), so going back never re-times or flattens a movement.
"""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import tempfile
from typing import Annotated
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from scene_spec import GroundPath, PathTarget

LIMIT = 10
FILE = "trajectories.json"

EntryId = Annotated[str, Field(pattern=r"^[0-9a-f]{12}$")]
EntryName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class SavedClock(BaseModel):
    model_config = ConfigDict(extra="forbid")
    frames: int
    fps: int
    speed_windows: list[dict] = Field(default_factory=list)


class TrajectoryEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: EntryId
    name: EntryName
    target: PathTarget  # editor form: camera, camera:<id> or object:<id>
    path: GroundPath | None  # None: no drawn route, the authored keyframes move the target
    clock: SavedClock
    created_at: str
    updated_at: str


class TrajectoryLibrary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = 0
    entries: list[TrajectoryEntry] = Field(default_factory=list, max_length=LIMIT)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@contextmanager
def _locked(folder: Path):
    handle = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield
    finally:
        os.close(handle)


class TrajectoryStore:
    def __init__(self, scene_folder: Path):
        self.folder = scene_folder
        self.path = scene_folder / FILE

    def read(self) -> TrajectoryLibrary:
        if self.path.is_symlink() or not self.path.is_file():
            return TrajectoryLibrary()
        return TrajectoryLibrary.model_validate(json.loads(self.path.read_text(encoding="utf-8")))

    def _write(self, library: TrajectoryLibrary) -> None:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=self.folder, prefix=".trajectories-", delete=False) as staged:
            temporary = Path(staged.name)
            try:
                json.dump(library.model_dump(mode="json"), staged, ensure_ascii=False, indent=2)
                staged.write("\n")
                staged.flush()
                os.fsync(staged.fileno())
            except BaseException:
                temporary.unlink(missing_ok=True)
                raise
        os.replace(temporary, self.path)

    def _change(self, base_version: int | None, change) -> TrajectoryLibrary:
        if not self.folder.is_dir():
            raise ValueError("Cena não encontrada neste projeto.")
        with _locked(self.folder):
            library = self.read()
            if base_version is not None and base_version != library.version:
                raise ValueError("Os trajetos salvos mudaram em outro lugar. Confira a lista atual e tente de novo.")
            result = change(library)
            library.version += 1
            self._write(library)
            return result if result is not None else library

    def save(self, *, name: str, target: str, path: GroundPath | None, clock: dict, base_version: int | None = None,
             replace_id: str | None = None) -> tuple[TrajectoryLibrary, TrajectoryEntry]:
        stamp = _now()
        # A deep, independent copy: later edits of the scene or of another entry never reach this one.
        stored = GroundPath.model_validate(path.model_dump(mode="json")) if path is not None else None
        holder = {}

        def change(library: TrajectoryLibrary):
            if replace_id is not None:
                index = next((i for i, entry in enumerate(library.entries) if entry.id == replace_id), None)
                if index is None:
                    raise ValueError("O trajeto escolhido para substituir não existe mais. Confira a lista.")
                old = library.entries[index]
                entry = TrajectoryEntry(id=old.id, name=name, target=target, path=stored, clock=clock,
                                        created_at=old.created_at, updated_at=stamp)
                library.entries[index] = entry
            else:
                if len(library.entries) >= LIMIT:
                    names = ", ".join(f"“{entry.name}”" for entry in library.entries)
                    raise ValueError(f"A cena já tem {LIMIT} trajetos salvos ({names}). Escolha um para substituir "
                                     "(replace_id) ou remova um antes de salvar. Nada foi sobrescrito.")
                entry = TrajectoryEntry(id=uuid4().hex[:12], name=name, target=target, path=stored, clock=clock,
                                        created_at=stamp, updated_at=stamp)
                library.entries.append(entry)
            holder["entry"] = entry
        library = self._change(base_version, change)
        return library, holder["entry"]

    def remove(self, entry_id: str, base_version: int | None = None) -> TrajectoryLibrary:
        def change(library: TrajectoryLibrary):
            if not any(entry.id == entry_id for entry in library.entries):
                raise ValueError("Trajeto salvo não encontrado nesta cena.")
            library.entries = [entry for entry in library.entries if entry.id != entry_id]
        return self._change(base_version, change)

    def get(self, entry_id: str) -> TrajectoryEntry:
        _, entry = self.get_with_version(entry_id)
        return entry

    def get_with_version(self, entry_id: str) -> tuple[int, TrajectoryEntry]:
        library = self.read()
        entry = next((entry for entry in library.entries if entry.id == entry_id), None)
        if entry is None:
            raise ValueError("Trajeto salvo não encontrado nesta cena.")
        return library.version, entry
