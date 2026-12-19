"""Direct tests of the SQLite revision history (revision_store.py)."""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from revision_store import (  # noqa: E402
    ANY, INLINE_LIMIT, CorruptRevision, ImmutableRevision, RevisionExists, RevisionStore, RevisionStoreError,
    StaleHead, UnknownRevision)


def rev(n: int) -> str:
    return f"{n:012x}"


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def object_files(store: RevisionStore) -> list[Path]:
    return [p for p in store.objects.glob("*/*") if p.is_file() and p.parent.name != ".tmp"]


@pytest.fixture
def store(tmp_path):
    return RevisionStore(tmp_path / "history")


def small(n: int) -> dict:
    return {"scene.json": json.dumps({"n": n}).encode(), "revision.json": b'{"x":1}'}


# ------------------------------------------------------------ commit and reads
def test_commit_get_list_head_lineage_roundtrip(store):
    first = store.commit("p", "s", rev(1), small(1), expected_head=None, metadata={"name": "um", "k": [1, 2]})
    second = store.commit("p", "s", rev(2), small(2), parent=rev(1), expected_head=rev(1))
    third = store.commit("p", "s", rev(3), small(3), parent=rev(2))
    assert (first.seq, second.seq, third.seq) == (1, 2, 3)
    assert store.head("p", "s") == rev(3)
    assert store.head("p", "outra") is None
    assert first.metadata == {"name": "um", "k": [1, 2]}
    assert [r.revision for r in store.list("p", "s")] == [rev(1), rev(2), rev(3)]
    assert [r.revision for r in store.lineage("p", "s", rev(3))] == [rev(1), rev(2), rev(3)]
    assert store.scenes("p") == ["s"]
    assert store.get("p", "s", rev(2)).files["scene.json"].sha256 == sha(small(2)["scene.json"])
    assert store.read_file("p", "s", rev(2), "scene.json") == small(2)["scene.json"]
    with pytest.raises(UnknownRevision):
        store.get("p", "s", rev(9))
    with pytest.raises(UnknownRevision):
        store.read_file("p", "s", rev(1), "nao-existe.json")


def test_reopening_the_store_keeps_history(tmp_path):
    RevisionStore(tmp_path / "h").commit("p", "s", rev(1), small(1))
    assert RevisionStore(tmp_path / "h").head("p", "s") == rev(1)


def test_a_newer_database_version_is_refused(tmp_path):
    store = RevisionStore(tmp_path / "h")
    con = sqlite3.connect(store.db_path)
    con.execute("PRAGMA user_version=99")
    con.close()
    with pytest.raises(RevisionStoreError):
        RevisionStore(tmp_path / "h")


# ----------------------------------------------------------- compare-and-swap
def test_expected_head_is_compared_under_the_write_lock(store):
    store.commit("p", "s", rev(1), small(1), expected_head=None)
    with pytest.raises(StaleHead) as error:
        store.commit("p", "s", rev(2), small(2), expected_head=None)
    assert (error.value.expected_head, error.value.current_head) == (None, rev(1))
    with pytest.raises(StaleHead):
        store.commit("p", "s", rev(2), small(2), expected_head=rev(7))
    assert store.head("p", "s") == rev(1) and len(store.list("p", "s")) == 1
    store.commit("p", "s", rev(2), small(2), expected_head=ANY)  # no check
    store.commit("p", "s", rev(3), small(3), expected_head=rev(2))


def test_eight_threads_racing_on_one_head_produce_exactly_one_winner(store):
    barrier, outcomes = threading.Barrier(8), []

    def writer(n):
        mine = RevisionStore(store.root)  # its own connection, like another host
        barrier.wait()
        try:
            mine.commit("p", "s", rev(n), small(n), expected_head=None)
            outcomes.append(("ok", n))
        except StaleHead:
            outcomes.append(("stale", n))

    threads = [threading.Thread(target=writer, args=(n,)) for n in range(1, 9)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(kind for kind, _ in outcomes) == ["ok"] + ["stale"] * 7
    winner = next(n for kind, n in outcomes if kind == "ok")
    assert store.head("p", "s") == rev(winner) and len(store.list("p", "s")) == 1


def test_separate_processes_racing_on_one_head_produce_exactly_one_winner(store):
    script = ("import sys; sys.path.insert(0, %r)\n"
              "from revision_store import RevisionStore, StaleHead\n"
              "s = RevisionStore(sys.argv[1])\n"
              "try:\n s.commit('p', 's', '%%012x' %% int(sys.argv[2]), {'a.json': b'{}'}, expected_head=None); print('ok')\n"
              "except StaleHead: print('stale')\n") % str(ROOT)
    procs = [subprocess.Popen([sys.executable, "-c", script, str(store.root), str(n)], stdout=subprocess.PIPE, text=True)
             for n in range(1, 5)]
    results = sorted(p.communicate(timeout=60)[0].strip() for p in procs)
    assert results == ["ok", "stale", "stale", "stale"]
    assert len(store.list("p", "s")) == 1


def test_a_failed_commit_leaves_no_head_no_revision_and_no_files_rows(store, monkeypatch):
    def explode(*args, **kwargs):
        raise RuntimeError("falha no meio da transação")

    monkeypatch.setattr(store, "_ensure_blobs", explode)
    with pytest.raises(RuntimeError):
        store.commit("p", "s", rev(1), small(1))
    monkeypatch.undo()
    assert store.head("p", "s") is None and store.list("p") == []
    assert store.stats()["files"] == 0
    store.commit("p", "s", rev(1), small(1))  # the same id is free to use


def test_duplicate_revision_unknown_parent_and_bad_source_are_refused_without_effects(store, tmp_path):
    store.commit("p", "s", rev(1), small(1))
    with pytest.raises(RevisionExists):
        store.commit("p", "s", rev(1), small(2))
    with pytest.raises(UnknownRevision):
        store.commit("p", "s", rev(2), small(2), parent=rev(9))
    with pytest.raises(ValueError):
        store.commit("p", "s", rev(2), {"a.json": tmp_path / "nao-existe"})
    link = tmp_path / "link"
    link.symlink_to(tmp_path)
    with pytest.raises(ValueError):
        store.commit("p", "s", rev(2), {"a.json": link})
    assert store.head("p", "s") == rev(1) and len(store.list("p", "s")) == 1


@pytest.mark.parametrize("bad", ["../x", "/x", "a//b", "a/./b", "a\\b", "", "a/\x00"])
def test_unsafe_file_paths_are_refused(store, bad):
    with pytest.raises(ValueError):
        store.commit("p", "s", rev(1), {bad: b"x"})


def test_names_and_path_shapes_are_validated(store):
    for args in (("P", "s", rev(1)), ("p", "../s", rev(1)), ("p", "s", "xyz")):
        with pytest.raises(ValueError):
            store.commit(*args, small(1))
    with pytest.raises(ValueError):
        store.commit("p", "s", rev(1), {})
    with pytest.raises(ValueError):
        store.commit("p", "s", rev(1), {"video": b"x", "video/scene.mp4": b"y"})


# ---------------------------------------------------- storage: inline and disk
def test_small_files_live_in_the_database_and_large_ones_on_disk_with_the_same_hash(store):
    data_small = json.dumps({"k": "v" * 50_000}).encode()
    data_big = os.urandom(INLINE_LIMIT + 1)
    exact = os.urandom(INLINE_LIMIT)
    record = store.commit("p", "s", rev(1), {"small.json": data_small, "big.bin": data_big, "exact.bin": exact})
    assert record.files["small.json"].sha256 == sha(data_small)
    assert record.files["big.bin"].sha256 == sha(data_big)
    on_disk = object_files(store)
    assert [p.parent.name + p.name for p in on_disk] == [sha(data_big)]  # the limit is inclusive: exact stays inline
    stats = store.stats()
    assert (stats["objects_inline"], stats["objects_on_disk"]) == (2, 1)
    for name, data in (("small.json", data_small), ("big.bin", data_big), ("exact.bin", exact)):
        assert store.read_file("p", "s", rev(1), name) == data


def test_compressible_small_content_is_stored_compressed_and_incompressible_as_is(store):
    store.commit("p", "s", rev(1), {"text.json": b"abc" * 30_000, "noise.bin": os.urandom(5000)})
    stats = store.stats()
    assert stats["stored_bytes"] < stats["logical_bytes"] // 4
    con = sqlite3.connect(store.db_path)
    codecs = dict(con.execute("SELECT size, codec FROM blobs").fetchall())
    con.close()
    assert codecs[90_000] == "zlib" and codecs[5000] == "raw"


def test_a_revision_made_only_of_small_files_creates_no_files_on_disk(store):
    store.commit("p", "s", rev(1), {f"f{i}.json": f'{{"i":{i}}}'.encode() for i in range(5)})
    assert object_files(store) == []


def test_identical_content_is_stored_once_across_revisions(store):
    big = os.urandom(INLINE_LIMIT * 2)
    for n in (1, 2, 3):
        store.commit("p", "s", rev(n), {"scene.json": b"{}", "poses.json": b"p" * 1000, "video.bin": big})
    stats = store.stats()
    assert (stats["files"], stats["objects_on_disk"], stats["objects_inline"]) == (9, 1, 2)
    assert stats["logical_bytes"] == 3 * (2 + 1000 + len(big))
    assert stats["stored_bytes"] < stats["logical_bytes"] // 2
    assert len(object_files(store)) == 1
    assert len({store.get("p", "s", rev(n)).manifest_sha256 for n in (1, 2, 3)}) == 1


def test_path_sources_are_streamed_and_hashed_from_the_copy(store, tmp_path):
    source = tmp_path / "video.bin"
    data = os.urandom(INLINE_LIMIT * 3 + 17)
    source.write_bytes(data)
    store.commit("p", "s", rev(1), {"video/scene.mp4": source, "scene.json": tmp_path / "video.bin"})
    source.write_bytes(b"changed afterwards")
    assert store.read_file("p", "s", rev(1), "video/scene.mp4") == data


# -------------------------------------------------------------------- attach
def test_attach_adds_derived_files_keeps_core_immutable_and_replaces_only_on_request(store):
    store.commit("p", "s", rev(1), small(1))
    record = store.attach("p", "s", rev(1), {"video/scene.mp4": b"v1"})
    assert record.files["video/scene.mp4"].kind == "derived"
    assert record.files["scene.json"].kind == "core"
    assert record.manifest_sha256 == store.get("p", "s", rev(1)).manifest_sha256
    store.attach("p", "s", rev(1), {"video/scene.mp4": b"v1"})  # same content: idempotent
    with pytest.raises(ImmutableRevision):
        store.attach("p", "s", rev(1), {"video/scene.mp4": b"v2"})
    with pytest.raises(ImmutableRevision):
        store.attach("p", "s", rev(1), {"scene.json": b"{}"}, replace=True)
    store.attach("p", "s", rev(1), {"video/scene.mp4": b"v2"}, replace=True)
    assert store.read_file("p", "s", rev(1), "video/scene.mp4") == b"v2"
    with pytest.raises(UnknownRevision):
        store.attach("p", "s", rev(9), {"a": b"x"})
    with pytest.raises(ValueError):
        store.attach("p", "s", rev(1), {"video": b"x"})  # 'video' is already a folder
    assert store.head("p", "s") == rev(1)  # attach never moves the head


# ------------------------------------------------- recovery: verify, repair, copy
def test_materialize_rebuilds_the_legacy_folder_byte_for_byte(store, tmp_path):
    big = os.urandom(INLINE_LIMIT + 5)
    files = {"revision.json": b'{"a":1}', "scene.json": b"{}", "video/scene.mp4": big, "depth/latest.json": b"{}"}
    store.commit("p", "s", rev(1), files, created_at="2026-01-02T03:04:05.000000+00:00")
    out = store.materialize("p", "s", rev(1), tmp_path / "out" / rev(1))
    assert {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()} == files
    stamp = (out / "revision.json").stat().st_mtime
    assert abs(stamp - 1767323045) < 1  # not "now": a restored old revision must not look like the newest
    with pytest.raises(FileExistsError):
        store.materialize("p", "s", rev(1), out)
    assert not any(p.name.startswith(".restoring-") for p in out.parent.iterdir())


def test_verify_finds_missing_and_tampered_objects_and_materialize_refuses_them(store, tmp_path):
    big_a, big_b = os.urandom(INLINE_LIMIT + 1), os.urandom(INLINE_LIMIT + 2)
    store.commit("p", "s", rev(1), {"a.bin": big_a, "b.bin": big_b, "scene.json": b"{}"})
    assert store.verify("p", "s").ok
    path_a, path_b = (store._object(sha(x)) for x in (big_a, big_b))
    path_a.write_bytes(big_a[:-1] + bytes([big_a[-1] ^ 1]))  # same size, one bit flipped
    path_b.unlink()
    shallow, deep = store.verify("p", "s", deep=False), store.verify("p", "s")
    assert shallow.missing == [f"s/{rev(1)}:b.bin"] and shallow.corrupt == []  # shallow cannot see a same-size flip
    assert deep.corrupt == [f"s/{rev(1)}:a.bin"] and deep.missing == [f"s/{rev(1)}:b.bin"] and not deep.ok
    with pytest.raises(CorruptRevision):
        store.read_file("p", "s", rev(1), "a.bin")
    with pytest.raises(CorruptRevision):
        store.materialize("p", "s", rev(1), tmp_path / "restore")
    assert not (tmp_path / "restore").exists()
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".restoring-")] == []


def test_a_damaged_head_pointer_is_reported_and_repaired(store):
    store.commit("p", "s", rev(1), small(1), created_at="2026-01-01T00:00:00.000000+00:00")
    store.commit("p", "s", rev(2), small(2), created_at="2026-01-02T00:00:00.000000+00:00")
    con = sqlite3.connect(store.db_path)
    con.execute("UPDATE scenes SET head_revision='ffffffffffff'")
    con.commit()
    con.close()
    assert not store.verify("p", "s").head_ok
    assert store.repair_head("p", "s") == rev(2) and store.verify("p", "s").ok


# ------------------------------------------------------------------------- gc
def test_gc_dry_run_deletes_nothing_and_a_real_sweep_removes_only_unreferenced_old_content(store):
    big_old, big_new = os.urandom(INLINE_LIMIT + 1), os.urandom(INLINE_LIMIT + 2)
    store.commit("p", "s", rev(1), {"scene.json": b"{}"})
    store.attach("p", "s", rev(1), {"video/scene.mp4": big_old, "depth/x.json": b"old"})
    store.attach("p", "s", rev(1), {"video/scene.mp4": big_new, "depth/x.json": b"new"}, replace=True)
    kept = store.gc(grace_seconds=3600, dry_run=False)  # just unreferenced: protected for readers still holding the old record
    assert (kept.removed_objects, kept.kept_young) == (0, 2)
    preview = store.gc(grace_seconds=0)  # dry run is the default
    assert preview.dry_run and preview.removed_objects == 2 and store._object(sha(big_old)).is_file()
    done = store.gc(grace_seconds=0, dry_run=False)
    assert done.removed_objects == 2 and done.removed_bytes == len(big_old) + 3
    assert not store._object(sha(big_old)).exists() and store._object(sha(big_new)).is_file()
    assert store.verify("p", "s").ok
    assert store.read_file("p", "s", rev(1), "depth/x.json") == b"new"


def test_gc_removes_old_orphan_objects_of_a_commit_that_never_finished_but_keeps_young_ones(store):
    store.commit("p", "s", rev(1), small(1))
    old, young = os.urandom(INLINE_LIMIT + 1), os.urandom(INLINE_LIMIT + 2)
    for data in (old, young):
        path = store._object(sha(data))
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
    os.utime(store._object(sha(old)), (1, 1))
    report = store.gc(grace_seconds=60, dry_run=False)
    assert (report.removed_objects, report.kept_young) == (1, 1)
    assert not store._object(sha(old)).exists() and store._object(sha(young)).exists()


def test_a_commit_restores_an_object_gc_removed_between_writing_and_locking(store, monkeypatch):
    big = os.urandom(INLINE_LIMIT + 1)
    store.commit("p", "s", rev(1), {"video.bin": big})
    store.attach("p", "s", rev(1), {"extra.bin": big})
    prepare = store._prepare

    def prepare_then_gc_wins(files):
        prepared = prepare(files)
        for blob in prepared.values():
            store._object(blob.sha256).unlink(missing_ok=True)  # gc ran after the object was written
        return prepared

    monkeypatch.setattr(store, "_prepare", prepare_then_gc_wins)
    store.commit("p", "s", rev(2), {"video.bin": big}, parent=rev(1))
    monkeypatch.undo()
    assert store.read_file("p", "s", rev(2), "video.bin") == big
    assert store.verify("p", "s").ok


def test_readers_keep_working_while_another_connection_commits_and_collects(store):
    store.commit("p", "s", rev(1), {"scene.json": b"{}", "big.bin": os.urandom(INLINE_LIMIT + 1)})
    errors, stop = [], threading.Event()

    def reader():
        mine = RevisionStore(store.root)
        while not stop.is_set():
            try:
                mine.read_file("p", "s", rev(1), "big.bin")
                mine.read_file("p", "s", rev(1), "scene.json")
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

    threads = [threading.Thread(target=reader) for _ in range(3)]
    [t.start() for t in threads]
    for n in range(2, 12):
        store.commit("p", "s", rev(n), {"scene.json": b'{"n":%d}' % n}, parent=rev(n - 1))
        store.gc(grace_seconds=0, dry_run=False)
    stop.set()
    [t.join() for t in threads]
    assert errors == [] and store.verify("p", "s").ok


# ------------------------------------------------------------ legacy migration
def legacy(tmp_path: Path) -> Path:
    """workspace/<project>/<scene>/revisions/<rev>/ in the layout server.py publishes."""
    workspace = tmp_path / "workspace"

    def make(project, scene, number, created, parent=None, extra=None, mtime=None):
        folder = workspace / project / scene / "revisions" / rev(number)
        (folder / "preview").mkdir(parents=True)
        meta = {"project": project, "scene_id": scene, "revision": rev(number), "parent_revision": parent and rev(parent),
                "created_at": created}
        (folder / "revision.json").write_text(json.dumps(meta))
        (folder / "scene.json").write_text(json.dumps({"name": f"cena-{number}"}))
        (folder / "scene.html").write_text("<html>" + "x" * 3000 + str(number) + "</html>")
        (folder / "preview" / "preview.png").write_bytes(b"png" * 100)
        for name, data in (extra or {}).items():
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(data)
        if mtime is not None:
            os.utime(folder / "revision.json", ns=(mtime, mtime))

    make("p", "a", 1, "2026-01-01T00:00:00.000000+00:00", mtime=1_000_000_000)
    make("p", "a", 2, "2026-01-02T00:00:00.000000+00:00", parent=1, mtime=3_000_000_000,
         extra={"video/scene.mp4": os.urandom(INLINE_LIMIT + 9)})
    make("p", "a", 3, "2026-01-03T00:00:00.000000+00:00", parent=2, mtime=2_000_000_000)  # newest created_at, older mtime
    make("p", "b", 4, "2026-02-01T00:00:00.000000+00:00", mtime=5_000_000_000)
    return workspace


def tree_state(root: Path) -> dict:
    return {p.relative_to(root).as_posix(): (p.stat().st_mtime_ns, sha(p.read_bytes()))
            for p in sorted(root.rglob("*")) if p.is_file()}


def test_import_tree_migrates_every_revision_without_touching_the_legacy_folders(store, tmp_path):
    workspace = legacy(tmp_path)
    before = tree_state(workspace)
    report = store.import_tree(workspace)
    assert tree_state(workspace) == before
    assert sorted(report.imported) == [f"p/a/{rev(1)}", f"p/a/{rev(2)}", f"p/a/{rev(3)}", f"p/b/{rev(4)}"]
    assert report.errors == [] and report.conflicts == [] and report.updated == []
    assert [r.revision for r in store.list("p", "a")] == [rev(1), rev(2), rev(3)]
    record = store.get("p", "a", rev(2))
    assert record.parent_revision == rev(1) and record.metadata["created_at"].startswith("2026-01-02")
    assert record.files["video/scene.mp4"].kind == "derived" and record.files["scene.json"].kind == "core"
    assert record.source_mtime_ns == 3_000_000_000
    assert all(store.verify("p", scene).ok for scene in ("a", "b"))
    for number in (1, 2, 3):  # the migrated history rebuilds the same folder
        out = store.materialize("p", "a", rev(number), tmp_path / "back" / rev(number))
        original = workspace / "p" / "a" / "revisions" / rev(number)
        assert {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()} == \
               {p.relative_to(original).as_posix(): p.read_bytes() for p in original.rglob("*") if p.is_file()}


def test_import_head_follows_the_legacy_mtime_rule_and_reports_divergence_with_created_at(store, tmp_path):
    workspace = legacy(tmp_path)
    report = store.import_tree(workspace)
    assert store.head("p", "a") == rev(2)  # newest mtime, as server.latest_revision() would pick
    assert report.heads == {"p/a": rev(2), "p/b": rev(4)}
    assert report.divergent_heads == {"p/a": {"legacy_mtime": rev(2), "created_at": rev(3)}}
    other = RevisionStore(tmp_path / "by-created")
    other.import_tree(workspace, head_order="created_at")
    assert other.head("p", "a") == rev(3)
    assert [r.revision for r in other.list("p", "a")] == [rev(1), rev(2), rev(3)]


def test_import_is_idempotent_picks_up_new_derived_files_and_flags_core_conflicts(store, tmp_path):
    workspace = legacy(tmp_path)
    store.import_tree(workspace)
    again = store.import_tree(workspace)
    assert again.imported == [] and len(again.skipped) == 4
    folder = workspace / "p" / "a" / "revisions" / rev(1)
    (folder / "video").mkdir()
    (folder / "video" / "scene.mp4").write_bytes(b"rendered later")
    (workspace / "p" / "a" / "revisions" / rev(3) / "scene.json").write_text('{"name": "mudou"}')
    third = store.import_tree(workspace)
    assert third.updated == [f"p/a/{rev(1)}"] and third.conflicts == [f"p/a/{rev(3)}"]
    assert store.read_file("p", "a", rev(1), "video/scene.mp4") == b"rendered later"
    assert json.loads(store.read_file("p", "a", rev(3), "scene.json")) == {"name": "cena-3"}  # the original stays


def test_import_never_takes_the_head_over_from_a_native_commit_and_skips_junk(store, tmp_path):
    workspace = legacy(tmp_path)
    store.import_tree(workspace, "p")
    store.commit("p", "a", rev(10), small(10), parent=rev(2), expected_head=rev(2))
    (workspace / "p" / "a" / "revisions" / ".building-x").mkdir()
    (workspace / "p" / "a" / "revisions" / "not-a-revision").mkdir()
    broken = workspace / "p" / "a" / "revisions" / rev(11)
    broken.mkdir()
    (broken / "revision.json").write_text("{not json")
    (workspace / "p" / "a" / "revisions" / rev(1) / "scene-link.json").symlink_to(workspace / "p" / "b")
    report = store.import_tree(workspace)
    assert store.head("p", "a") == rev(10)
    assert len(report.errors) == 1 and rev(11) in report.errors[0]
    assert "scene-link.json" not in store.get("p", "a", rev(1)).files


def test_native_commits_after_an_import_chain_onto_the_migrated_history(store, tmp_path):
    store.import_tree(legacy(tmp_path))
    store.commit("p", "a", rev(20), small(20), parent=rev(2), expected_head=rev(2))
    assert [r.revision for r in store.lineage("p", "a", rev(20))] == [rev(1), rev(2), rev(20)]
    with pytest.raises(StaleHead):
        store.commit("p", "a", rev(21), small(21), expected_head=rev(2))


# ------------------------------------------------- legacy html: head | data | tail
def page(n: int, tail: bytes | None = None) -> bytes:
    head = b"<!doctype html>\n<html><head><style>" + b"a{b:c}" * 500 + b"</style></head><body>"
    data = b'<script id="scene-spec" type="application/json">{"n":%d}</script>\n<script>window.lowPolyLocalVehicles={};</script>\n' % n
    tail = tail if tail is not None else b"<script>" + b"var engine=1;" * 30_000 + b"</script>\n</body></html>\n"
    return head + data + tail


def test_pages_with_the_build_layout_share_one_stored_bundle_and_rebuild_byte_for_byte(store, tmp_path):
    pages = {n: page(n) for n in (1, 2, 3)}
    for n, html in pages.items():
        store.commit("p", "s", rev(n), {"scene.html": html, "scene.json": b"{}"})
    stats = store.stats()
    assert stats["files_split"] == 3 and stats["objects_on_disk"] == 1  # the bundle, once
    assert stats["stored_bytes"] < stats["logical_bytes"] // 2 and len(object_files(store)) == 1
    for n, html in pages.items():
        assert store.get("p", "s", rev(n)).files["scene.html"].sha256 == sha(html)
        assert store.read_file("p", "s", rev(n), "scene.html") == html
        out = store.materialize("p", "s", rev(n), tmp_path / f"out{n}")
        assert (out / "scene.html").read_bytes() == html
    assert store.verify("p", "s").ok
    assert store.get("p", "s", rev(1)).manifest_sha256 != store.get("p", "s", rev(2)).manifest_sha256


def test_html_without_the_markers_small_html_and_other_extensions_are_stored_whole(store):
    store.commit("p", "s", rev(1), {
        "plain.html": b"<html>" + os.urandom(100_000) + b"</html>",  # big, no markers
        "tiny.html": page(1)[:100],  # below the split threshold
        "page.txt": page(2),  # same bytes, not an .html path
    })
    assert store.stats()["files_split"] == 0
    assert store.read_file("p", "s", rev(1), "page.txt") == page(2)


def test_damage_to_a_shared_part_is_reported_for_every_page_that_uses_it(store, tmp_path):
    store.commit("p", "s", rev(1), {"scene.html": page(1)})
    store.commit("p", "s", rev(2), {"scene.html": page(2)}, parent=rev(1))
    bundle = next(iter(object_files(store)))
    bundle.write_bytes(bundle.read_bytes()[:-1] + b"!")
    report = store.verify("p", "s")
    assert sorted(report.corrupt) == [f"s/{rev(1)}:scene.html", f"s/{rev(2)}:scene.html"] and not report.ok
    for n in (1, 2):
        with pytest.raises(CorruptRevision):
            store.read_file("p", "s", rev(n), "scene.html")
    bundle.unlink()
    assert len(store.verify("p", "s", deep=False).missing) == 2
    with pytest.raises(CorruptRevision):
        store.materialize("p", "s", rev(1), tmp_path / "x")


def test_gc_keeps_the_shared_bundle_while_any_page_uses_it_and_collects_replaced_parts(store):
    store.commit("p", "s", rev(1), {"scene.json": b"{}"})
    store.attach("p", "s", rev(1), {"video/old.html": page(1)})
    store.commit("p", "s", rev(2), {"scene.html": page(2)}, parent=rev(1))
    store.attach("p", "s", rev(1), {"video/old.html": page(3)}, replace=True)
    done = store.gc(grace_seconds=0, dry_run=False)
    assert done.removed_objects == 2  # the replaced page and its own data part; head and bundle are shared
    assert len(object_files(store)) == 1 and store.verify("p", "s").ok
    assert store.read_file("p", "s", rev(2), "scene.html") == page(2)
    assert store.read_file("p", "s", rev(1), "video/old.html") == page(3)


def test_a_commit_restores_a_bundle_gc_removed_before_the_lock_even_for_a_known_page(store, monkeypatch):
    store.commit("p", "s", rev(1), {"scene.html": page(1)})
    store.attach("p", "s", rev(1), {"video/extra.bin": b"x"})
    prepare = store._prepare

    def prepare_then_gc_wins(files):
        prepared = prepare(files)
        for path in object_files(store):
            path.unlink()
        return prepared

    monkeypatch.setattr(store, "_prepare", prepare_then_gc_wins)
    store.commit("p", "s", rev(2), {"scene.html": page(1)}, parent=rev(1))
    monkeypatch.undo()
    assert store.verify("p", "s").ok and store.read_file("p", "s", rev(2), "scene.html") == page(1)


def test_migrating_legacy_pages_splits_them_too(store, tmp_path):
    workspace = legacy(tmp_path)
    for n in (1, 2, 3):
        (workspace / "p" / "a" / "revisions" / rev(n) / "scene.html").write_bytes(page(n))
    store.import_tree(workspace)
    assert store.stats()["files_split"] == 3
    assert store.read_file("p", "a", rev(2), "scene.html") == page(2)


# ----------------------------------------------- verify: manifest of the core
def test_verify_recomputes_the_core_manifest(store):
    store.commit("p", "s", rev(1), small(1))
    store.commit("p", "s", rev(2), small(2), parent=rev(1))
    assert store.verify("p", "s").manifest_mismatch == []
    con = sqlite3.connect(store.db_path)
    con.execute("UPDATE revisions SET manifest_sha256=? WHERE revision=?", ("0" * 64, rev(2)))
    con.commit()
    con.close()
    report = store.verify("p", "s")
    assert report.manifest_mismatch == [f"s/{rev(2)}"] and not report.ok
    assert store.verify("p", "s", rev(1)).ok  # a single revision is judged on its own


def test_attached_files_do_not_change_the_core_manifest(store):
    store.commit("p", "s", rev(1), small(1))
    store.attach("p", "s", rev(1), {"video/scene.mp4": b"v"})
    assert store.verify("p", "s").ok


# ------------------------------------------------------- import: external roots
def test_import_project_takes_any_folder_under_the_given_slug(store, tmp_path):
    workspace = legacy(tmp_path)
    external = tmp_path / "Meu Projeto Externo (2026)"
    (workspace / "p").rename(external)
    report = store.import_project(external, "externo")
    assert len(report.imported) == 4 and report.errors == []
    assert store.scenes("externo") == ["a", "b"] and store.head("externo", "a") == rev(2)
    assert store.list("p") == []
    assert store.import_project(external, "externo").imported == []  # idempotent
    assert store.import_tree(workspace).imported == []  # the odd folder name is no business of import_tree


def test_import_project_refuses_a_symlinked_root_a_missing_root_and_a_bad_slug(store, tmp_path):
    workspace = legacy(tmp_path)
    link = tmp_path / "link"
    link.symlink_to(workspace / "p")
    with pytest.raises(ValueError):
        store.import_project(link, "externo")
    with pytest.raises(ValueError):
        store.import_project(tmp_path / "nao-existe", "externo")
    with pytest.raises(ValueError):
        store.import_project(workspace / "p", "Nome Inválido")
    assert store.list("externo") == []


# ----------------------------------------------- import: created_at and unsafe files
def test_missing_or_invalid_created_at_falls_back_to_the_utc_mtime_of_revision_json(store, tmp_path):
    workspace = tmp_path / "ws"
    for n, content in ((1, {"revision": rev(1)}), (2, {"revision": rev(2), "created_at": "ontem de manhã"}),
                       (3, {"revision": rev(3), "created_at": "2026-05-06T07:08:09.000000+00:00"})):
        folder = workspace / "p" / "s" / "revisions" / rev(n)
        folder.mkdir(parents=True)
        (folder / "revision.json").write_text(json.dumps(content))
        (folder / "scene.json").write_text("{}")
        os.utime(folder / "revision.json", ns=(1_700_000_000_000_000_000 + n * 10**9,) * 2)
    report = store.import_tree(workspace)
    assert report.errors == [] and len(report.warnings) == 2
    assert store.get("p", "s", rev(1)).created_at == "2023-11-14T22:13:21.000000+00:00"
    assert store.get("p", "s", rev(2)).created_at == "2023-11-14T22:13:22.000000+00:00"
    assert store.get("p", "s", rev(3)).created_at == "2026-05-06T07:08:09.000000+00:00"
    assert [r.revision for r in store.list("p", "s")] == [rev(1), rev(2), rev(3)]


def test_an_invalid_parent_is_dropped_with_a_warning_instead_of_losing_the_revision(store, tmp_path):
    workspace = legacy(tmp_path)
    marker = workspace / "p" / "b" / "revisions" / rev(4) / "revision.json"
    meta = json.loads(marker.read_text())
    marker.write_text(json.dumps({**meta, "parent_revision": "../../etc"}))
    report = store.import_tree(workspace)
    assert store.get("p", "b", rev(4)).parent_revision is None
    assert any("parent_revision" in warning for warning in report.warnings)


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs named pipes")
def test_revision_json_that_is_a_symlink_or_a_pipe_is_refused_without_being_read(store, tmp_path):
    workspace = tmp_path / "ws"
    for n in (1, 2, 3):
        (workspace / "p" / "s" / "revisions" / rev(n)).mkdir(parents=True)
        (workspace / "p" / "s" / "revisions" / rev(n) / "scene.json").write_text("{}")
    pipe = tmp_path / "pipe"
    os.mkfifo(pipe)  # reading it would block forever
    secret = tmp_path / "secret.json"
    secret.write_text(json.dumps({"created_at": "2026-01-01T00:00:00.000000+00:00"}))
    (workspace / "p" / "s" / "revisions" / rev(1) / "revision.json").symlink_to(pipe)
    (workspace / "p" / "s" / "revisions" / rev(2) / "revision.json").symlink_to(secret)
    os.mkfifo(workspace / "p" / "s" / "revisions" / rev(3) / "revision.json")
    report = store.import_tree(workspace)
    assert store.list("p", "s") == [] and report.imported == []
    assert sum("vínculo simbólico" in e for e in report.errors) == 2
    assert sum("arquivo regular" in e for e in report.errors) == 1


def test_planning_snapshot_reads_inline_and_external_content_without_sidecars(store):
    from revision_store import planning_snapshot

    content = {"scene.json": b"{}", "large.bin": b"q" * (INLINE_LIMIT + 1)}
    store.commit("p", "s", rev(1), content)

    def tree():
        return {str(p): p.read_bytes() if p.is_file() else None for p in store.root.rglob("*")}

    original = tree()
    with planning_snapshot(store.root) as reader:
        assert reader.head("p", "s") == rev(1)
        for name, value in content.items():
            assert reader.read_file("p", "s", rev(1), name) == value
        with pytest.raises(RevisionStoreError, match="leitura"):
            reader.commit("p", "s", rev(2), {"large.bin": b"x" * (INLINE_LIMIT + 2)})
        assert tree() == original
    assert tree() == original
    store.commit("p", "s", rev(2), small(2), expected_head=rev(1))


@pytest.mark.parametrize("mode", ["html", "inline", "external", "binary"])
def test_reuse_checks_the_stored_representation(tmp_path, mode):
    # The digest is independent of the caller's split and inline policy.
    root = tmp_path / "history"
    html = page(1)
    old = RevisionStore(root, inline_limit=len(html) if mode == "inline" else 2000)
    name = "scene.html" if mode in ("html", "binary") else "archive.bin"
    old.commit("p", "a", rev(1), {name: html})
    before = old.stats(), object_files(old)
    store = RevisionStore(root, inline_limit=2000)
    dest = "archive.bin" if mode == "binary" else "scene.html"
    store.commit("p", "b", rev(2), {dest: html})
    assert store.read_file("p", "b", rev(2), dest) == html
    assert store.stats()["stored_bytes"] == before[0]["stored_bytes"] and object_files(store) == before[1]
    assert store.gc(grace_seconds=0, dry_run=False).removed_objects == 0
    assert store.verify("p", "a").ok and store.verify("p", "b").ok


@pytest.mark.parametrize("damage", ["order", "gap", "duplicate", "length", "swap", "bit", "short", "absent"])
def test_commit_checks_shared_html_before_moving_head(store, damage):
    html = page(1)
    store.commit("p", "a", rev(1), small(1))
    store.commit("p", "b", rev(2), {"scene.html": html})
    with sqlite3.connect(store.db_path) as con:
        if damage == "order":
            con.execute("UPDATE blob_parts SET idx=3 WHERE idx=0")
        elif damage == "gap":
            con.execute("DELETE FROM blob_parts WHERE idx=1")
        elif damage == "duplicate":
            con.execute("INSERT INTO blob_parts SELECT parent_sha256,3,part_sha256,size FROM blob_parts WHERE idx=0")
        elif damage == "length":
            con.execute("UPDATE blob_parts SET size=size+1 WHERE idx=1")
        elif damage == "swap":
            # Positions remain contiguous. Only a check of the assembled bytes catches this.
            con.execute("UPDATE blob_parts SET idx=9 WHERE idx=0")
            con.execute("UPDATE blob_parts SET idx=0 WHERE idx=1")
            con.execute("UPDATE blob_parts SET idx=1 WHERE idx=9")
        else:
            bundle, = object_files(store)
            data = bundle.read_bytes()
            if damage == "absent":
                bundle.unlink()
            else:
                bundle.write_bytes(data[:-1] + (b"!" if damage == "bit" else b""))
    con.close()
    before = {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()}
    for dest in ["archive.bin", "scene.html"]:
        with pytest.raises(CorruptRevision):
            store.commit("p", "a", rev(3), {"new.bin": b"y" * (INLINE_LIMIT + 1), dest: html},
                         parent=rev(1), expected_head=rev(1))
        store = RevisionStore(store.root)
        assert store.head("p", "a") == rev(1) and store.verify("p", "a").ok
        assert len(store.list("p")) == 2
        assert {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()} == before


@pytest.mark.parametrize("kind", ["raw", "zlib", "external"])
def test_reuse_checks_inline_and_external_payload_under_write_lock(store, kind, monkeypatch):
    data = {"raw": b"abc", "zlib": b"abc" * 100, "external": b"abc" * INLINE_LIMIT}[kind]
    store.commit("p", "s", rev(1), {"file": data})
    prepare = store._prepare

    def damage_after_prepare(files):
        blobs = prepare(files)
        if kind == "external":
            store._object(sha(data)).write_bytes(data[:-1] + b"!")
        else:
            with sqlite3.connect(store.db_path) as db:
                assert db.execute("UPDATE blobs SET data=x'010203' WHERE codec=?", (kind,)).rowcount == 1
            db.close()
        return blobs

    monkeypatch.setattr(store, "_prepare", damage_after_prepare)
    with pytest.raises(CorruptRevision):
        store.commit("p", "s", rev(2), {"file": data}, parent=rev(1))
    assert store.head("p", "s") == rev(1) and len(store.list("p")) == 1
    assert not store.verify("p", "s").ok


@pytest.mark.parametrize("damage", ["missing", "empty", "invalid", "unrelated"])
def test_index_loss_never_reinitializes_existing_store(store, damage):
    store.commit("p", "s", rev(1), {"video": b"a" * (INLINE_LIMIT + 1)})
    if damage == "missing":
        store.db_path.unlink()
    elif damage == "unrelated":
        store.db_path.unlink()
        with sqlite3.connect(store.db_path) as con:
            con.execute("CREATE TABLE other (id INTEGER)")
        con.close()
    else:
        store.db_path.write_bytes(b"" if damage == "empty" else b"bad" * 100)
    before = {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()}
    for _ in range(2):
        with pytest.raises(RevisionStoreError):
            store.commit("p", "s", rev(2), small(2))
        with pytest.raises(RevisionStoreError):
            RevisionStore(store.root)
        assert {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()} == before


def test_concurrent_initialization_of_new_store(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    root = tmp_path / "history"
    barrier = threading.Barrier(8)
    def first_open(n):
        barrier.wait(timeout=10)
        return RevisionStore(root).commit("p", "s", rev(n), small(n))
    with ThreadPoolExecutor(max_workers=8) as executor:
        records = list(executor.map(first_open, range(8)))
    assert sorted(r.seq for r in records) == list(range(1, 9))
    assert RevisionStore(root).verify("p", "s").ok


@pytest.mark.parametrize("kind", ["raw", "zlib", "external", "html", "part", "tail"])
def test_missing_live_blob_is_not_recreated(store, kind):
    html = page(1)
    name = "scene.html" if kind in ("html", "part", "tail") else "file"
    content = {"raw": b"abc", "zlib": b"abc" * 100, "external": b"x" * (INLINE_LIMIT + 1)}.get(kind, html)
    store.commit("p", "s", rev(1), {name: content})
    store.commit("p", "s", rev(2), small(2), parent=rev(1))
    with sqlite3.connect(store.db_path) as db:
        digest = sha(content)
        if kind in ("part", "tail"):
            digest = db.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256=? AND idx=?",
                                (digest, 0 if kind == "part" else 2)).fetchone()[0]
        assert db.execute("DELETE FROM blobs WHERE sha256=?", (digest,)).rowcount == 1
    db.close()
    original = {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()}
    # Damage in an older revision must also block a repair from another scene.
    candidate = {name: page(2) if kind in ("part", "tail") else content}
    with pytest.raises(CorruptRevision):
        store.commit("p", "other", rev(3), candidate)
    with pytest.raises(CorruptRevision):
        store.attach("p", "s", rev(2), {"extra/" + name: content})
    assert store.head("p", "other") is None and store.head("p", "s") == rev(2)
    assert not store.verify("p", "s", rev(1)).ok and store.verify("p", "s", rev(2)).ok
    assert original == {p: p.read_bytes() for p in store.root.rglob("*") if p.is_file()}


@pytest.mark.parametrize("piece", [False, True])
@pytest.mark.parametrize("codec", ["raw", "zlib"])
@pytest.mark.parametrize("wrong", ["'abc'", "123", "CAST(x'ff' AS TEXT)"])
def test_inline_storage_class_must_be_blob(store, piece, codec, wrong):
    html = page(1)
    name = "scene.html" if piece else "file"
    content = html if piece else (b"abc" if codec == "raw" else b"x" * 128)
    store.commit("p", "s", rev(1), {name: content})
    with sqlite3.connect(store.db_path) as db:
        digest = sha(content)
        if piece:
            digest = db.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256=? AND idx=0",
                                (digest,)).fetchone()[0]
        assert db.execute(f"UPDATE blobs SET codec=?,data={wrong} WHERE sha256=?", (codec, digest)).rowcount == 1
    db.close()
    before = store.db_path.read_bytes()
    with pytest.raises(CorruptRevision, match="binário"):
        store.read_file("p", "s", rev(1), name)
    with pytest.raises(CorruptRevision, match="binário"):
        store.commit("p", "s", rev(2), {name: content})
    assert store.head("p", "s") == rev(1) and not store.verify("p", "s").ok
    assert before == store.db_path.read_bytes()


@pytest.mark.parametrize("same_page", [False, True])
@pytest.mark.parametrize("idx", [0, 2])
def test_reuse_piece_collected_while_orphan_html_is_retained(store, idx, same_page):
    store.commit("p", "s", rev(1), small(1))
    store.attach("p", "s", rev(1), {"old.html": page(1)})
    store.attach("p", "s", rev(1), {"old.html": b"replacement"}, replace=True)
    parent = sha(page(1))
    with sqlite3.connect(store.db_path) as db:
        digest = db.execute("SELECT part_sha256 FROM blob_parts WHERE parent_sha256=? AND idx=?",
                            (parent, idx)).fetchone()[0]
        # Expire only the piece. The orphan page is still in its grace period.
        db.execute("UPDATE blobs SET created_at=0 WHERE sha256=?", (digest,))
    db.close()
    assert store.gc(grace_seconds=3600, dry_run=False).removed_objects == 1
    with sqlite3.connect(store.db_path) as db:
        assert db.execute("SELECT 1 FROM blob_parts WHERE part_sha256=?", (digest,)).fetchone()
        assert not db.execute("SELECT 1 FROM blobs WHERE sha256=?", (digest,)).fetchone()
    db.close()
    content = page(1 if same_page else 2)
    store.commit("p", "s", rev(2), {"new.html": content}, parent=rev(1))
    store.gc(grace_seconds=0, dry_run=False)
    assert store.read_file("p", "s", rev(2), "new.html") == content
    assert store.read_file("p", "s", rev(1), "old.html") == b"replacement"
    assert store.verify("p", "s").ok
