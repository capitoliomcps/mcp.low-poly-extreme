"""SQLite history of scene revisions.

One database (``history.sqlite3``) under ``root``, plus an ``objects/`` folder for large files.

* The head of a scene moves only inside a ``BEGIN IMMEDIATE`` transaction that compares it with the head the caller
  saw (compare-and-swap), so concurrent hosts can never overwrite each other's revision.
* Content is stored once per distinct sha256. Files up to ``INLINE_LIMIT`` bytes live compressed inside the database
  (no file at all); larger ones live in ``objects/aa/<sha256>``. The hash is of the original bytes in both cases.
* A legacy ``scene.html`` is stored as head | data | tail when its markers are found, so the large shared bundle
  (tail) is kept once; the parts concatenate to exactly the original bytes, otherwise the file is stored whole.
* A revision can be rebuilt as a folder in the legacy layout (``materialize``) and checked (``verify``).
* ``import_tree`` migrates the legacy ``<workspace>/<project>/<scene>/revisions/<rev>/`` tree without touching it.

Core files of a revision never change after ``commit``. Artifacts produced later (video, depth, previews) are
added with ``attach`` and are the only files that may be replaced.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
import time
import zlib
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Literal, Mapping

SCHEMA_VERSION = 1
INLINE_LIMIT = 256 * 1024  # bytes of original content; larger files go to objects/
SLUG = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")  # mirrors scene_spec.Slug
REVISION = re.compile(r"^[0-9a-f]{12}$")  # mirrors scene_spec.Revision
# Legacy folders that are filled in after a revision is published (or can be regenerated), plus the exported prompt.
LEGACY_DERIVED_PREFIXES = ("video/", "depth/", "preview/", "choreography-check/", "prompt.txt")
CHUNK = 1 << 20
MAX_SPLIT = 64 * 1024 * 1024  # an .html larger than this is stored whole (it is read into memory to be split)
MIN_SPLIT = 64 * 1024  # smaller ones are not worth splitting
# server/build-preview.mjs page layout: head (static) + data (scene spec, vehicles) + tail (the bundled engine).
DATA_MARKER = b'<script id="scene-spec"'
VEHICLES_MARKER = b"window.lowPolyLocalVehicles="


class _Any:
    def __repr__(self) -> str:
        return "ANY"


ANY = _Any()  # expected_head=ANY skips the compare; expected_head=None means "the scene has no revision yet"


class RevisionStoreError(Exception):
    pass


class StaleHead(RevisionStoreError):
    def __init__(self, project: str, scene_id: str, expected: str | None, current: str | None):
        super().__init__(f"{project}/{scene_id}: head is {current!r}, expected {expected!r}")
        self.project, self.scene_id, self.expected_head, self.current_head = project, scene_id, expected, current


class RevisionExists(RevisionStoreError):
    pass


class UnknownRevision(RevisionStoreError, LookupError):
    pass


class ImmutableRevision(RevisionStoreError):
    pass


class CorruptRevision(RevisionStoreError):
    pass


@dataclass(frozen=True)
class FileEntry:
    path: str
    sha256: str
    size: int
    kind: str  # "core" or "derived"


@dataclass(frozen=True)
class RevisionRecord:
    project: str
    scene_id: str
    revision: str
    seq: int  # insertion order, monotonic per scene
    parent_revision: str | None
    created_at: str
    metadata: dict
    manifest_sha256: str  # over the core files only: the identity of the revision's content
    files: dict[str, FileEntry]
    source_mtime_ns: int | None = None  # mtime of the legacy revision.json when imported; None for native commits


@dataclass
class VerifyReport:
    ok: bool = True
    integrity: str = "ok"
    head_ok: bool = True
    missing: list[str] = field(default_factory=list)  # "<scene>/<revision>:<path>" whose content is gone
    corrupt: list[str] = field(default_factory=list)  # content present but size or hash differs
    manifest_mismatch: list[str] = field(default_factory=list)  # revisions whose core files no longer add up to the manifest

    def problem(self) -> None:
        self.ok = False


@dataclass
class ImportReport:
    imported: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)  # derived files added or replaced on a known revision
    skipped: list[str] = field(default_factory=list)
    conflicts: list[str] = field(default_factory=list)  # same revision id, different core content: left untouched
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)  # e.g. created_at taken from the file's mtime
    heads: dict[str, str] = field(default_factory=dict)  # "<project>/<scene>" -> head chosen
    divergent_heads: dict[str, dict[str, str]] = field(default_factory=dict)  # legacy-mtime head != created_at head


@dataclass
class GcReport:
    removed_objects: int = 0
    removed_bytes: int = 0
    kept_young: int = 0
    dry_run: bool = True


@dataclass(frozen=True)
class _Blob:
    sha256: str
    size: int
    source: bytes | Path
    codec: str | None = None  # None: content goes to objects/; else it is stored in the database with this codec
    payload: bytes | None = None
    parts: tuple["_Blob", ...] | None = None  # codec "parts": content is the concatenation of these blobs


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _name(value: str, pattern: re.Pattern, label: str) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError(f"{label} inválido: {value!r}")
    return value


def _clean_path(path: str) -> str:
    if (not isinstance(path, str) or not path or len(path) > 1024 or "\x00" in path or "\\" in path
            or path.startswith("/") or any(part in ("", ".", "..") for part in path.split("/"))):
        raise ValueError(f"Caminho de arquivo inválido: {path!r}")
    return path


def _check_tree(paths: set[str]) -> None:
    """A path cannot be a file and a folder at once ('video' and 'video/scene.mp4')."""
    for path in paths:
        parts = path.split("/")
        for end in range(1, len(parts)):
            if "/".join(parts[:end]) in paths:
                raise ValueError(f"Caminho conflita com um arquivo: {path!r}")


def _manifest(items: Mapping[str, tuple[str, int]]) -> str:
    digest = hashlib.sha256()
    for path in sorted(items):
        sha, size = items[path]
        digest.update(f"{path}\0{sha}\0{size}\n".encode())
    return digest.hexdigest()


def _timestamp(value: str) -> float:
    try:
        return datetime.fromisoformat(value).timestamp()
    except ValueError:
        return time.time()


def _is_bytes(value) -> bool:
    return isinstance(value, (bytes, bytearray, memoryview))


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _real_dir(path: Path) -> bool:
    return path.is_dir() and not path.is_symlink() and not path.name.startswith(".")


def _html_cuts(raw: bytes) -> tuple[int, int] | None:
    """Offsets where head | data | tail begin, or None. Cutting bytes cannot change them: the parts rejoin exactly."""
    data = raw.find(DATA_MARKER)
    vehicles = raw.find(VEHICLES_MARKER, data) if data >= 0 else -1
    end = raw.find(b"</script>", vehicles) if vehicles >= 0 else -1
    tail = raw.find(b"<script>", end) if end >= 0 else -1
    return (data, tail) if 0 < data < tail < len(raw) else None


SCHEMA = """
CREATE TABLE IF NOT EXISTS blobs (
    sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at REAL NOT NULL,
    codec TEXT CHECK (codec IN ('raw', 'zlib', 'parts')), data BLOB,
    CHECK ((codec IS NULL) = (data IS NULL)));
CREATE TABLE IF NOT EXISTS blob_parts (
    parent_sha256 TEXT NOT NULL REFERENCES blobs (sha256) ON DELETE CASCADE, idx INTEGER NOT NULL,
    part_sha256 TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (parent_sha256, idx));
CREATE INDEX IF NOT EXISTS parts_by_blob ON blob_parts (part_sha256);
CREATE TABLE IF NOT EXISTS scenes (
    project TEXT NOT NULL, scene_id TEXT NOT NULL, head_revision TEXT, head_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project, scene_id));
CREATE TABLE IF NOT EXISTS revisions (
    project TEXT NOT NULL, scene_id TEXT NOT NULL, revision TEXT NOT NULL, seq INTEGER NOT NULL,
    parent_revision TEXT, created_at TEXT NOT NULL, metadata TEXT NOT NULL, manifest_sha256 TEXT NOT NULL,
    source_mtime_ns INTEGER,
    PRIMARY KEY (project, scene_id, revision), UNIQUE (project, scene_id, seq),
    FOREIGN KEY (project, scene_id) REFERENCES scenes (project, scene_id));
CREATE TABLE IF NOT EXISTS files (
    project TEXT NOT NULL, scene_id TEXT NOT NULL, revision TEXT NOT NULL, path TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs (sha256), size INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('core', 'derived')),
    PRIMARY KEY (project, scene_id, revision, path),
    FOREIGN KEY (project, scene_id, revision) REFERENCES revisions (project, scene_id, revision) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS files_by_blob ON files (sha256)
"""


class RevisionStore:
    def __init__(self, root: Path | str, *, inline_limit: int = INLINE_LIMIT):
        self.root = Path(root).expanduser().resolve()
        self.db_path = self.root / "history.sqlite3"
        self.objects = self.root / "objects"
        self.inline_limit = inline_limit
        self.objects.mkdir(parents=True, exist_ok=True)
        con = self._connect()
        try:
            con.execute("PRAGMA journal_mode=WAL")  # persistent; readers never block the writer
            con.execute("BEGIN IMMEDIATE")
            if con.execute("PRAGMA user_version").fetchone()[0] > SCHEMA_VERSION:
                raise RevisionStoreError("Histórico criado por uma versão mais nova do módulo.")
            for statement in SCHEMA.split(";"):
                con.execute(statement)
            con.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            con.execute("COMMIT")
        except BaseException:
            if con.in_transaction:
                con.execute("ROLLBACK")
            raise
        finally:
            con.close()

    # ---------------------------------------------------------------- plumbing
    def _connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.db_path, timeout=30, isolation_level=None)  # autocommit; we issue BEGIN ourselves
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA foreign_keys=ON")
        con.execute("PRAGMA synchronous=FULL")
        return con

    @contextmanager
    def _transaction(self, write: bool) -> Iterator[sqlite3.Connection]:
        con = self._connect()
        try:
            con.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield con
            con.execute("COMMIT")
        except BaseException:
            if con.in_transaction:
                con.execute("ROLLBACK")
            raise
        finally:
            con.close()

    def _object(self, sha256: str) -> Path:
        return self.objects / sha256[:2] / sha256[2:]

    def _write_object(self, chunks) -> tuple[str, int]:
        """Stream content into objects/ (once). Safe to repeat and to race: tmp file, fsync, atomic rename."""
        tmp_dir = self.objects / ".tmp"
        tmp_dir.mkdir(exist_ok=True)
        digest, size = hashlib.sha256(), 0
        fd, tmp_name = tempfile.mkstemp(dir=tmp_dir)
        try:
            with os.fdopen(fd, "wb") as out:
                for chunk in chunks:
                    digest.update(chunk)
                    size += len(chunk)
                    out.write(chunk)
                out.flush()
                os.fsync(out.fileno())
            final = self._object(digest.hexdigest())
            if final.is_file() and final.stat().st_size == size:
                os.unlink(tmp_name)
            else:
                final.parent.mkdir(exist_ok=True)
                os.replace(tmp_name, final)
        except BaseException:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise
        return digest.hexdigest(), size

    def _ingest(self, source: bytes | Path, path: str | None = None) -> _Blob:
        """Hash the content and place it: compressed in the database when small, in objects/ when large.

        An ``.html`` page with the build-preview layout is split into head | data | tail first, so the bundle that
        every revision repeats is stored once.
        """
        size = None if _is_bytes(source) else source.stat().st_size
        split = path is not None and path.endswith(".html") and MIN_SPLIT <= (len(source) if size is None else size) <= MAX_SPLIT
        if _is_bytes(source):
            raw = bytes(source)
            source = raw
        elif size <= self.inline_limit or split:
            raw = source.read_bytes()
        else:
            raw = None
        if split and raw is not None and (cuts := _html_cuts(raw)):
            pieces = [raw[start:end] for start, end in zip((0, *cuts), (*cuts, len(raw)))]
            return _Blob(hashlib.sha256(raw).hexdigest(), len(raw), source, "parts",
                         parts=tuple(self._ingest(piece) for piece in pieces))
        if raw is not None and len(raw) <= self.inline_limit:
            packed = zlib.compress(raw, 6)
            codec, payload = ("zlib", packed) if len(packed) < len(raw) else ("raw", raw)
            return _Blob(hashlib.sha256(raw).hexdigest(), len(raw), source, codec, payload)
        if raw is not None:
            sha, size = self._write_object([raw])
        else:
            with open(source, "rb") as handle:
                sha, size = self._write_object(iter(lambda: handle.read(CHUNK), b""))
        return _Blob(sha, size, source)

    def _prepare(self, files: Mapping[str, bytes | Path]) -> dict[str, _Blob]:
        if not files:
            raise ValueError("Uma revisão precisa de pelo menos um arquivo.")
        _check_tree({_clean_path(path) for path in files})
        prepared = {}
        for path, source in files.items():
            if not _is_bytes(source):
                source = Path(source)
                if source.is_symlink() or not source.is_file():
                    raise ValueError(f"Origem inválida para {path!r}: {source}")
            prepared[path] = self._ingest(source, path)
        return prepared

    def _ensure_blobs(self, con: sqlite3.Connection, blobs: Mapping[str, _Blob]) -> None:
        """Inside the write lock: gc cannot run now, so what exists stays. Restore whatever gc removed before we got here."""
        for blob in {b.sha256: b for b in blobs.values()}.values():
            self._ensure_blob(con, blob)

    def _ensure_blob(self, con: sqlite3.Connection, blob: _Blob) -> None:
        row = con.execute("SELECT codec FROM blobs WHERE sha256=?", (blob.sha256,)).fetchone()
        if blob.parts is not None:
            for part in blob.parts:
                self._ensure_blob(con, part)
            if row is None:
                con.execute("INSERT INTO blobs (sha256, size, created_at, codec, data) VALUES (?, ?, ?, 'parts', x'')",
                            (blob.sha256, blob.size, time.time()))
                con.executemany("INSERT INTO blob_parts VALUES (?, ?, ?, ?)",
                                [(blob.sha256, index, part.sha256, part.size) for index, part in enumerate(blob.parts)])
            return
        if blob.codec is not None:
            if row is None:
                con.execute("INSERT INTO blobs (sha256, size, created_at, codec, data) VALUES (?, ?, ?, ?, ?)",
                            (blob.sha256, blob.size, time.time(), blob.codec, blob.payload))
            return
        path = self._object(blob.sha256)
        if not path.is_file() or path.stat().st_size != blob.size:
            self._restore_object(blob)
        if row is None:
            con.execute("INSERT INTO blobs (sha256, size, created_at) VALUES (?, ?, ?)",
                        (blob.sha256, blob.size, time.time()))

    def _restore_object(self, blob: _Blob) -> None:
        raw = blob.source if _is_bytes(blob.source) else None
        if raw is not None:
            sha, _ = self._write_object([raw])
        else:
            with open(blob.source, "rb") as handle:
                sha, _ = self._write_object(iter(lambda: handle.read(CHUNK), b""))
        if sha != blob.sha256:
            raise RevisionStoreError("O arquivo de origem mudou durante a gravação.")

    # ------------------------------------------------------------------ writes
    def commit(self, project: str, scene_id: str, revision: str, files: Mapping[str, bytes | Path], *,
               parent: str | None = None, expected_head: str | None | _Any = ANY,
               metadata: Mapping | None = None, created_at: str | None = None) -> RevisionRecord:
        """Publish a revision and make it the head of the scene, atomically, if the head is still what the caller saw."""
        return self._commit(project, scene_id, revision, files, parent=parent, expected_head=expected_head,
                            metadata=metadata, created_at=created_at, strict_parent=True, move_head=True)

    def _commit(self, project, scene_id, revision, files, *, parent, expected_head, metadata, created_at,
                strict_parent, move_head, derived: Mapping[str, bytes | Path] | None = None,
                source_mtime_ns: int | None = None) -> RevisionRecord:
        _name(project, SLUG, "Projeto"), _name(scene_id, SLUG, "Cena"), _name(revision, REVISION, "Revisão")
        if parent is not None:
            _name(parent, REVISION, "Revisão-pai")
        stamp = created_at or _now()
        blobs = self._prepare(files)
        derived_blobs = self._prepare(derived) if derived else {}
        if set(blobs) & set(derived_blobs):
            raise ValueError("Um caminho não pode ser núcleo e derivado ao mesmo tempo.")
        _check_tree(set(blobs) | set(derived_blobs))
        meta = json.dumps(dict(metadata or {}), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        manifest = _manifest({path: (blob.sha256, blob.size) for path, blob in blobs.items()})
        with self._transaction(write=True) as con:
            row = con.execute("SELECT head_revision, head_seq FROM scenes WHERE project=? AND scene_id=?",
                              (project, scene_id)).fetchone()
            head, seq = (row["head_revision"], row["head_seq"]) if row else (None, 0)
            if expected_head is not ANY and head != expected_head:
                raise StaleHead(project, scene_id, expected_head, head)
            if con.execute("SELECT 1 FROM revisions WHERE project=? AND scene_id=? AND revision=?",
                           (project, scene_id, revision)).fetchone():
                raise RevisionExists(f"{project}/{scene_id}/{revision} já existe.")
            if strict_parent and parent is not None and not con.execute(
                    "SELECT 1 FROM revisions WHERE project=? AND scene_id=? AND revision=?",
                    (project, scene_id, parent)).fetchone():
                raise UnknownRevision(f"Revisão-pai {parent} não existe em {project}/{scene_id}.")
            self._ensure_blobs(con, {**blobs, **derived_blobs})
            con.execute("INSERT OR IGNORE INTO scenes (project, scene_id) VALUES (?, ?)", (project, scene_id))
            seq += 1
            con.execute("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (project, scene_id, revision, seq, parent, stamp, meta, manifest, source_mtime_ns))
            for kind, group in (("core", blobs), ("derived", derived_blobs)):
                con.executemany("INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)",
                                [(project, scene_id, revision, path, blob.sha256, blob.size, kind)
                                 for path, blob in group.items()])
            con.execute("UPDATE scenes SET head_seq=?, head_revision=? WHERE project=? AND scene_id=?",
                        (seq, revision if move_head else head, project, scene_id))
        return self.get(project, scene_id, revision)

    def attach(self, project: str, scene_id: str, revision: str, files: Mapping[str, bytes | Path], *,
               replace: bool = False) -> RevisionRecord:
        """Add artifacts produced after publishing. Core files are immutable; derived ones change only with replace."""
        _name(project, SLUG, "Projeto"), _name(scene_id, SLUG, "Cena"), _name(revision, REVISION, "Revisão")
        blobs = self._prepare(files)
        with self._transaction(write=True) as con:
            if not con.execute("SELECT 1 FROM revisions WHERE project=? AND scene_id=? AND revision=?",
                               (project, scene_id, revision)).fetchone():
                raise UnknownRevision(f"{project}/{scene_id}/{revision} não existe.")
            existing = {row["path"]: row for row in con.execute(
                "SELECT path, sha256, kind FROM files WHERE project=? AND scene_id=? AND revision=?",
                (project, scene_id, revision))}
            _check_tree(set(existing) | set(blobs))
            self._ensure_blobs(con, blobs)
            for path, blob in blobs.items():
                old = existing.get(path)
                if old and old["sha256"] == blob.sha256:
                    continue
                if old and (old["kind"] == "core" or not replace):
                    raise ImmutableRevision(f"{path} já existe em {revision}"
                                            + (" e pertence ao núcleo da revisão." if old["kind"] == "core"
                                               else "; use replace=True para substituir o derivado."))
                if old:  # the replaced content becomes unreferenced now: give readers of the old record a fresh grace period
                    con.execute("UPDATE blobs SET created_at=? WHERE sha256=? OR sha256 IN "
                                "(SELECT part_sha256 FROM blob_parts WHERE parent_sha256=?)",
                                (time.time(), old["sha256"], old["sha256"]))
                con.execute("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?, ?, 'derived')",
                            (project, scene_id, revision, path, blob.sha256, blob.size))
        return self.get(project, scene_id, revision)

    # ------------------------------------------------------------------- reads
    def head(self, project: str, scene_id: str) -> str | None:
        with self._transaction(write=False) as con:
            row = con.execute("SELECT head_revision FROM scenes WHERE project=? AND scene_id=?",
                              (project, scene_id)).fetchone()
        return row["head_revision"] if row else None

    def scenes(self, project: str) -> list[str]:
        with self._transaction(write=False) as con:
            return [row["scene_id"] for row in con.execute(
                "SELECT scene_id FROM scenes WHERE project=? ORDER BY scene_id", (project,))]

    def _records(self, con: sqlite3.Connection, where: str, args: tuple) -> list[RevisionRecord]:
        rows = con.execute(f"SELECT * FROM revisions WHERE {where} ORDER BY created_at, seq", args).fetchall()
        records = []
        for row in rows:
            files = {f["path"]: FileEntry(f["path"], f["sha256"], f["size"], f["kind"]) for f in con.execute(
                "SELECT path, sha256, size, kind FROM files WHERE project=? AND scene_id=? AND revision=? ORDER BY path",
                (row["project"], row["scene_id"], row["revision"]))}
            records.append(RevisionRecord(row["project"], row["scene_id"], row["revision"], row["seq"],
                                          row["parent_revision"], row["created_at"], json.loads(row["metadata"]),
                                          row["manifest_sha256"], files, row["source_mtime_ns"]))
        return records

    def get(self, project: str, scene_id: str, revision: str) -> RevisionRecord:
        with self._transaction(write=False) as con:
            found = self._records(con, "project=? AND scene_id=? AND revision=?", (project, scene_id, revision))
        if not found:
            raise UnknownRevision(f"{project}/{scene_id}/{revision} não existe.")
        return found[0]

    def list(self, project: str, scene_id: str | None = None) -> list[RevisionRecord]:
        """Oldest first (created_at, then insertion order)."""
        with self._transaction(write=False) as con:
            if scene_id is None:
                return self._records(con, "project=?", (project,))
            return self._records(con, "project=? AND scene_id=?", (project, scene_id))

    def lineage(self, project: str, scene_id: str, revision: str) -> list[RevisionRecord]:
        """Root to ``revision`` following parent links; stops quietly at a parent that is not in the store."""
        chain, seen, current = [], set(), revision
        while current and current not in seen:
            seen.add(current)
            try:
                record = self.get(project, scene_id, current)
            except UnknownRevision:
                if not chain:
                    raise
                break
            chain.append(record)
            current = record.parent_revision
        return chain[::-1]

    @staticmethod
    def _decode(row: sqlite3.Row, label: str) -> bytes:
        try:
            return zlib.decompress(row["data"]) if row["codec"] == "zlib" else bytes(row["data"])
        except zlib.error as exc:
            raise CorruptRevision(f"Conteúdo ilegível em {label}.") from exc

    def _content(self, con: sqlite3.Connection, entry: FileEntry) -> bytes | None:
        """Original bytes of a small or split file; None when it is a single large object in objects/ (stream it)."""
        row = con.execute("SELECT codec, data FROM blobs WHERE sha256=?", (entry.sha256,)).fetchone()
        if row is None:
            raise CorruptRevision(f"Conteúdo ausente para {entry.path}.")
        if row["codec"] is None:
            return None
        if row["codec"] != "parts":
            return self._decode(row, entry.path)
        pieces = []
        for part in con.execute("SELECT part_sha256, size FROM blob_parts WHERE parent_sha256=? ORDER BY idx",
                                (entry.sha256,)):
            row = con.execute("SELECT codec, data FROM blobs WHERE sha256=?", (part["part_sha256"],)).fetchone()
            if row is None:
                raise CorruptRevision(f"Parte ausente em {entry.path}.")
            if row["codec"] is not None:
                pieces.append(self._decode(row, entry.path))
                continue
            try:
                pieces.append(self._object(part["part_sha256"]).read_bytes())
            except FileNotFoundError as exc:
                raise CorruptRevision(f"Parte ausente em {entry.path}.") from exc
        return b"".join(pieces)

    def read_file(self, project: str, scene_id: str, revision: str, path: str) -> bytes:
        """Bytes of one file, hash-checked. Retries once if an attach(replace=True) swapped the file meanwhile."""
        for attempt in (1, 2):
            with self._transaction(write=False) as con:
                found = self._records(con, "project=? AND scene_id=? AND revision=?", (project, scene_id, revision))
                if not found:
                    raise UnknownRevision(f"{project}/{scene_id}/{revision} não existe.")
                entry = found[0].files.get(path)
                if entry is None:
                    raise UnknownRevision(f"{path} não existe em {revision}.")
                data = self._content(con, entry)
            if data is None:
                try:
                    data = self._object(entry.sha256).read_bytes()
                except FileNotFoundError:
                    if attempt == 1:
                        continue
                    raise CorruptRevision(f"Objeto ausente para {path}.") from None
            if hashlib.sha256(data).hexdigest() != entry.sha256:
                raise CorruptRevision(f"Conteúdo alterado em {path}.")
            return data
        raise CorruptRevision(f"Objeto ausente para {path}.")  # pragma: no cover

    def materialize(self, project: str, scene_id: str, revision: str, dest: Path | str) -> Path:
        """Rebuild the revision folder in the legacy layout. ``dest`` must not exist; it appears all at once."""
        record = self.get(project, scene_id, revision)
        dest = Path(dest)
        if dest.exists() or dest.is_symlink():
            raise FileExistsError(f"{dest} já existe.")
        dest.parent.mkdir(parents=True, exist_ok=True)
        stamp = record.source_mtime_ns / 1e9 if record.source_mtime_ns else _timestamp(record.created_at)
        stage = Path(tempfile.mkdtemp(prefix=".restoring-", dir=dest.parent))
        try:
            with self._transaction(write=False) as con:  # one snapshot for the whole restore
                for path, entry in record.files.items():
                    target = stage / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    small = self._content(con, entry)
                    digest = hashlib.sha256()
                    if small is not None:
                        digest.update(small)
                        target.write_bytes(small)
                    else:
                        try:
                            with open(self._object(entry.sha256), "rb") as src, open(target, "wb") as out:
                                for chunk in iter(lambda: src.read(CHUNK), b""):
                                    digest.update(chunk)
                                    out.write(chunk)
                        except FileNotFoundError as exc:
                            raise CorruptRevision(f"Objeto ausente para {path}.") from exc
                    if digest.hexdigest() != entry.sha256:
                        raise CorruptRevision(f"Conteúdo alterado em {path}.")
                    os.utime(target, (stamp, stamp))  # legacy latest_revision() orders by mtime: a restore must not look new
            os.rename(stage, dest)
        except BaseException:
            shutil.rmtree(stage, ignore_errors=True)
            raise
        return dest

    # ------------------------------------------------------------ maintenance
    def verify(self, project: str, scene_id: str, revision: str | None = None, *, deep: bool = True) -> VerifyReport:
        report = VerifyReport()
        with self._transaction(write=False) as con:
            report.integrity = con.execute("PRAGMA quick_check").fetchone()[0]
            if report.integrity != "ok":
                report.problem()
            records = self._records(con, "project=? AND scene_id=?" + (" AND revision=?" if revision else ""),
                                    (project, scene_id) + ((revision,) if revision else ()))
            head = con.execute("SELECT head_revision FROM scenes WHERE project=? AND scene_id=?",
                               (project, scene_id)).fetchone()
            known = {row["revision"] for row in con.execute(
                "SELECT revision FROM revisions WHERE project=? AND scene_id=?", (project, scene_id))}
            if revision and not records:
                raise UnknownRevision(f"{project}/{scene_id}/{revision} não existe.")
            if (head and head["head_revision"] not in known) or (known and not (head and head["head_revision"])):
                report.head_ok = False
                report.problem()
            for record in records:
                core = {p: (e.sha256, e.size) for p, e in record.files.items() if e.kind == "core"}
                if _manifest(core) != record.manifest_sha256:
                    report.manifest_mismatch.append(f"{scene_id}/{record.revision}")
                for path, entry in record.files.items():
                    label = f"{scene_id}/{record.revision}:{path}"
                    row = con.execute("SELECT codec FROM blobs WHERE sha256=?", (entry.sha256,)).fetchone()
                    if row is None:
                        report.missing.append(label)
                    elif row["codec"] is None:
                        obj = self._object(entry.sha256)
                        if not obj.is_file():
                            report.missing.append(label)
                        elif obj.stat().st_size != entry.size or (deep and _sha256_file(obj) != entry.sha256):
                            report.corrupt.append(label)
                    else:
                        try:
                            data = self._content(con, entry)
                        except CorruptRevision as exc:
                            (report.missing if "ausente" in str(exc) else report.corrupt).append(label)
                            continue
                        if deep and (len(data) != entry.size or hashlib.sha256(data).hexdigest() != entry.sha256):
                            report.corrupt.append(label)
                        elif not deep and row["codec"] == "parts" and len(data) != entry.size:
                            report.corrupt.append(label)
        if report.missing or report.corrupt or report.manifest_mismatch:
            report.problem()
        return report

    def repair_head(self, project: str, scene_id: str) -> str | None:
        """Point the head at the newest revision (created_at, then insertion order). For a damaged pointer only."""
        with self._transaction(write=True) as con:
            row = con.execute("SELECT revision FROM revisions WHERE project=? AND scene_id=? "
                              "ORDER BY created_at DESC, seq DESC LIMIT 1", (project, scene_id)).fetchone()
            if row:
                con.execute("UPDATE scenes SET head_revision=? WHERE project=? AND scene_id=?",
                            (row["revision"], project, scene_id))
        return row["revision"] if row else None

    def gc(self, *, grace_seconds: float = 3600, dry_run: bool = True) -> GcReport:
        """Delete content no revision references. Dry run unless told otherwise.

        Safe against concurrent commits and reads: it holds the write lock for the whole sweep; a commit that already
        wrote an object but has not yet taken the lock finds it missing and restores it; readers see a snapshot and
        retry once. Content younger than ``grace_seconds`` is kept (objects of an unfinished commit, content that
        a replace has just unreferenced).
        """
        report, cutoff = GcReport(dry_run=dry_run), time.time() - grace_seconds
        with self._transaction(write=True) as con:
            live = {r[0] for r in con.execute("SELECT sha256 FROM files")}
            live |= {r[0] for r in con.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256 IN "
                                               "(SELECT sha256 FROM files)")}
            for row in con.execute("SELECT sha256, size, created_at, codec FROM blobs").fetchall():
                if row["sha256"] in live:
                    continue
                if row["created_at"] > cutoff:
                    report.kept_young += 1
                    continue
                report.removed_objects += 1
                report.removed_bytes += row["size"]
                if not dry_run:
                    con.execute("DELETE FROM blobs WHERE sha256=?", (row["sha256"],))  # parts rows cascade
                    if row["codec"] is None:
                        self._object(row["sha256"]).unlink(missing_ok=True)
            known = {row[0] for row in con.execute("SELECT sha256 FROM blobs WHERE codec IS NULL")}
            for path in self.objects.glob("*/*"):  # objects of a commit that never reached the database
                if path.parent.name == ".tmp" or not path.is_file() or path.parent.name + path.name in known:
                    continue
                if path.stat().st_mtime > cutoff:
                    report.kept_young += 1
                    continue
                report.removed_objects += 1
                report.removed_bytes += path.stat().st_size
                if not dry_run:
                    path.unlink(missing_ok=True)
            if not dry_run:
                for path in (self.objects / ".tmp").glob("*"):
                    if path.stat().st_mtime <= cutoff:
                        path.unlink(missing_ok=True)
        return report

    def stats(self) -> dict[str, int]:
        with self._transaction(write=False) as con:
            one = lambda sql: con.execute(sql).fetchone()[0] or 0  # noqa: E731
            return {"revisions": one("SELECT COUNT(*) FROM revisions"),
                    "files": one("SELECT COUNT(*) FROM files"),
                    "objects_inline": one("SELECT COUNT(*) FROM blobs WHERE codec IN ('raw', 'zlib')"),
                    "files_split": one("SELECT COUNT(*) FROM blobs WHERE codec = 'parts'"),
                    "objects_on_disk": one("SELECT COUNT(*) FROM blobs WHERE codec IS NULL"),
                    "logical_bytes": one("SELECT SUM(size) FROM files"),
                    "stored_bytes": one("SELECT SUM(COALESCE(LENGTH(data), size)) FROM blobs")}

    # ----------------------------------------------------------- legacy import
    def import_tree(self, workspace: Path | str, project: str | None = None, *,
                    head_order: Literal["legacy", "created_at"] = "legacy",
                    derived_prefixes: tuple[str, ...] = LEGACY_DERIVED_PREFIXES) -> ImportReport:
        """Copy the legacy workspace (``<workspace>/<project>/<scene>/revisions/<rev>/``) into the history.

        Idempotent, never modifies or deletes the legacy folders, never follows symlinks. Folder names must be
        valid slugs: for a project whose folder name differs from its slug use ``import_project``.

        The head of each scene is the legacy one by default: newest ``revision.json`` mtime, ties broken by
        ``created_at`` (exactly server.latest_revision). ``head_order="created_at"`` ignores mtimes. When the two
        disagree the scene is listed in ``report.divergent_heads``. A head set by a native ``commit`` is never taken
        over. Same revision id with different core content is a conflict and is left as it was.
        """
        report, workspace = ImportReport(), Path(workspace)
        if project is not None:
            _name(project, SLUG, "Projeto")
        projects = [workspace / project] if project else sorted(p for p in workspace.iterdir() if _real_dir(p))
        for project_dir in projects:
            if _real_dir(project_dir) and SLUG.fullmatch(project_dir.name):
                self._import_project(report, project_dir, project_dir.name, head_order, derived_prefixes)
        return report

    def import_project(self, project_root: Path | str, slug: str, *,
                       head_order: Literal["legacy", "created_at"] = "legacy",
                       derived_prefixes: tuple[str, ...] = LEGACY_DERIVED_PREFIXES) -> ImportReport:
        """Import one project folder (``<project_root>/<scene>/revisions/<rev>/``) under ``slug``.

        The folder name is irrelevant: this is for registered external projects that live outside the workspace.
        The root itself must not be a symlink (server.workspace_path refuses them too).
        """
        root = Path(project_root)
        if root.is_symlink() or not root.is_dir():
            raise ValueError(f"A pasta do projeto não existe ou é um vínculo simbólico: {root}")
        report = ImportReport()
        self._import_project(report, root, _name(slug, SLUG, "Projeto"), head_order, derived_prefixes)
        return report

    def _import_project(self, report, project_dir, slug, head_order, derived_prefixes):
        for scene_dir in sorted(p for p in project_dir.iterdir() if _real_dir(p) and SLUG.fullmatch(p.name)):
            if _real_dir(scene_dir / "revisions"):
                self._import_scene(report, slug, scene_dir, head_order, derived_prefixes)

    def _import_scene(self, report, project, scene_dir, head_order, derived_prefixes):
        scene_id, found = scene_dir.name, []
        for path in (scene_dir / "revisions").iterdir():
            label = f"{project}/{scene_id}/{path.name}"
            if not (REVISION.fullmatch(path.name) and _real_dir(path)):
                continue
            marker = path / "revision.json"
            if marker.is_symlink():  # decided before opening: a link could point anywhere (a FIFO, a device, secrets)
                report.errors.append(f"{label}: revision.json é um vínculo simbólico")
                continue
            if not marker.exists():
                continue
            try:
                meta, mtime = _read_regular_json(marker)
            except (OSError, ValueError) as exc:
                report.errors.append(f"{label}: {exc}")
                continue
            created = meta.get("created_at")
            try:
                if not isinstance(created, str):
                    raise ValueError
                datetime.fromisoformat(created)
            except ValueError:
                created = datetime.fromtimestamp(mtime / 1e9, timezone.utc).isoformat(timespec="microseconds")
                report.warnings.append(f"{label}: created_at ausente ou inválido; usado o mtime do revision.json ({created})")
            found.append((_timestamp(created), path.name, path, meta, created, mtime))
        imported = {}
        for _, name, path, meta, created, mtime in sorted(found, key=lambda item: item[:2]):
            label = f"{project}/{scene_id}/{name}"
            try:
                self._import_revision(report, label, project, scene_id, name, path, meta, created, mtime, derived_prefixes)
                imported[name] = (mtime, _timestamp(created))
            except (RevisionStoreError, OSError, ValueError) as exc:
                report.errors.append(f"{label}: {exc}")
        if not imported:
            return
        by_time = max(imported, key=lambda name: (imported[name][0], imported[name][1]))
        by_created = max(imported, key=lambda name: (imported[name][1], imported[name][0]))
        if by_time != by_created:
            report.divergent_heads[f"{project}/{scene_id}"] = {"legacy_mtime": by_time, "created_at": by_created}
        chosen = by_time if head_order == "legacy" else by_created
        with self._transaction(write=True) as con:
            current = con.execute(
                "SELECT s.head_revision, r.source_mtime_ns FROM scenes s LEFT JOIN revisions r "
                "ON r.project=s.project AND r.scene_id=s.scene_id AND r.revision=s.head_revision "
                "WHERE s.project=? AND s.scene_id=?", (project, scene_id)).fetchone()
            if current["head_revision"] is None or current["source_mtime_ns"] is not None:
                con.execute("UPDATE scenes SET head_revision=? WHERE project=? AND scene_id=?", (chosen, project, scene_id))
                report.heads[f"{project}/{scene_id}"] = chosen
            else:
                report.heads[f"{project}/{scene_id}"] = current["head_revision"]

    def _import_revision(self, report, label, project, scene_id, revision, path, meta, created, mtime, derived_prefixes):
        core, derived = {}, {}
        for file in sorted(path.rglob("*")):
            relative = file.relative_to(path).as_posix()
            if file.is_symlink() or not file.is_file() or any(part.startswith(".") for part in relative.split("/")):
                continue
            (derived if relative.startswith(derived_prefixes) else core)[relative] = file
        try:
            record = self.get(project, scene_id, revision)
        except UnknownRevision:
            parent = meta.get("parent_revision")
            if parent is not None and not (isinstance(parent, str) and REVISION.fullmatch(parent)):
                report.warnings.append(f"{label}: parent_revision inválido ({parent!r}); importada sem pai")
                parent = None
            self._commit(project, scene_id, revision, core, parent=parent, expected_head=ANY,
                         metadata=meta, created_at=created, strict_parent=False, move_head=False, derived=derived,
                         source_mtime_ns=mtime)
            report.imported.append(label)
            return
        blobs = self._prepare(core)
        if _manifest({p: (b.sha256, b.size) for p, b in blobs.items()}) != record.manifest_sha256:
            report.conflicts.append(label)
            return
        changed = {p: f for p, f in derived.items()
                   if p not in record.files or record.files[p].sha256 != self._ingest(f, p).sha256}
        if changed:
            self.attach(project, scene_id, revision, changed, replace=True)
            report.updated.append(label)
        else:
            report.skipped.append(label)


def _read_regular_json(path: Path, limit: int = 16 * 1024 * 1024) -> tuple[dict, int]:
    """Read a JSON object from a regular file without following links or blocking on a pipe; also return its mtime."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"{path.name} não é um arquivo regular")
        if info.st_size > limit:
            raise ValueError(f"{path.name} é grande demais ({info.st_size} bytes)")
        data = json.loads(handle.read())
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} não contém um objeto JSON")
    return data, info.st_mtime_ns
