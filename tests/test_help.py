"""Guided help remains usable through a real text-only MCP connection."""

import json
from pathlib import Path
import sys
import tempfile
import unittest

from mcp import Client, StdioServerParameters

from help_guide import PRIVATE_INVITATION, guided_help


class HelpProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_help_topics_are_discoverable_offline_without_scene_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory) / "output"
            server = Path(__file__).resolve().parents[1] / "server.py"
            params = StdioServerParameters(
                command=sys.executable, args=["-B", str(server)],
                env={"LOW_POLY_WORKSPACE_DIR": str(workspace), "LOW_POLY_UPDATE_CHECK": "0"},
            )
            async with Client(params, read_timeout_seconds=15) as client:
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                self.assertIn(PRIVATE_INVITATION, client.instructions)
                self.assertIn("topic=private", client.instructions)
                self.assertFalse({"check_extreme_private", "inspect_private_rule",
                                  "interpret_private_scene", "narrate_private_scene"}.intersection(tools))
                tool = tools["get_low_poly_help"]
                self.assertTrue(tool.annotations.read_only_hint)
                self.assertFalse(tool.annotations.open_world_hint)
                self.assertNotIn("required", tool.input_schema)
                for topic in (item["topic"] for item in guided_help()["topics"]):
                    result = await client.call_tool("get_low_poly_help", {"topic": topic})
                    self.assertFalse(result.is_error, result.content)
                    content = result.structured_content
                    self.assertEqual(content["topic"], topic)
                    self.assertTrue(content["guide"])
                    self.assertTrue(content["next"]["action"])
                    self.assertTrue(set(content["tools"]).issubset(tools), content["tools"])
                    fallback = next(block.text for block in result.content if block.type == "text")
                    self.assertEqual(json.loads(fallback), content)
                resource = await client.read_resource("low-poly://help")
                self.assertIn("Traçar um percurso", resource.contents[0].text)
                prompts = {prompt.name for prompt in (await client.list_prompts()).prompts}
                self.assertIn("como_usar_low_poly_director", prompts)
            self.assertFalse(workspace.exists())


class HelpContentTests(unittest.TestCase):
    def test_sections_return_independent_guidance(self):
        first = guided_help("trajectory")
        first["steps"].clear()
        self.assertTrue(guided_help("trajectory")["steps"])
        self.assertIn("chão", guided_help("trajectory")["guide"])
        self.assertIn("só planeje", guided_help()["guide"])

    def test_private_installation_is_optional_and_offline(self):
        offer = guided_help()["optional_private"]
        self.assertFalse(offer["required"])
        self.assertEqual(offer["invitation"], PRIVATE_INVITATION)
        section = guided_help(offer["help_topic"])
        self.assertEqual(section["tools"], ["get_low_poly_help"])
        for phrase in ("sem chaves", "Nunca cole", "mcp.low-poly-extreme-private.zip",
                       "check_extreme_private", "--config", "desative"):
            self.assertIn(phrase, section["guide"])

    def test_unknown_topic_is_explicit(self):
        with self.assertRaises(ValueError):
            guided_help("missing")
