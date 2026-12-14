"""A project chooses its storage before scenes exist and keeps it across MCP clients."""

from concurrent.futures import ThreadPoolExecutor, TimeoutError
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import sys
import threading

from mcp import Client, StdioServerParameters

from projects import artifact, configure_project, list_folders, project_location
from scene_spec import SceneSpec
from server import build_revision, director_state, get_low_poly_scene, read_exported_video, workspace_path


class ProjectStorageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.workspace = self.root / "workspace"
        self.destination = self.root / "films"
        self.destination.mkdir()
        self.enterContext(patch.dict(os.environ, {
            "LOW_POLY_WORKSPACE_DIR": str(self.workspace),
            "LOW_POLY_PROJECT_ROOTS": json.dumps([str(self.destination)]),
            "LOW_POLY_PUBLIC_WORKSPACE": "", "LOW_POLY_PUBLIC_PROJECTS": "",
        }))

    def test_selection_persists_before_any_scene_and_routes_existing_operations(self):
        location = configure_project(self.workspace, "curta", str(self.destination))
        folder = self.destination / "curta"
        self.assertEqual(location["folder"], str(folder))
        self.assertTrue(location["configured"])
        self.assertFalse(location["has_content"])
        self.assertEqual(project_location(self.workspace, "curta"), location)
        self.assertEqual(workspace_path("curta", "references"), folder / "references")

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        with patch("server.run_node", side_effect=build):
            result = build_revision("curta", "ensaio", SceneSpec(name="ensaio"))
        self.assertTrue(result["artifacts"]["viewer"]["path"].startswith(str(folder)))
        self.assertEqual(result["artifacts"]["viewer"]["relative_path"], f"curta/ensaio/revisions/{result['revision']}/scene.html")
        state = director_state("curta", "ensaio")
        self.assertEqual(state["project_location"]["folder"], str(folder))
        self.assertTrue(state["project_location"]["has_content"])
        restored = get_low_poly_scene("ensaio", result["revision"], "curta")
        self.assertEqual(restored["artifacts"], result["artifacts"])
        video = folder / "ensaio" / "revisions" / result["revision"] / "video"
        video.mkdir()
        (video / "scene.mp4").write_bytes(b"mp4")
        self.assertEqual(read_exported_video("curta", "ensaio", result["revision"]), b"mp4")

    def test_first_open_can_browse_without_creating_the_default_workspace(self):
        result = list_folders(self.workspace)
        self.assertEqual(result["folder"], str(self.destination))
        self.assertFalse(self.workspace.exists())
        configured = configure_project(self.workspace, "curta", str(self.workspace))
        self.assertEqual(configured["folder"], str(self.workspace / "curta"))
        self.assertTrue(configured["configured"])

    def test_first_scene_and_folder_change_cannot_split_project_files(self):
        configure_project(self.workspace, "curta", str(self.workspace))
        computed = threading.Event()
        release = threading.Event()
        attempted = threading.Event()

        def resolve(*parts):
            result = workspace_path(*parts)
            if parts[:2] == ("curta", "ensaio") and not computed.is_set():
                computed.set()
                self.assertTrue(release.wait(5))
            return result

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        def change_location():
            attempted.set()
            return configure_project(self.workspace, "curta", str(self.destination))

        with patch("server.workspace_path", side_effect=resolve), patch("server.run_node", side_effect=build):
            with ThreadPoolExecutor(max_workers=2) as pool:
                scene = pool.submit(build_revision, "curta", "ensaio", SceneSpec(name="ensaio"))
                self.assertTrue(computed.wait(5))
                change = pool.submit(change_location)
                self.assertTrue(attempted.wait(5))
                try:
                    with self.assertRaises(TimeoutError):
                        change.result(timeout=.1)
                finally:
                    release.set()
                published = scene.result(timeout=5)
                with self.assertRaisesRegex(ValueError, "já tem arquivos"):
                    change.result(timeout=5)
        self.assertTrue(published["artifacts"]["viewer"]["path"].startswith(str(self.workspace / "curta")))
        self.assertEqual(project_location(self.workspace, "curta")["folder"], str(self.workspace / "curta"))

    def test_picker_shows_only_real_visible_directories_in_available_locations(self):
        (self.destination / "visivel").mkdir()
        (self.destination / ".oculta").mkdir()
        (self.destination / "arquivo.env").write_text("ignored")
        (self.destination / "atalho").symlink_to(self.root, target_is_directory=True)
        result = list_folders(self.workspace, str(self.destination))
        self.assertEqual([child["name"] for child in result["folders"]], ["visivel"])
        self.assertIsNone(result["parent"])
        for outside in (self.root, self.destination / "atalho", self.destination / ".."):
            with self.subTest(outside=outside), self.assertRaises(ValueError):
                list_folders(self.workspace, str(outside))

    def test_existing_projects_and_unrelated_folders_are_not_moved_or_overwritten(self):
        legacy = self.workspace / "legado"
        legacy.mkdir(parents=True)
        (legacy / "referencia.txt").write_text("keep")
        before = project_location(self.workspace, "legado")
        self.assertFalse(before["configured"])
        self.assertTrue(before["has_content"])
        with self.assertRaisesRegex(ValueError, "já tem arquivos"):
            configure_project(self.workspace, "legado", str(self.destination))
        self.assertEqual((legacy / "referencia.txt").read_text(), "keep")
        occupied = self.destination / "ocupado"
        occupied.mkdir()
        (occupied / "documento.txt").write_text("keep too")
        with self.assertRaisesRegex(ValueError, "Já existe uma pasta"):
            configure_project(self.workspace, "ocupado", str(self.destination))
        self.assertEqual((occupied / "documento.txt").read_text(), "keep too")

    def test_invalid_paths_and_symlink_targets_are_rejected_before_creation(self):
        (self.destination / "atalho").symlink_to(self.root, target_is_directory=True)
        for name, parent in (("../escape", self.destination), ("projeto", self.root), ("projeto", self.destination / "atalho")):
            with self.subTest(name=name, parent=parent), self.assertRaises(ValueError):
                configure_project(self.workspace, name, str(parent))
        self.assertFalse((self.destination / "projeto").exists())
        self.assertFalse(self.workspace.exists())

    def test_public_mapping_preserves_download_paths_on_the_host(self):
        mapping = [{"path": str(self.destination), "public_path": "/host/filmes"}]
        with patch.dict(os.environ, {"LOW_POLY_PROJECT_ROOTS": json.dumps(mapping)}):
            location = configure_project(self.workspace, "curta", "/host/filmes")
            self.assertEqual(location["folder"], str(self.destination / "curta"))
            self.assertEqual(location["display_folder"], "/host/filmes/curta")
            self.assertEqual(location["display_parent_folder"], "/host/filmes")
            listed = list_folders(self.workspace, "/host/filmes")
            self.assertEqual(listed["folder"], str(self.destination))
            self.assertEqual(listed["display_folder"], "/host/filmes")
            self.assertEqual(listed["folders"][0]["display_path"], "/host/filmes/curta")

    def test_nested_project_artifacts_use_the_most_specific_project_folder(self):
        configure_project(self.workspace, "maior", str(self.destination))
        configure_project(self.workspace, "menor", str(self.destination / "maior"))
        file = self.destination / "maior" / "menor" / "cena" / "scene.html"
        file.parent.mkdir()
        file.touch()
        result = artifact(self.workspace, file)
        self.assertEqual(result["path"], str(file))
        self.assertEqual(result["relative_path"], "menor/cena/scene.html")

    def test_public_locations_are_portable_between_different_mount_paths(self):
        first_map = [{"path": str(self.destination), "public_path": "/host/filmes"}]
        with patch.dict(os.environ, {"LOW_POLY_PROJECT_ROOTS": json.dumps(first_map)}):
            configure_project(self.workspace, "curta", str(self.destination))
        persisted = json.loads((self.workspace / ".projects.json").read_text())
        self.assertEqual(persisted["curta"], "/host/filmes/curta")
        other_mount = self.root / "other-mount"
        other_mount.mkdir()
        second_map = [{"path": str(other_mount), "public_path": "/host/filmes"}]
        with patch.dict(os.environ, {"LOW_POLY_PROJECT_ROOTS": json.dumps(second_map)}):
            restored = project_location(self.workspace, "curta")
            self.assertEqual(restored["folder"], str(other_mount / "curta"))
            self.assertEqual(restored["display_folder"], "/host/filmes/curta")

    def test_concurrent_clients_do_not_lose_registered_projects(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda name: configure_project(self.workspace, name, str(self.destination)), ("primeiro", "segundo")))
        self.assertEqual(set(json.loads((self.workspace / ".projects.json").read_text())), {"primeiro", "segundo"})
        self.assertTrue(project_location(self.workspace, "primeiro")["configured"])
        self.assertTrue(project_location(self.workspace, "segundo")["configured"])


class ProjectProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_new_project_picker_and_chat_use_the_same_storage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            workspace, destination = root / "registry", root / "films"
            destination.mkdir()
            params = StdioServerParameters(
                command=sys.executable, args=["-B", str(Path(__file__).resolve().parents[1] / "server.py")],
                env={"LOW_POLY_WORKSPACE_DIR": str(workspace), "LOW_POLY_UPDATE_CHECK": "0",
                     "LOW_POLY_PROJECT_ROOTS": json.dumps([str(destination)])},
            )
            async with Client(params, read_timeout_seconds=15) as client:
                async def open_panel(tool="open_low_poly_director", **args):
                    result = await client.call_tool(tool, args)
                    self.assertFalse(result.is_error, result.content)
                    return result.structured_content or json.loads(result.content[0].text)

                setup = await open_panel(new_project=True)
                self.assertTrue(setup["project_setup"])
                self.assertEqual(setup["steps"], ["parent_folder", "project"])
                self.assertFalse(workspace.exists())
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                for name in ("list_low_poly_folders", "get_low_poly_capabilities", "get_low_poly_example",
                             "get_low_poly_reference", "get_low_poly_downloads", "read_low_poly_artifact"):
                    self.assertTrue(tools[name].annotations.read_only_hint, name)
                unavailable = await client.call_tool("list_low_poly_folders", {"folder": str(root)})
                self.assertTrue(unavailable.is_error)
                self.assertIn("Esta pasta não está disponível", unavailable.content[0].text)
                self.assertFalse(workspace.exists())
                chosen = {"project": "curta", "parent_folder": str(destination)}
                refused = await client.call_tool("open_low_poly_director", {**chosen, "new_project": True})
                self.assertTrue(refused.is_error)
                self.assertFalse(workspace.exists())
                state = await open_panel("start_low_poly_project", **chosen)
                self.assertEqual(state["project_location"]["folder"], str(destination / "curta"))
                self.assertTrue((destination / "curta").is_dir())
                self.assertIsNone(state["scene_id"])
                self.assertEqual(await open_panel("start_low_poly_project", **chosen), state)
                legacy = workspace / "legado" / "cena" / "revisions"
                legacy.mkdir(parents=True)
                (workspace / "pasta-avulsa").mkdir()
                catalog = await client.call_tool("list_low_poly_projects", {})
                self.assertFalse(catalog.is_error, catalog.content)
                self.assertEqual([item["project"] for item in catalog.structured_content["projects"]], ["curta", "legado"])
                self.assertEqual((await open_panel(project="curta"))["project_location"], state["project_location"])
                existing = destination / "ocupado"
                existing.mkdir()
                (existing / "roteiro.txt").write_text("preservar")
                conflict = await client.call_tool("start_low_poly_project", {**chosen, "project": "ocupado"})
                self.assertTrue(conflict.is_error)
                self.assertEqual((existing / "roteiro.txt").read_text(), "preservar")

    async def test_choice_survives_separate_mcp_processes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            workspace = root / "registry"
            destination = root / "projects"
            destination.mkdir()
            params = StdioServerParameters(
                command=sys.executable, args=["-B", str(Path(__file__).resolve().parents[1] / "server.py")],
                env={"LOW_POLY_WORKSPACE_DIR": str(workspace), "LOW_POLY_UPDATE_CHECK": "0",
                     "LOW_POLY_PROJECT_ROOTS": json.dumps([str(destination)])},
            )
            async with Client(params, read_timeout_seconds=15) as client:
                first = await client.call_tool("get_low_poly_project_location", {"project": "curta"})
                self.assertFalse(first.is_error, first.content)
                self.assertFalse(first.structured_content["configured"])
                self.assertFalse(workspace.exists())
                selected = await client.call_tool("configure_low_poly_project", {
                    "project": "curta", "parent_folder": str(destination),
                })
                self.assertFalse(selected.is_error, selected.content)
                self.assertTrue(selected.structured_content["configured"])
            async with Client(params, read_timeout_seconds=15) as client:
                restored = await client.call_tool("open_low_poly_director", {"project": "curta"})
                self.assertFalse(restored.is_error, restored.content)
                state = restored.structured_content or json.loads(next(block.text for block in restored.content if block.type == "text"))
                self.assertEqual(state["project_location"]["folder"], str(destination / "curta"))
                self.assertIsNone(state["scene_id"])


def test_finder_grants_are_local_to_connector(tmp_path, monkeypatch):
    import projects
    from subprocess import CompletedProcess
    workspace = tmp_path / "workspace"
    chosen = tmp_path / "Direção de arte"
    chosen.mkdir()
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_FINDER_LABEL", "ChatGPT")
    monkeypatch.setenv("LOW_POLY_FINDER_STORE", str(tmp_path / "chat.json"))
    monkeypatch.setattr(projects.subprocess, "run", lambda *a, **k: CompletedProcess([], 0, str(chosen)+"\n"))
    projects.choose_on_mac()
    assert projects.list_folders(workspace, str(chosen))["finder"]["version"] == 1
    projects.configure_project(workspace, "piloto", str(chosen))
    assert projects.project_root(workspace, "piloto") == chosen / "piloto"
    monkeypatch.setenv("LOW_POLY_FINDER_STORE", str(tmp_path / "business.json"))
    assert str(chosen) not in str(projects.folder_roots(workspace))
    monkeypatch.setattr(projects.subprocess, "run", lambda *a, **k: CompletedProcess([], 1, ""))
    projects.choose_on_mac()
    assert not projects.finder_state()
