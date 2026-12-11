"""Chat artifacts remain revision-scoped and ZIP downloads contain only generated allowlisted files."""

import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from chat_media import StoredArtifacts, archive_revision, collect_artifacts, get_artifact, read_artifact


class ChatMediaTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.revision = self.root / "project" / "scene" / "revisions" / "0123456789ab"
        self.revision.mkdir(parents=True)
        self.write("scene.json", b'{"name":"scene"}')
        self.write("scene.html", b"<!doctype html><title>Self-contained scene</title>")
        self.write("revision.json", b'{"revision":"0123456789ab"}')

    def write(self, relative, value):
        path = self.revision / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)
        return path

    def test_compact_archive_matches_legacy_without_copying_inputs(self):
        self.write("video/scene.mp4", b"video bytes")
        payloads = {file.relative_to(self.revision).as_posix(): file.read_bytes()
                    for file in self.revision.rglob("*") if file.is_file()}
        physical = archive_revision(self.revision)["path"]
        compact = self.root / "compact" / "scene" / "revisions" / self.revision.name
        stored = StoredArtifacts({name: (len(data), hashlib.sha256(data).hexdigest()) for name, data in payloads.items()},
                                 payloads.__getitem__, False)
        self.assertEqual(read_artifact(compact, "viewer-html", stored), payloads["scene.html"])
        self.assertFalse(compact.exists())
        result = archive_revision(compact, stored)["path"]
        self.assertEqual(physical.read_bytes(), result.read_bytes())
        self.assertEqual({path.name for path in compact.iterdir()}, {"downloads"})

    def test_only_explicit_generated_files_and_valid_variants_are_advertised(self):
        variant = "abcdef0123456789abcdef01"
        allowed = {
            "preview-png": ("preview/preview.png", "image/png"),
            "video-mp4": ("video/scene.mp4", "video/mp4"),
            "video-preview-png": ("video/preview.png", "image/png"),
            "prompt-txt": ("prompt.txt", "text/plain"),
            "video-prompt-txt": ("video/prompt.txt", "text/plain"),
            f"depth-preview-{variant}": (f"depth/{variant}/depth.png", "image/png"),
            f"depth-16-{variant}": (f"depth/{variant}/depth-16.png", "image/png"),
            f"depth-metadata-{variant}": (f"depth/{variant}/depth.json", "application/json"),
            f"depth-video-{variant}": (f"depth/{variant}/depth.mp4", "video/mp4"),
            f"chat-preview-{variant}": (f"chat-preview/{variant}/preview.png", "image/png"),
            f"chat-video-{variant}": (f"chat-preview/{variant}/scene.mp4", "video/mp4"),
            f"chat-prompt-{variant}": (f"chat-preview/{variant}/prompt.txt", "text/plain"),
        }
        for relative, _ in allowed.values():self.write(relative, b"exported")
        for relative in (".env", "jobs/job.json", "sessions/cookie", "private.txt", "depth/not-a-variant/depth.png",
                         f"depth/{variant}/private.png", f"chat-preview/{variant}/config.json"):
            self.write(relative, b"private")
        entries = collect_artifacts(self.revision)
        self.assertEqual(set(entries), {"scene-json", "viewer-html", "revision-json", *allowed})
        for key, (relative, mime) in allowed.items():
            self.assertEqual(entries[key]["path"], self.revision / relative)
            self.assertEqual(entries[key]["mimeType"], mime)
            self.assertEqual(entries[key]["size"], 8)
            self.assertEqual(read_artifact(self.revision, key), b"exported")

    def test_licensed_vehicle_viewer_is_local_only_while_baked_outputs_remain_downloadable(self):
        self.write("scene.json", json.dumps({"objects": [{"id": "car", "kind": "library_vehicle",
            "library_asset": "vehicle:Classic Car_1"}]}).encode())
        self.write("video/scene.mp4", b"baked video")
        entries = collect_artifacts(self.revision)
        self.assertNotIn("viewer-html", entries)
        self.assertIn("video-mp4", entries)
        with self.assertRaises(ValueError):
            read_artifact(self.revision, "viewer-html")
        with zipfile.ZipFile(archive_revision(self.revision)["path"]) as archive:
            self.assertNotIn("scene.html", archive.namelist())
            self.assertIn("video/scene.mp4", archive.namelist())

    def test_pathnames_unknown_ids_and_wrong_roots_never_become_file_lookups(self):
        for key in ("../scene.json", "scene.json", "/etc/passwd", "file:///tmp/private", "video-mp4-extra", "", None):
            with self.subTest(key=key), self.assertRaises(ValueError):get_artifact(self.revision, key)
        for folder in (self.root, self.revision.parent, self.revision.parent / "../0123456789ab"):
            with self.subTest(folder=folder), self.assertRaises(ValueError):collect_artifacts(folder)
        self.assertFalse((self.revision/"downloads").exists(), "Listing downloads must not write files")

    def test_symlinks_are_rejected_for_roots_files_variant_directories_and_archives(self):
        outside = self.root/"private";outside.mkdir();(outside/"secret").write_bytes(b"private")
        root_link = self.root/"revision-link";root_link.symlink_to(self.revision, target_is_directory=True)
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):collect_artifacts(root_link)
        self.write("preview/preview.png", b"preview").unlink()
        (self.revision/"preview"/"preview.png").symlink_to(outside/"secret")
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):collect_artifacts(self.revision)
        (self.revision/"preview"/"preview.png").unlink()
        variant = self.revision/"depth"/("a"*24);variant.parent.mkdir();variant.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):collect_artifacts(self.revision)
        variant.unlink()
        destination = self.revision/"downloads";destination.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):archive_revision(self.revision)
        destination.unlink();destination.mkdir();(destination/"project.zip").symlink_to(outside/"secret")
        with self.assertRaisesRegex(ValueError,"vínculos simbólicos"):archive_revision(self.revision)
        self.assertEqual((outside/"secret").read_bytes(),b"private")

    def test_non_regular_artifacts_are_rejected_without_blocking_on_a_fifo(self):
        (self.revision/"scene.html").unlink()
        os.mkfifo(self.revision/"scene.html")
        with self.assertRaisesRegex(ValueError,"arquivo regular"):collect_artifacts(self.revision)

    def test_zip_contains_only_selected_revision_files_and_portable_integrity_manifest(self):
        self.write("preview/preview.png", b"PNG")
        self.write("video/scene.mp4", b"MP4")
        self.write(".env", b"secret")
        self.write("jobs/abcdef/job.json", b"private job info")
        (self.revision.parent/"fedcba987654").mkdir()
        (self.revision.parent/"fedcba987654"/"scene.json").write_bytes(b"private neighbor")
        before = {path:path.read_bytes() for path in self.revision.rglob("*") if path.is_file()}
        result = get_artifact(self.revision,"project-zip")
        self.assertEqual(result["mimeType"],"application/zip")
        self.assertEqual(result["name"],"project-0123456789ab.zip")
        with zipfile.ZipFile(result["path"]) as archive:
            self.assertEqual(set(archive.namelist()), {"scene.json","scene.html","revision.json","preview/preview.png","video/scene.mp4","LOW_POLY_DOWNLOAD.json"})
            manifest = json.loads(archive.read("LOW_POLY_DOWNLOAD.json"))
            for item in manifest["files"]:
                self.assertNotIn(str(self.root),item["path"])
                self.assertEqual(item["sha256"],hashlib.sha256(archive.read(item["path"])).hexdigest())
                info=archive.getinfo(item["path"])
                self.assertEqual(stat.S_IFMT(info.external_attr>>16),stat.S_IFREG)
        self.assertEqual(read_artifact(self.revision,"project-zip"),result["path"].read_bytes())
        self.assertNotIn("project-zip",collect_artifacts(self.revision),"ZIP never archives itself")
        self.assertFalse(list((self.revision/"downloads").glob(".archive-*")))
        for path,value in before.items():self.assertEqual(path.read_bytes(),value)

    def test_cache_uses_contents_not_only_timestamps_and_repairs_corrupt_derived_zip(self):
        first = archive_revision(self.revision)
        archive = first["path"]
        initial = archive.read_bytes()
        initial_mtime = archive.stat().st_mtime_ns
        self.assertEqual(archive_revision(self.revision)["path"].stat().st_mtime_ns,initial_mtime)
        source = self.revision/"scene.json"
        times = source.stat()
        source.write_bytes(b'{"name":"other"}')
        os.utime(source,ns=(times.st_atime_ns,times.st_mtime_ns))
        self.assertNotEqual(archive_revision(self.revision)["path"].read_bytes(),initial)
        archive.write_bytes(b"truncated")
        repaired = archive_revision(self.revision)
        with zipfile.ZipFile(repaired["path"]) as zipped:self.assertEqual(zipped.read("scene.json"),source.read_bytes())
        (archive.parent/"project.zip.json").write_text("broken metadata")
        with zipfile.ZipFile(archive_revision(self.revision)["path"]) as zipped:self.assertIsNone(zipped.testzip())

    def test_failed_or_changing_sources_do_not_replace_previous_valid_archive(self):
        archive = archive_revision(self.revision)["path"]
        before = archive.read_bytes()
        self.write("preview/preview.png",b"new")
        with patch("chat_media._manifest_digest",side_effect=RuntimeError("failure")),self.assertRaises(RuntimeError):
            archive_revision(self.revision)
        self.assertEqual(archive.read_bytes(),before)
        self.assertFalse(list(archive.parent.glob(".archive-*")))

    def test_source_link_swapped_after_listing_cannot_be_read(self):
        outside = self.root/"private";outside.write_bytes(b"private")
        listed = collect_artifacts(self.revision)
        (self.revision/"scene.json").unlink();(self.revision/"scene.json").symlink_to(outside)
        with patch("chat_media.collect_artifacts",return_value=listed),self.assertRaises(ValueError):
            read_artifact(self.revision,"scene-json")

    def test_source_parent_swapped_after_listing_cannot_escape_revision(self):
        self.write("preview/preview.png",b"authorized")
        listed=collect_artifacts(self.revision)
        outside=self.root/"private";outside.mkdir();(outside/"preview.png").write_bytes(b"private")
        (self.revision/"preview").rename(self.revision/"previous-preview")
        (self.revision/"preview").symlink_to(outside,target_is_directory=True)
        with patch("chat_media.collect_artifacts",return_value=listed),self.assertRaises(ValueError):
            read_artifact(self.revision,"preview-png")

    def test_export_replaced_during_archiving_is_retried_as_a_coherent_snapshot(self):
        source=self.write("preview/preview.png",b"old render")
        original=zipfile.ZipFile.open
        changed=[]
        def replace_export(archive,name,mode="r",*args,**kwargs):
            filename=name.filename if isinstance(name,zipfile.ZipInfo) else name
            if mode=="w" and filename=="preview/preview.png" and not changed:
                replacement=self.write("preview/replacement.png",b"new render")
                replacement.replace(source)
                changed.append(True)
            return original(archive,name,mode,*args,**kwargs)
        with patch.object(zipfile.ZipFile,"open",replace_export):
            result=archive_revision(self.revision)
        with zipfile.ZipFile(result["path"]) as zipped:
            self.assertEqual(zipped.read("preview/preview.png"),b"new render")
            manifest=json.loads(zipped.read("LOW_POLY_DOWNLOAD.json"))
            item=next(item for item in manifest["files"] if item["id"]=="preview-png")
            self.assertEqual(item["sha256"],hashlib.sha256(b"new render").hexdigest())
        self.assertFalse(list(result["path"].parent.glob(".archive-*")))
