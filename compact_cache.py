"""Budgeted disposable cache for frozen compact-mode renderer inputs.

Stores only regenerable renderer files (``scene.html``, ``scene.json``,
``physics-poses.json``) keyed by content key inside an explicitly marked
directory (``.compact-cache.json``), e.g. ``<project>/.history/derived-cache``.
"""

from __future__ import annotations

import fcntl
import heapq
import json
import os
import re
import stat
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator, Mapping

MARKER_FILE = ".compact-cache.json"
META_FILE = ".meta.json"
CACHE_KIND = "low-poly-derived-cache"
SCHEMA_VERSION = 1
ALLOWED_FILES = frozenset({"scene.html", "scene.json", "physics-poses.json", "pair-poses.json"})
ALLOWED_TOP_LEVEL = frozenset({MARKER_FILE, "entries", ".locks", ".tmp"})
FORBIDDEN_ROOT_NAMES = frozenset({
    "revisions", "references", ".history", "objects", "downloads", "video",
    "depth", "preview", "choreography-check", ".pending-appearance", ".render-jobs",
    "assets", "web", "scripts",
})
PROTECTED_MARKERS = frozenset({
    "history.sqlite3", "revision.json", "scene.json", "camera-cards.json",
    "trajectories.json", ".projects.json", "project.zip", "prompt.txt",
})
_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,127}$")
_REV_RE = re.compile(r"^[0-9a-f]{12}$")
_TMP_NAME_RE = re.compile(r"^\.build-[a-z0-9][a-z0-9_-]{0,127}-[0-9]+-[0-9a-f]{12}$")

_HOLD_LOCK = threading.Lock()
_HOLD_REFCOUNTS: dict[tuple[str, str], int] = {}
_ACTIVE_TMP: set[tuple[str, str]] = set()


class CompactCacheError(ValueError):
    """Raised on cache boundary, symlink, key, budget, or file-set violations."""


@dataclass(frozen=True)
class PruneResult:
    evicted: int
    freed_bytes: int
    kept_in_use: int
    remaining_entries: int
    remaining_bytes: int


def _check_non_negative(value: int | float | None, name: str, *, integer: bool = False) -> None:
    if value is None:
        return
    valid = isinstance(value, int) if integer else isinstance(value, (int, float))
    if isinstance(value, bool) or not valid or value < 0:
        raise CompactCacheError(f"{name} inválido: {value!r}")


def _plain_path(path: Path | str) -> Path:
    raw = Path(path).expanduser()
    if ".." in raw.parts:
        raise CompactCacheError(f"Caminho inválido: {path!r}")
    absolute = raw if raw.is_absolute() else (Path.cwd() / raw)
    resolved = absolute.resolve()
    if absolute != resolved:
        raise CompactCacheError(f"Vínculo simbólico não permitido no caminho: {path!r}")
    return resolved


def _open_dir_nofollow(path: Path) -> int:
    fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except OSError as exc:
        os.close(fd)
        raise CompactCacheError(f"Diretório inválido ou com vínculo simbólico: {path}") from exc


def _read_regular_bytes(path: Path, limit: int | None = None) -> bytes:
    dir_fd = _open_dir_nofollow(path.parent)
    fd: int | None = None
    try:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or (limit is not None and info.st_size > limit):
            raise CompactCacheError(f"Arquivo inválido: {path.name}")
        with os.fdopen(fd, "rb") as handle:
            fd = None
            return handle.read()
    except OSError as exc:
        raise CompactCacheError(f"Falha ao ler arquivo seguro {path}") from exc
    finally:
        if fd is not None:
            os.close(fd)
        os.close(dir_fd)


def _read_regular_json(path: Path) -> dict:
    data = json.loads(_read_regular_bytes(path, limit=262_144))
    if not isinstance(data, dict):
        raise CompactCacheError(f"Metadados inválidos em {path.name}")
    return data


def _remove_verified_cache_dir(root: Path, *, require_meta: bool) -> None:
    """Remove only verified flat cache/staging dirs containing allowed files."""
    if not root.exists() and not root.is_symlink():
        return
    if root.is_symlink() or not root.is_dir():
        raise CompactCacheError(f"Recusado remover item inválido: {root}")
    if require_meta:
        meta_path = root / META_FILE
        if meta_path.is_symlink() or not meta_path.is_file():
            raise CompactCacheError(f"Entrada sem marcador não pode ser removida: {root}")
        meta = _read_regular_json(meta_path)
        if "created_at" not in meta or "bytes" not in meta:
            raise CompactCacheError(f"Marcador inválido na entrada: {root}")
    dir_fd = _open_dir_nofollow(root)
    try:
        with os.scandir(dir_fd) as it:
            names = [item.name for item in it]
        for name in names:
            info = os.lstat(name, dir_fd=dir_fd)
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or name not in (ALLOWED_FILES | {META_FILE}):
                raise CompactCacheError(f"Item sem prova de pertencimento ao cache em {root}: {name!r}")
        for name in names:
            if name != META_FILE:
                os.unlink(name, dir_fd=dir_fd)
        if META_FILE in names:
            os.unlink(META_FILE, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    pfd = _open_dir_nofollow(root.parent)
    try:
        os.rmdir(root.name, dir_fd=pfd)
    finally:
        os.close(pfd)


def _cleanup_owned_stage_dir(stage_dir: Path) -> None:
    """Clean up a staging dir created by this process without following symlinks."""
    if not stage_dir.exists() and not stage_dir.is_symlink():
        return
    dir_fd = _open_dir_nofollow(stage_dir)
    try:
        with os.scandir(dir_fd) as it:
            items = list(it)
        for item in items:
            info = os.lstat(item.name, dir_fd=dir_fd)
            if stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode):
                _cleanup_owned_stage_dir(stage_dir / item.name)
            else:
                os.unlink(item.name, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    pfd = _open_dir_nofollow(stage_dir.parent)
    try:
        os.rmdir(stage_dir.name, dir_fd=pfd)
    finally:
        os.close(pfd)


def _validate_key(key: str) -> str:
    if not isinstance(key, str) or not _KEY_RE.fullmatch(key):
        raise CompactCacheError(f"Chave de cache inválida: {key!r}")
    return key


class CompactCache:
    """Frozen content-keyed cache with flock leases and byte/age LRU pruning."""

    def __init__(
        self, root: Path | str, *, max_bytes: int | None = None,
        max_age_seconds: float | None = None, create: bool = False,
    ) -> None:
        _check_non_negative(max_bytes, "max_bytes", integer=True)
        _check_non_negative(max_age_seconds, "max_age_seconds")
        self.max_bytes, self.max_age_seconds = max_bytes, max_age_seconds
        self.root = _plain_path(root)
        self.marker_path = self.root / MARKER_FILE
        self.entries_dir, self.locks_dir, self.tmp_dir = self.root / "entries", self.root / ".locks", self.root / ".tmp"
        self._validate_or_init(create=create)

    def _validate_or_init(self, *, create: bool) -> None:
        if self.root.name in FORBIDDEN_ROOT_NAMES or _REV_RE.fullmatch(self.root.name) or self.root.parent.name == "revisions":
            raise CompactCacheError(f"Pasta protegida não pode ser usada como cache: {self.root.name!r}")
        if self.root.is_symlink():
            raise CompactCacheError("A raiz do cache não pode ser vínculo simbólico.")
        needs_marker = False
        if self.root.exists():
            if not self.root.is_dir():
                raise CompactCacheError(f"Caminho do cache não é diretório: {self.root}")
            os.close(_open_dir_nofollow(self.root))
            if not self.marker_path.exists() and not self.marker_path.is_symlink():
                with os.scandir(self.root) as it:
                    if not create or next(it, None) is not None:
                        raise CompactCacheError(f"Diretório sem marcador de cache descartável: {self.root}")
                os.chmod(self.root, 0o700)
                needs_marker = True
        else:
            if not create:
                raise CompactCacheError(f"Diretório de cache não existe: {self.root}")
            anc = self.root.parent
            while not anc.exists() and anc != anc.parent:
                if anc.name == "revisions":
                    raise CompactCacheError("Não é permitido criar cache dentro de 'revisions/'.")
                anc = anc.parent
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(self.root, 0o700)
            os.close(_open_dir_nofollow(self.root))
            needs_marker = True
        if needs_marker:
            payload = json.dumps({"kind": CACHE_KIND, "version": SCHEMA_VERSION}, separators=(",", ":")).encode() + b"\n"
            fd, tmp = tempfile.mkstemp(prefix=".marker-", dir=self.root)
            try:
                with os.fdopen(fd, "wb") as out:
                    out.write(payload)
                os.chmod(tmp, 0o444)
                os.replace(tmp, self.marker_path)
            except BaseException:
                if os.path.exists(tmp):
                    os.unlink(tmp)
                raise
        else:
            marker = _read_regular_json(self.marker_path)
            if marker.get("kind") != CACHE_KIND or not isinstance(marker.get("version"), int) or marker["version"] > SCHEMA_VERSION:
                raise CompactCacheError(f"Marcador de cache inválido em {self.marker_path}")
            with os.scandir(self.root) as it:
                for item in it:
                    if item.is_symlink() or item.name in PROTECTED_MARKERS or item.name not in ALLOWED_TOP_LEVEL:
                        raise CompactCacheError(f"Item protegido ou inválido na raiz do cache: {item.name!r}")
        for folder in (self.entries_dir, self.locks_dir, self.tmp_dir):
            if folder.is_symlink():
                raise CompactCacheError(f"Pasta interna do cache é vínculo simbólico: {folder.name}")
            folder.mkdir(mode=0o700, exist_ok=True)
            os.close(_open_dir_nofollow(folder))

    def _inspect_entry(self, key: str) -> tuple[float, float, int, int] | None:
        entry_dir = self.entries_dir / key
        if entry_dir.is_symlink():
            raise CompactCacheError(f"Entrada em cache é vínculo simbólico: {key}")
        if not entry_dir.exists():
            return None
        if not entry_dir.is_dir():
            raise CompactCacheError(f"Entrada inválida em entries/: {key}")
        os.close(_open_dir_nofollow(entry_dir))
        meta_path = entry_dir / META_FILE
        if meta_path.is_symlink() or not meta_path.is_file():
            raise CompactCacheError(f"Entrada sem marcador válido: {key}")
        meta = _read_regular_json(meta_path)
        meta_stat = meta_path.stat(follow_symlinks=False)
        total, count = 0, 0
        with os.scandir(entry_dir) as it:
            for item in it:
                if item.is_symlink():
                    raise CompactCacheError(f"Arquivo em cache é vínculo simbólico: {key}/{item.name}")
                if item.name == META_FILE:
                    continue
                if item.name not in ALLOWED_FILES or not item.is_file(follow_symlinks=False):
                    raise CompactCacheError(f"Arquivo não permitido em entrada do cache: {key}/{item.name}")
                total += item.stat(follow_symlinks=False).st_size
                count += 1
        if count == 0:
            return None
        return float(meta["created_at"]), float(meta_stat.st_mtime), total, meta_stat.st_ino

    def _touch_if_ready(self, key: str, stamp: float) -> Path | None:
        if self._inspect_entry(key) is None:
            return None
        entry_dir = self.entries_dir / key
        os.utime(entry_dir / META_FILE, (stamp, stamp))
        return entry_dir

    def _stage_entry(
        self, stage_dir: Path, builder: Callable[[Path], Mapping[str, bytes | bytearray | memoryview | Path] | None], now: float,
    ) -> int:
        produced = builder(stage_dir)
        if produced is not None:
            if not produced:
                raise CompactCacheError("O construtor de cache não produziu nenhum arquivo.")
            for name, src in produced.items():
                if name not in ALLOWED_FILES:
                    raise CompactCacheError(f"Arquivo não permitido no cache derivado: {name!r}")
                raw = bytes(src) if isinstance(src, (bytes, bytearray, memoryview)) else _read_regular_bytes(_plain_path(src))
                (stage_dir / name).write_bytes(raw)
        total, count = 0, 0
        with os.scandir(stage_dir) as it:
            for item in it:
                if item.is_symlink() or item.name == META_FILE or item.name not in ALLOWED_FILES or not item.is_file(follow_symlinks=False):
                    raise CompactCacheError(f"Saída inválida do construtor: {item.name!r}")
                os.chmod(stage_dir / item.name, 0o444)
                total += item.stat(follow_symlinks=False).st_size
                count += 1
        if count == 0:
            raise CompactCacheError("O construtor de cache não produziu nenhum arquivo válido.")
        meta = stage_dir / META_FILE
        meta.write_text(json.dumps({"created_at": now, "bytes": total}, separators=(",", ":")), encoding="utf-8")
        os.chmod(meta, 0o444)
        os.utime(meta, (now, now))
        return total

    @contextmanager
    def _hold_ref(self, key: str) -> Iterator[None]:
        pair = (str(self.root), key)
        with _HOLD_LOCK:
            _HOLD_REFCOUNTS[pair] = _HOLD_REFCOUNTS.get(pair, 0) + 1
        try:
            yield
        finally:
            with _HOLD_LOCK:
                left = _HOLD_REFCOUNTS.get(pair, 0) - 1
                _HOLD_REFCOUNTS.pop(pair, None) if left <= 0 else _HOLD_REFCOUNTS.__setitem__(pair, left)

    def _entry_lock(self, key: str) -> Path:
        return self.locks_dir / f"{key}.lock"

    def _tmp_lock(self, tmp_name: str) -> Path:
        return self.locks_dir / f"tmp.{tmp_name}.lock"

    def _open_lock_stable(self, lock_file: Path, exclusive: bool, *, blocking: bool = True) -> int | None:
        os.close(_open_dir_nofollow(lock_file.parent))
        mode = (fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH) | (0 if blocking else fcntl.LOCK_NB)
        while True:
            if lock_file.is_symlink():
                raise CompactCacheError(f"Arquivo de trava é vínculo simbólico: {lock_file}")
            fd = os.open(lock_file, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                fcntl.flock(fd, mode)
            except BlockingIOError:
                os.close(fd)
                return None
            try:
                if os.fstat(fd).st_ino == os.lstat(lock_file).st_ino:
                    return fd
            except FileNotFoundError:
                pass
            os.close(fd)

    @contextmanager
    def hold_or_build(
        self, key: str, builder: Callable[[Path], Mapping[str, bytes | bytearray | memoryview | Path] | None],
        *, now: float | None = None,
    ) -> Iterator[Path]:
        """Return a locked directory with frozen renderer files, building on cache miss."""
        key, stamp = _validate_key(key), float(time.time() if now is None else now)
        with self._hold_ref(key):
            fd = self._open_lock_stable(self._entry_lock(key), exclusive=False)
            assert fd is not None
            try:
                if (ready := self._touch_if_ready(key, stamp)) is not None:
                    yield ready
                    return
            finally:
                os.close(fd)

        fd = self._open_lock_stable(self._entry_lock(key), exclusive=True)
        assert fd is not None
        stage_dir: Path | None = None
        temp_fallback: Path | None = None
        tmp_name: str | None = None
        tmp_lock_fd: int | None = None
        try:
            with self._hold_ref(key):
                if (ready := self._touch_if_ready(key, stamp)) is not None:
                    fcntl.flock(fd, fcntl.LOCK_SH)
                    yield ready
                    return
                entry_dir = self.entries_dir / key
                if entry_dir.exists() or entry_dir.is_symlink():
                    if self._inspect_entry(key) is None:
                        _remove_verified_cache_dir(entry_dir, require_meta=True)
                os.close(_open_dir_nofollow(self.tmp_dir))
                tmp_name = f".build-{key}-{os.getpid()}-{os.urandom(6).hex()}"
                with _HOLD_LOCK:
                    _ACTIVE_TMP.add((str(self.root), tmp_name))
                tmp_lock_fd = self._open_lock_stable(self._tmp_lock(tmp_name), exclusive=True)
                stage_dir = self.tmp_dir / tmp_name
                os.mkdir(stage_dir, 0o700)
                total_bytes = self._stage_entry(stage_dir, builder, stamp)
                if self.max_bytes is not None and total_bytes > self.max_bytes:
                    temp_fallback, stage_dir = stage_dir, None
                    os.close(fd)
                    fd = -1
                    self.prune(now=stamp)
                    yield temp_fallback
                    return
                os.close(_open_dir_nofollow(self.entries_dir))
                os.rename(stage_dir, entry_dir)
                stage_dir = None
                fcntl.flock(fd, fcntl.LOCK_SH)
                self.prune(now=stamp)
                yield entry_dir
        finally:
            if stage_dir is not None:
                _cleanup_owned_stage_dir(stage_dir)
            if temp_fallback is not None:
                _cleanup_owned_stage_dir(temp_fallback)
            if tmp_lock_fd is not None:
                if tmp_name is not None:
                    self._tmp_lock(tmp_name).unlink(missing_ok=True)
                os.close(tmp_lock_fd)
            if tmp_name is not None:
                with _HOLD_LOCK:
                    _ACTIVE_TMP.discard((str(self.root), tmp_name))
            if fd >= 0:
                os.close(fd)

    def _scan_entries(self, *, clean_broken: bool) -> list[tuple[float, float, str, int, int]]:
        os.close(_open_dir_nofollow(self.entries_dir))
        found: list[tuple[float, float, str, int, int]] = []
        with os.scandir(self.entries_dir) as it:
            for item in it:
                if item.is_symlink() or not item.is_dir(follow_symlinks=False):
                    raise CompactCacheError(f"Entrada inválida em entries/: {item.name}")
                _validate_key(item.name)
                info = self._inspect_entry(item.name)
                if info is not None:
                    found.append((info[1], info[0], item.name, info[2], info[3]))
                elif clean_broken:
                    _remove_verified_cache_dir(self.entries_dir / item.name, require_meta=True)
        return found

    def _prune_orphaned_tmp(self) -> None:
        os.close(_open_dir_nofollow(self.tmp_dir))
        os.close(_open_dir_nofollow(self.locks_dir))
        with os.scandir(self.tmp_dir) as it:
            items = list(it)
        for item in items:
            if item.is_symlink() or not _TMP_NAME_RE.fullmatch(item.name) or not item.is_dir(follow_symlinks=False):
                raise CompactCacheError(f"Item inesperado em .tmp/ sem prova de pertencimento: {item.name!r}")
            with _HOLD_LOCK:
                if (str(self.root), item.name) in _ACTIVE_TMP:
                    continue
            lock_path = self._tmp_lock(item.name)
            tfd = self._open_lock_stable(lock_path, exclusive=True, blocking=False)
            if tfd is None:
                continue
            try:
                with _HOLD_LOCK:
                    if (str(self.root), item.name) in _ACTIVE_TMP:
                        continue
                _remove_verified_cache_dir(self.tmp_dir / item.name, require_meta=False)
                lock_path.unlink(missing_ok=True)
            finally:
                os.close(tfd)
        with os.scandir(self.locks_dir) as it:
            for item in it:
                if item.is_symlink():
                    raise CompactCacheError(f"Vínculo simbólico encontrado em .locks/: {item.name}")
                if item.name.startswith("tmp.") and item.name.endswith(".lock"):
                    tmp_name = item.name[4:-5]
                    if not _TMP_NAME_RE.fullmatch(tmp_name):
                        continue
                    with _HOLD_LOCK:
                        if (str(self.root), tmp_name) in _ACTIVE_TMP:
                            continue
                    if not (self.tmp_dir / tmp_name).exists():
                        tfd = self._open_lock_stable(self.locks_dir / item.name, exclusive=True, blocking=False)
                        if tfd is not None:
                            try:
                                if not (self.tmp_dir / tmp_name).exists():
                                    (self.locks_dir / item.name).unlink(missing_ok=True)
                            finally:
                                os.close(tfd)

    def prune(self, *, max_bytes: int | None = ..., max_age_seconds: float | None = ..., now: float | None = None) -> PruneResult:
        """Evict expired and LRU unlocked entries until within byte and age budgets."""
        byte_limit = self.max_bytes if max_bytes is ... else max_bytes
        age_limit = self.max_age_seconds if max_age_seconds is ... else max_age_seconds
        _check_non_negative(byte_limit, "max_bytes", integer=True)
        _check_non_negative(age_limit, "max_age_seconds")
        stamp = float(time.time() if now is None else now)
        self._prune_orphaned_tmp()
        candidates = sorted(self._scan_entries(clean_broken=True))
        total_bytes = sum(c[3] for c in candidates)
        evicted, freed_bytes, kept_in_use, kept = 0, 0, 0, []

        def _try_evict(
            orig_last: float, orig_created: float, key: str, orig_size: int, orig_ino: int,
            *, reason: str, heap: list[tuple[float, float, str, int, int]] | None = None,
        ) -> tuple[bool, bool, tuple[float, float, str, int, int] | None]:
            nonlocal evicted, freed_bytes, kept_in_use, total_bytes
            with _HOLD_LOCK:
                if _HOLD_REFCOUNTS.get((str(self.root), key), 0) > 0:
                    kept_in_use += 1
                    return False, False, None
            lock_file = self._entry_lock(key)
            fd = self._open_lock_stable(lock_file, exclusive=True, blocking=False)
            if fd is None:
                kept_in_use += 1
                return False, False, None
            try:
                with _HOLD_LOCK:
                    if _HOLD_REFCOUNTS.get((str(self.root), key), 0) > 0:
                        kept_in_use += 1
                        return False, False, None
                info = self._inspect_entry(key)
                if info is None:
                    total_bytes -= orig_size
                    if (self.entries_dir / key).exists():
                        _remove_verified_cache_dir(self.entries_dir / key, require_meta=True)
                    return False, True, None
                new_created, new_last, new_size, new_ino = info
                total_bytes += new_size - orig_size
                if reason == "age":
                    if (age_limit is None or (stamp - new_last) <= age_limit) or new_ino != orig_ino:
                        return False, False, (new_last, new_created, key, new_size, new_ino)
                else:
                    if byte_limit is None or total_bytes <= byte_limit:
                        return False, False, (new_last, new_created, key, new_size, new_ino)
                    if (new_last > orig_last or new_ino != orig_ino) and heap and (heap[0][0], heap[0][1]) < (new_last, new_created):
                        return False, False, (new_last, new_created, key, new_size, new_ino)
                _remove_verified_cache_dir(self.entries_dir / key, require_meta=True)
                lock_file.unlink(missing_ok=True)
                evicted += 1
                freed_bytes += new_size
                total_bytes -= new_size
                return True, False, None
            finally:
                os.close(fd)

        unexpired: list[tuple[float, float, str, int, int]] = []
        for entry in candidates:
            orig_last, orig_created, key, orig_size, orig_ino = entry
            if age_limit is not None and (stamp - orig_last) > age_limit:
                did_evict, disappeared, updated = _try_evict(orig_last, orig_created, key, orig_size, orig_ino, reason="age")
                if not did_evict:
                    if updated is not None:
                        unexpired.append(updated)
                    elif not disappeared:
                        kept.append(key)
            else:
                unexpired.append(entry)

        heapq.heapify(unexpired)
        while byte_limit is not None and total_bytes > byte_limit and unexpired:
            orig_last, orig_created, key, orig_size, orig_ino = heapq.heappop(unexpired)
            did_evict, disappeared, updated = _try_evict(
                orig_last, orig_created, key, orig_size, orig_ino, reason="bytes", heap=unexpired,
            )
            if not did_evict:
                if updated is not None:
                    if total_bytes <= byte_limit:
                        kept.append(key)
                        break
                    heapq.heappush(unexpired, updated)
                elif not disappeared:
                    kept.append(key)
        kept.extend(item[2] for item in unexpired)
        return PruneResult(evicted, freed_bytes, kept_in_use, len(kept), max(0, total_bytes))

    def stats(self) -> dict[str, int]:
        entries = self._scan_entries(clean_broken=False)
        return {"entries": len(entries), "bytes": sum(item[3] for item in entries)}
