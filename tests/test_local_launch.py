"""Smoke the supported local entry point through the MCP stdio protocol."""

import base64
import asyncio
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

from mcp import Client, StdioServerParameters


ROOT = Path(__file__).resolve().parents[1]
LAUNCH = ["/bin/sh", str(ROOT / "scripts" / "run-local.sh")]


class LocalLaunchTests(unittest.IsolatedAsyncioTestCase):
    def test_missing_python_reports_on_stderr(self):
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run([*LAUNCH, "--doctor"], cwd=directory, capture_output=True, text=True,
                                    env={**os.environ, "LOW_POLY_PYTHON": str(Path(directory) / "absent")}, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, "")
            self.assertIn("LOW_POLY_PYTHON", result.stderr)

    async def test_local_monitor_resource_save_and_mp4_without_docker(self):
        with tempfile.TemporaryDirectory(prefix="low poly local ") as directory:
            home = Path(directory)
            fake_bins = home / "fake-bin"
            fake_bins.mkdir()
            marker = home / "docker-called"
            for name in ("docker", "colima"):
                binary = fake_bins / name
                binary.write_text('#!/bin/sh\ntouch "$LOW_POLY_TEST_DOCKER_MARKER"\nexit 99\n')
                binary.chmod(0o755)
            env = {**os.environ, "LOW_POLY_PYTHON": sys.executable, "LOW_POLY_UPDATE_CHECK": "0",
                   "LOW_POLY_WORKSPACE_DIR": str(home / "project files"),
                   "PATH": str(fake_bins) + os.pathsep + os.environ["PATH"],
                   "DOCKER_HOST": f"unix://{home / 'missing.sock'}",
                   "LOW_POLY_TEST_DOCKER_MARKER": str(marker)}
            doctor = subprocess.run([*LAUNCH, "--doctor"], cwd=home, env=env, capture_output=True, text=True, timeout=25)
            self.assertIn(doctor.returncode, (0, 1), doctor.stderr)
            status = json.loads(doctor.stdout)
            self.assertEqual(doctor.returncode, int(not status["ready"]))
            if not status["ready"]:
                self.skipTest("Dependências de renderização ausentes: " + " ".join(status["next_steps"]))

            params = StdioServerParameters(command=LAUNCH[0], args=LAUNCH[1:], cwd=home, env=env)
            async with Client(params, read_timeout_seconds=30) as client:
                async def call(name, arguments):
                    result = await client.call_tool(name, arguments)
                    self.assertFalse(result.is_error, result.content)
                    return result.structured_content or json.loads(result.content[0].text)

                scene = await call("create_low_poly_scene", {"scene": {
                    "name": "ensaio-local", "width": 320, "height": 180, "animation": {"frames": 2, "fps": 24},
                    "objects": [{"id": "caixa", "kind": "cube", "appearance": "clay"}],
                }})
                target = {"scene_id": scene["scene_id"]}
                revised = await call("revise_low_poly_scene", {**target, "base_revision": scene["revision"],
                                     "changes": {"seed": 314}, "require_current": True})
                panel = await client.read_resource("ui://low-poly-director/director.html")
                self.assertIn("Monitor de cena", panel.contents[0].text)
                state = await call("get_low_poly_director_state", target)
                self.assertEqual(state["revision"], revised["revision"])
                preview = await call("export_low_poly_scene", {**target, "revision": revised["revision"], "video": False})
                self.assertIn("preview", preview["artifacts"])
                preview_uri = f"low-poly://files/default/{scene['scene_id']}/{revised['revision']}/preview-png.png"
                still = await client.read_resource(preview_uri)
                self.assertEqual(still.contents[0].mime_type, "image/png")
                self.assertEqual(base64.b64decode(still.contents[0].blob)[:8], b"\x89PNG\r\n\x1a\n")
                export = await call("export_low_poly_scene", {**target, "revision": revised["revision"]})
                media = await client.read_resource(export["download"]["uri"])
                self.assertEqual(media.contents[0].mime_type, "video/mp4")
                self.assertEqual(base64.b64decode(media.contents[0].blob)[4:8], b"ftyp")
                prompt = await client.read_resource(export["prompt_download"]["uri"])
                self.assertIn("ensaio-local", prompt.contents[0].text)
                if env.get("LOW_POLY_COMPACT_HISTORY") == "1":
                    directory = Path(env["LOW_POLY_WORKSPACE_DIR"]) / "default" / scene["scene_id"] / "revisions" / revised["revision"]
                    self.assertFalse((directory / "scene.html").exists())
                    self.assertFalse((directory / "scene.json").exists())
                    downloads = await call("get_low_poly_downloads", {**target, "revision": revised["revision"],
                                                                    "include_project": True})
                    archive = next(item for item in downloads["downloads"] if item["artifact_id"] == "project-zip")
                    resource = await client.read_resource(archive["uri"])
                    with zipfile.ZipFile(io.BytesIO(base64.b64decode(resource.contents[0].blob))) as package:
                        self.assertIn("scene.html", package.namelist())
                        self.assertEqual(package.read("video/scene.mp4"), base64.b64decode(media.contents[0].blob))
                    job = await call("start_low_poly_render", {**target, "revision": revised["revision"],
                                                              "video": False})
                    async with asyncio.timeout(25):
                        while job["status"] in {"queued", "running"}:
                            await asyncio.sleep(0.1)
                            job = await call("get_low_poly_render_job", {**target, "revision": revised["revision"],
                                                                        "job_id": job["job_id"]})
                    self.assertEqual(job["status"], "succeeded", job)
                    self.assertFalse({"scene.html", "scene.json", "revision.json", "physics-poses.json"}
                                     & {file.name for file in directory.iterdir()})
                    budget = int(env.get("LOW_POLY_RENDER_CACHE_MIB", "0")) * 1024 * 1024
                    if budget >= 4 * 1024 * 1024:
                        cache = Path(env["LOW_POLY_WORKSPACE_DIR"]) / "default" / ".history" / "derived-cache" / "entries"
                        size = sum(file.stat().st_size for file in cache.glob("*/*") if file.name != ".meta.json")
                        self.assertGreater(size, 0)
                        self.assertLessEqual(size, budget)
            self.assertFalse(marker.exists())
