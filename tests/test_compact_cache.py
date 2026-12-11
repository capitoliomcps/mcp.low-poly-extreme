"""Independent tests for the frozen derived-cache budget helper (compact_cache.py)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from compact_cache import CACHE_KIND, MARKER_FILE, CompactCache, CompactCacheError  # noqa: E402


@pytest.fixture
def cache_dir(tmp_path: Path) -> Path:
    return tmp_path.resolve() / ".history" / "derived-cache"


# --------------------------------------------------- isolation & safety bounds
def test_refuses_unmarked_or_protected_directories_without_touching_files(tmp_path: Path):
    base = tmp_path.resolve()
    with pytest.raises(CompactCacheError):
        CompactCache(base / "missing", create=False)

    legacy = base / "legacy-project"
    (legacy / "cena" / "revisions" / "000000000001" / "video").mkdir(parents=True)
    (legacy / "cena" / "revisions" / "000000000001" / "video" / "scene.mp4").write_bytes(b"mp4")
    (legacy / "cena" / "revisions" / "000000000001" / "prompt.txt").write_text("prompt", encoding="utf-8")
    (legacy / "references").mkdir()
    (legacy / "references" / "ref.png").write_bytes(b"ref")
    before = {p: p.read_bytes() for p in legacy.rglob("*") if p.is_file()}

    for create_flag in (False, True):
        with pytest.raises(CompactCacheError):
            CompactCache(legacy, create=create_flag)
    assert {p: p.read_bytes() for p in legacy.rglob("*") if p.is_file()} == before

    for protected in ("revisions", "references", ".history", "objects", "downloads", "0123456789ab"):
        folder = base / protected
        folder.mkdir(exist_ok=True)
        with pytest.raises(CompactCacheError):
            CompactCache(folder, create=True)
        assert list(folder.iterdir()) == []

    with pytest.raises(CompactCacheError):
        CompactCache(legacy / "cena" / "revisions" / "cache", create=True)


def test_pruning_derived_cache_never_touches_sibling_history_revisions_or_exports(tmp_path: Path):
    project = tmp_path.resolve() / "workspace" / "default"
    history_dir = project / ".history"
    (history_dir / "objects" / "ab").mkdir(parents=True)
    (history_dir / "history.sqlite3").write_bytes(b"sqlite")
    (history_dir / "objects" / "ab" / "cd").write_bytes(b"blob")

    rev = project / "cena" / "revisions" / "000000000001"
    (rev / "video").mkdir(parents=True)
    (rev / "downloads").mkdir(parents=True)
    (rev / "scene.json").write_text("{}", encoding="utf-8")
    (rev / "video" / "scene.mp4").write_bytes(b"export-mp4")
    (rev / "prompt.txt").write_text("export-prompt", encoding="utf-8")
    (rev / "downloads" / "project.zip").write_bytes(b"export-zip")
    (project / "references").mkdir()
    (project / "references" / "board.png").write_bytes(b"ref")

    protected = {p: p.read_bytes() for p in project.rglob("*") if p.is_file()}

    cache = CompactCache(history_dir / "derived-cache", max_bytes=1024, create=True)
    assert cache.root.stat().st_mode & 0o777 == 0o700
    assert cache.tmp_dir.stat().st_mode & 0o777 == 0o700
    with cache.hold_or_build("k1", lambda _: {"scene.html": b"x" * 400}) as d:
        assert (d / "scene.html").read_bytes() == b"x" * 400
    res = cache.prune(max_bytes=0)
    assert (res.evicted, res.remaining_entries, res.remaining_bytes) == (1, 0, 0)
    assert all(p.read_bytes() == content for p, content in protected.items())


def test_refuses_foreign_root_files_bad_marker_and_non_renderer_filenames(cache_dir: Path):
    cache = CompactCache(cache_dir, create=True)
    for bad_name in ("prompt.txt", "scene.mp4", "project.zip", "other.bin"):
        with pytest.raises(CompactCacheError):
            with cache.hold_or_build("bad", lambda _, name=bad_name: {name: b"no"}):
                pass
    with pytest.raises(CompactCacheError):
        with cache.hold_or_build("../escape", lambda _: {"scene.json": b"{}"}):
            pass

    (cache.root / "scene.json").write_text("{}", encoding="utf-8")
    with pytest.raises(CompactCacheError):
        CompactCache(cache.root)
    (cache.root / "scene.json").unlink()

    (cache.root / MARKER_FILE).chmod(0o644)
    (cache.root / MARKER_FILE).write_text(json.dumps({"kind": CACHE_KIND, "version": 99}))
    with pytest.raises(CompactCacheError):
        CompactCache(cache.root)


def test_refuses_unmarked_entry_or_foreign_tmp_without_deleting_them(cache_dir: Path):
    cache = CompactCache(cache_dir, create=True)
    unmarked = cache.entries_dir / "foreign01"
    unmarked.mkdir()
    keep = unmarked / "notes.txt"
    keep.write_text("important", encoding="utf-8")
    with pytest.raises(CompactCacheError):
        cache.prune(max_bytes=0)
    assert keep.read_text(encoding="utf-8") == "important"

    # Remove foreign01 manually, then verify non-staging item in .tmp/ is also refused untouched.
    keep.unlink()
    unmarked.rmdir()
    stranger_tmp = cache.tmp_dir / "user-temp"
    stranger_tmp.mkdir()
    (stranger_tmp / "keep.txt").write_text("stay", encoding="utf-8")
    with pytest.raises(CompactCacheError):
        cache.prune(max_bytes=0)
    assert (stranger_tmp / "keep.txt").read_text(encoding="utf-8") == "stay"

    # Even a matching staging dir name with foreign content must not be deleted.
    (stranger_tmp / "keep.txt").unlink()
    stranger_tmp.rmdir()
    spoof = cache.tmp_dir / ".build-k1-999-0123456789ab"
    spoof.mkdir()
    (spoof / "extra.bin").write_bytes(b"keep")
    with pytest.raises(CompactCacheError):
        cache.prune(max_bytes=0)
    assert (spoof / "extra.bin").read_bytes() == b"keep"


# ----------------------------------------- frozen reuse, pruning & temp fallback
def test_hold_or_build_freezes_reuses_and_supports_directory_builder(cache_dir: Path):
    cache = CompactCache(cache_dir, create=True)
    builds = 0

    def build_in_dir(stage: Path) -> None:
        nonlocal builds
        builds += 1
        (stage / "scene.json").write_bytes(b'{"ok":true}')
        (stage / "scene.html").write_bytes(b"<html>ok</html>")
        (stage / "physics-poses.json").write_bytes(b"[]")

    with cache.hold_or_build("rev001", build_in_dir, now=10.0) as d1:
        assert (d1 / "scene.json").read_bytes() == b'{"ok":true}'
        assert (d1 / "scene.html").stat().st_mode & 0o777 == 0o444
    with cache.hold_or_build("rev001", build_in_dir, now=20.0) as d2:
        assert d2 == d1
        assert (d2 / "physics-poses.json").read_bytes() == b"[]"
    assert builds == 1
    assert cache.stats() == {"entries": 1, "bytes": 28}


def test_lru_byte_pruning_age_pruning_and_oversized_temp_fallback(cache_dir: Path):
    cache = CompactCache(cache_dir, max_bytes=100, max_age_seconds=50.0, create=True)

    with cache.hold_or_build("k1", lambda _: {"scene.json": b"1" * 45}, now=10.0):
        pass
    with cache.hold_or_build("k2", lambda _: {"scene.json": b"2" * 45}, now=20.0):
        pass
    # Touch k1 via hit at t=30 so k2 becomes least-recently-used before adding k3.
    with cache.hold_or_build("k1", lambda _: {"scene.json": b"unused"}, now=30.0):
        pass
    with cache.hold_or_build("k3", lambda _: {"scene.json": b"3" * 45}, now=40.0):
        pass

    assert not (cache.entries_dir / "k2").exists()
    assert (cache.entries_dir / "k1").exists() and (cache.entries_dir / "k3").exists()
    assert cache.stats() == {"entries": 2, "bytes": 90}

    # Age pruning: at t=85, k1 (last used t=30, idle 55 > 50) expires while k3 (t=40, idle 45) stays.
    res = cache.prune(now=85.0)
    assert (res.evicted, res.remaining_entries) == (1, 1)
    assert not (cache.entries_dir / "k1").exists() and (cache.entries_dir / "k3").exists()

    # Oversized item uses a temporary fallback removed cleanly on context exit.
    with cache.hold_or_build("huge", lambda _: {"scene.html": b"H" * 150}, now=86.0) as tmp_path:
        assert (tmp_path / "scene.html").read_bytes() == b"H" * 150
        assert not (cache.entries_dir / "huge").exists()
        assert cache.stats() == {"entries": 1, "bytes": 45}
    assert not tmp_path.exists()


# ----------------------------------------- thread & multi-process flock leases
def test_cross_process_flock_lease_blocks_prune_until_released(cache_dir: Path):
    cache = CompactCache(cache_dir, create=True)
    with cache.hold_or_build("shared-key", lambda _: {"scene.html": b"R" * 256}, now=1.0):
        pass

    child = (
        "import sys; sys.path.insert(0, %r)\n"
        "from compact_cache import CompactCache\n"
        "c = CompactCache(sys.argv[1])\n"
        "with c.hold_or_build('shared-key', lambda _: {'scene.html': b'nope'}) as d:\n"
        "    assert (d / 'scene.html').read_bytes() == b'R' * 256\n"
        "    print('LOCKED', flush=True)\n"
        "    sys.stdin.readline()\n"
        "    assert (d / 'scene.html').read_bytes() == b'R' * 256\n"
    ) % str(ROOT)

    proc = subprocess.Popen(
        [sys.executable, "-c", child, str(cache.root)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        assert proc.stdout.readline().strip() == "LOCKED"
        blocked = cache.prune(max_bytes=0, now=10.0)
        assert (blocked.evicted, blocked.kept_in_use, blocked.remaining_entries) == (0, 1, 1)
        proc.stdin.write("done\n")
        proc.stdin.flush()
        _, err = proc.communicate(timeout=15)
        assert proc.returncode == 0, err
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()

    cleared = cache.prune(max_bytes=0, now=11.0)
    assert (cleared.evicted, cleared.kept_in_use, cleared.remaining_bytes) == (1, 0, 0)


def test_sigkill_abandoned_tmp_is_reclaimed_without_touching_live_tmp(cache_dir: Path):
    cache = CompactCache(cache_dir, max_bytes=32, create=True)
    child = (
        "import sys; sys.path.insert(0, %r)\n"
        "from compact_cache import CompactCache\n"
        "c = CompactCache(sys.argv[1], max_bytes=32)\n"
        "with c.hold_or_build('big-tmp', lambda _: {'scene.html': b'Z' * 128}) as d:\n"
        "    print(d.name, flush=True)\n"
        "    sys.stdin.readline()\n"
    ) % str(ROOT)

    proc = subprocess.Popen(
        [sys.executable, "-c", child, str(cache.root)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        tmp_name = proc.stdout.readline().strip()
        assert (cache.tmp_dir / tmp_name / "scene.html").exists()
        # Live process holding temp_fallback must not lose its .tmp dir during prune.
        cache.prune()
        assert (cache.tmp_dir / tmp_name / "scene.html").exists()

        proc.kill()
        proc.wait(timeout=10)
        # Immediately after SIGKILL, orphaned directory remains until next prune/build.
        assert (cache.tmp_dir / tmp_name).exists()

        with cache.hold_or_build("small", lambda _: {"scene.json": b"{}"}):
            pass
        assert list(cache.tmp_dir.iterdir()) == []
        assert not list(cache.locks_dir.glob("tmp.*.lock"))
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.communicate()


def test_prune_rechecks_when_second_process_renews_or_replaces_entry(cache_dir: Path):
    cache = CompactCache(cache_dir, max_bytes=120, max_age_seconds=50.0, create=True)
    with cache.hold_or_build("k1", lambda _: {"scene.json": b"A" * 45}, now=100.0):
        pass
    with cache.hold_or_build("k2", lambda _: {"scene.json": b"B" * 45}, now=120.0):
        pass

    orig_scan = cache._scan_entries

    def _run_with_race(action_code: str, prune_fn):
        hook_called = False

        def wrapped_scan(*, clean_broken: bool):
            nonlocal hook_called
            items = orig_scan(clean_broken=clean_broken)
            if not hook_called:
                hook_called = True
                subprocess.run([sys.executable, "-c", action_code, str(cache.root)], check=True)
            return items

        cache._scan_entries = wrapped_scan  # type: ignore[method-assign]
        try:
            return prune_fn()
        finally:
            cache._scan_entries = orig_scan  # type: ignore[method-assign]

    # Case 1 (LRU byte race): at scan k1 (t=100) is oldest before k2 (t=120).
    # Before prune locks k1, second process renews k1 at t=195 -> k2 must be evicted instead!
    renew_code = (
        "import sys; sys.path.insert(0, %r)\n"
        "from compact_cache import CompactCache\n"
        "with CompactCache(sys.argv[1]).hold_or_build('k1', lambda _: {'scene.json': b'x'}, now=195.0):\n"
        "    pass\n"
    ) % str(ROOT)
    res = _run_with_race(renew_code, lambda: cache.prune(max_bytes=70, max_age_seconds=50.0, now=140.0))
    assert (res.evicted, res.remaining_entries) == (1, 1)
    assert (cache.entries_dir / "k1").exists() and not (cache.entries_dir / "k2").exists()

    # Case 2 (age-expiration + replacement race): k1 looks expired at scan (t=195 vs now=260, age>50),
    # second process deletes/replaces k1 with fresh t=255 -> k1 must NOT be evicted!
    replace_code = (
        "import sys; sys.path.insert(0, %r)\n"
        "from compact_cache import CompactCache\n"
        "c = CompactCache(sys.argv[1])\n"
        "c.prune(max_bytes=0, now=250.0)\n"
        "with c.hold_or_build('k1', lambda _: {'scene.json': b'R' * 45}, now=255.0):\n"
        "    pass\n"
    ) % str(ROOT)
    res2 = _run_with_race(replace_code, lambda: cache.prune(max_bytes=70, max_age_seconds=50.0, now=260.0))
    assert (res2.evicted, res2.remaining_entries) == (0, 1)
    assert (cache.entries_dir / "k1" / "scene.json").read_bytes() == b"R" * 45


def test_concurrent_threads_build_once_and_hold_protects_from_prune(cache_dir: Path):
    cache = CompactCache(cache_dir, max_bytes=2048, create=True)
    build_count = 0
    lock = threading.Lock()
    barrier = threading.Barrier(4)
    errors: list[Exception] = []

    def builder(stage: Path) -> None:
        nonlocal build_count
        with lock:
            build_count += 1
        (stage / "scene.json").write_bytes(b'{"shared":1}')

    def worker() -> None:
        try:
            barrier.wait()
            with cache.hold_or_build("cold-key", builder) as d:
                assert (d / "scene.json").read_bytes() == b'{"shared":1}'
                cache.prune(max_bytes=0)  # must not evict while held
                assert (d / "scene.json").read_bytes() == b'{"shared":1}'
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert errors == []
    assert build_count == 1
    assert cache.prune(max_bytes=0).evicted == 1


# -------------------------------------------- symlinks & non-regular rejections
def test_rejects_symlinks_and_fifos_without_touching_external_targets(tmp_path: Path):
    base = tmp_path.resolve()
    secret = base / "secret.txt"
    secret.write_bytes(b"keep-me")
    real_cache = base / "cache"
    real_cache.mkdir()

    root_link = base / "root-link"
    root_link.symlink_to(real_cache, target_is_directory=True)
    with pytest.raises(CompactCacheError):
        CompactCache(root_link, create=True)

    parent_link = base / "parent-link"
    parent_link.symlink_to(base, target_is_directory=True)
    with pytest.raises(CompactCacheError):
        CompactCache(parent_link / "sub-cache", create=True)

    cache = CompactCache(real_cache, create=True)
    src_link = base / "src.json"
    src_link.symlink_to(secret)
    with pytest.raises(CompactCacheError):
        with cache.hold_or_build("k-src", lambda _: {"scene.json": src_link}):
            pass

    if hasattr(os, "mkfifo"):
        fifo = base / "pipe"
        os.mkfifo(fifo)
        with pytest.raises(CompactCacheError):
            with cache.hold_or_build("k-fifo", lambda _: {"scene.json": fifo}):
                pass

    with cache.hold_or_build("k1", lambda _: {"scene.json": b"{}"}) as entry_dir:
        pass
    (entry_dir / "scene.json").unlink()
    (entry_dir / "scene.json").symlink_to(secret)
    with pytest.raises(CompactCacheError):
        with cache.hold_or_build("k1", lambda _: {"scene.json": b"{}"}):
            pass
    with pytest.raises(CompactCacheError):
        cache.prune(max_bytes=0)
    assert secret.read_bytes() == b"keep-me"
