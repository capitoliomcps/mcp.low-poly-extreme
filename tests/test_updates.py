"""Public update checks compare stable versions without changing the installation."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch
from urllib.error import HTTPError, URLError

from mcp import Client, StdioServerParameters

from updates import UpdateChecker, fetch_latest_release, startup_notice


QUESTION = "Tem atualização, posso instalar?"


def release(version="0.2.1", **changes):
    return {
        "tag_name": "v" + version,
        "html_url": "https://github.com/capitoliomcps/mcp.low-poly-extreme/releases/tag/v" + version,
        "body": "Melhorias na direção e no painel.",
        "draft": False,
        "prerelease": False,
        **changes,
    }


class UpdateChecksTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_UPDATE_CHECK": "1"}))

    def test_new_stable_release_has_notes_and_asks_about_installing(self):
        fetch = Mock(return_value=release())
        checker = UpdateChecker("0.2.0", fetch=fetch)
        result = checker.check()
        self.assertEqual(result["status"], "update_available")
        self.assertEqual(result["installed_version"], "0.2.0")
        self.assertEqual(result["available_version"], "0.2.1")
        self.assertTrue(result["update_available"])
        self.assertEqual(result["tag_name"], "v0.2.1")
        self.assertTrue(result["changes"])
        self.assertTrue(result["checked_at"])
        self.assertIn(QUESTION, startup_notice(result))
        self.assertNotIn("command", result)
        fetch.assert_called_once_with()

    def test_same_and_older_releases_do_not_suggest_installing(self):
        for available in ["0.2.0", "0.1.9"]:
            with self.subTest(available=available):
                result = UpdateChecker("0.2.0", fetch=lambda: release(available)).check()
                self.assertEqual(result["status"], "up_to_date")
                self.assertFalse(result["update_available"])
                self.assertNotIn(QUESTION, startup_notice(result))

    def test_version_components_are_compared_numerically(self):
        result = UpdateChecker("0.9.9", fetch=lambda: release("0.10.0")).check()
        self.assertEqual(result["status"], "update_available")

    def test_network_failure_does_not_claim_the_installed_version_is_current(self):
        errors = [
            URLError("offline"),
            HTTPError("https://api.github.com", 403, "rate limited", {}, None),
            TimeoutError("timeout"),
        ]
        for error in errors:
            with self.subTest(error=type(error).__name__):
                result = UpdateChecker("0.2.0", fetch=Mock(side_effect=error)).check()
                self.assertEqual(result["status"], "unavailable")
                self.assertFalse(result["update_available"])
                self.assertNotIn(QUESTION, startup_notice(result))
                self.assertNotIn("command", result)

    def test_invalid_or_unpublished_releases_do_not_offer_updates(self):
        invalid = [
            release(tag_name="latest"), release(tag_name="v0.3.0-rc.1"),
            release(draft=True), release(prerelease=True), release(body=["bad"]),
            release(tag_name="v0.3"), {"message": "Not Found"},
        ]
        for response in invalid:
            with self.subTest(response=response):
                result = UpdateChecker("0.2.0", fetch=lambda: response).check()
                self.assertEqual(result["status"], "unavailable")
                self.assertFalse(result["update_available"])

    def test_success_and_error_results_are_cached_but_can_be_forced(self):
        for response in [release(), URLError("offline")]:
            with self.subTest(response=type(response).__name__):
                fetch = Mock(side_effect=response) if isinstance(response, Exception) else Mock(return_value=response)
                checker = UpdateChecker("0.2.0", fetch=fetch)
                first = checker.check()
                self.assertEqual(checker.check(), first)
                self.assertEqual(fetch.call_count, 1)
                checker.check(force=True)
                self.assertEqual(fetch.call_count, 2)

    def test_disabling_checks_avoids_network_and_scene_writes(self):
        fetch = Mock(return_value=release())
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "LOW_POLY_UPDATE_CHECK": "0", "LOW_POLY_WORKSPACE_DIR": str(Path(directory) / "scenes"),
        }):
            result = UpdateChecker("0.2.0", fetch=fetch).check(force=True)
            self.assertEqual(result["status"], "disabled")
            self.assertFalse(result["update_available"])
            fetch.assert_not_called()
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_cache_expires_after_success_and_shorter_after_failure(self):
        for response, ttl in [(release(), 900), (URLError("offline"), 60)]:
            with self.subTest(ttl=ttl), patch("updates.time.monotonic", return_value=0) as clock:
                fetch = Mock(side_effect=response) if isinstance(response, Exception) else Mock(return_value=response)
                checker = UpdateChecker("0.2.0", fetch=fetch)
                checker.check()
                clock.return_value = ttl - 1
                checker.check()
                self.assertEqual(fetch.call_count, 1)
                clock.return_value = ttl
                checker.check()
                self.assertEqual(fetch.call_count, 2)

    def test_default_request_is_public_and_bounded(self):
        response = MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(release()).encode()
        opener = Mock()
        opener.open.return_value = response
        with patch("updates.build_opener", return_value=opener):
            result = fetch_latest_release()
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.github.com/repos/capitoliomcps/mcp.low-poly-extreme/releases/latest")
        self.assertFalse(request.has_header("Authorization"))
        self.assertLessEqual(opener.open.call_args.kwargs["timeout"], 5)
        self.assertEqual(result["tag_name"], "v0.2.1")
        response.__enter__.return_value.read.return_value = b"x" * 131073
        with patch("updates.build_opener", return_value=opener), self.assertRaises(ValueError):
            fetch_latest_release()


class UpdateProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_startup_notice_and_update_tools_are_available_to_text_clients(self):
        root = Path(__file__).resolve().parents[1]
        code = (
            "import server\n"
            f"server.update_checker.fetch = lambda: {release('9.0.0')!r}\n"
            "server.main()\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory) / "scenes"
            transport = StdioServerParameters(
                command=sys.executable, args=["-B", "-c", code], cwd=str(root),
                env={"LOW_POLY_UPDATE_CHECK": "1", "LOW_POLY_WORKSPACE_DIR": str(workspace)},
            )
            async with Client(transport, read_timeout_seconds=15) as client:
                self.assertIn(QUESTION, client.instructions)
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                tool = tools["check_low_poly_updates"]
                self.assertTrue(tool.annotations.read_only_hint)
                self.assertTrue(tool.annotations.open_world_hint)
                result = await client.call_tool("check_low_poly_updates", {})
                self.assertFalse(result.is_error, result.content)
                data = result.structured_content
                self.assertEqual(data["status"], "update_available")
                self.assertEqual(data["available_version"], "9.0.0")
                fallback = next(block.text for block in result.content if block.type == "text")
                self.assertEqual(json.loads(fallback), data)
                notes = await client.call_tool("get_low_poly_update_notes", {"target": "available"})
                self.assertFalse(notes.is_error, notes.content)
            self.assertFalse(workspace.exists())

    async def test_offline_startup_keeps_the_protocol_and_installed_notes_usable(self):
        root = Path(__file__).resolve().parents[1]
        code = (
            "import server\n"
            "def forbidden_fetch(): raise AssertionError('Consulta de rede desativada')\n"
            "server.update_checker.fetch = forbidden_fetch\n"
            "server.main()\n"
        )
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory) / "scenes"
            transport = StdioServerParameters(
                command=sys.executable, args=["-B", "-c", code], cwd=str(root),
                env={"LOW_POLY_UPDATE_CHECK": "0", "LOW_POLY_WORKSPACE_DIR": str(workspace)},
            )
            async with Client(transport, read_timeout_seconds=15) as client:
                self.assertNotIn(QUESTION, client.instructions.split("\n")[0])
                self.assertIn("desativada", client.instructions.split("\n")[0])
                result = await client.call_tool("check_low_poly_updates", {"force": True})
                self.assertFalse(result.is_error, result.content)
                self.assertEqual(result.structured_content["status"], "disabled")
                notes = await client.call_tool("get_low_poly_update_notes", {"target": "installed"})
                self.assertFalse(notes.is_error, notes.content)
                self.assertTrue(notes.structured_content)
            self.assertFalse(workspace.exists())
