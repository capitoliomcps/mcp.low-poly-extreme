"""Appearance decisions survive clients and gate new items without destroying authored colors."""

import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from mcp import Client, StdioServerParameters

from appearance import appearance_summary
from scene_spec import ObjectChanges, SceneChanges, SceneSpec
from server import (build_revision, create_low_poly_scene, director_state, get_low_poly_appearance,
                    latest_revision, resolve_low_poly_appearance, revise_low_poly_scene,
                    set_low_poly_appearance)


class AppearanceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": str(self.root),
                                                 "LOW_POLY_PROJECT_ROOTS": "", "LOW_POLY_UPDATE_CHECK": "0"}))
        self.builds = []

        def build(script, *args, timeout):
            self.builds.append(script)
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))

    def scene(self, **extra):
        return SceneSpec(name="ensaio", objects=[
            {"id": "pessoa", "kind": "actor", "actor": {"model": "female", "color": "#ffad72"}, "appearance": "color"},
            {"id": "casa", "kind": "house", "color": "#a3663f"},
        ], **extra)

    def base(self, scene=None):
        return build_revision("filme", "ensaio", scene or self.scene())

    async def test_unresolved_creation_waits_without_publishing_geometry(self):
        result = await create_low_poly_scene(self.scene(), "filme")
        self.assertEqual(result["status"], "needs_appearance_choice")
        self.assertIsNone(result["revision"])
        self.assertEqual(result["pending_appearance"][0]["unresolved"], ["casa"])
        self.assertEqual(self.builds, [])
        self.assertIsNone(latest_revision("filme", result["scene_id"]))
        self.assertNotIn("parts", json.dumps(result))
        self.assertIn("Clay ou Color", result["question"])

    async def test_partial_answers_persist_and_last_answer_publishes_once(self):
        scene = SceneSpec(name="ensaio", objects=[{"id": "a", "kind": "cube", "color": "#ff0000"},
                                                 {"id": "b", "kind": "cube", "color": "#0000ff"}])
        waiting = await create_low_poly_scene(scene, "filme")
        request_id = waiting["request_id"]
        first = await resolve_low_poly_appearance("filme", request_id, {"a": "color"})
        self.assertEqual(first["pending_appearance"][0]["unresolved"], ["b"])
        restored = get_low_poly_appearance("filme", waiting["scene_id"])
        self.assertEqual(restored["pending_appearance"], first["pending_appearance"])
        self.assertEqual(self.builds, [])
        final = await resolve_low_poly_appearance("filme", request_id, {"b": "clay"})
        self.assertEqual(final["status"], "ready")
        self.assertEqual([obj["appearance"] for obj in final["scene"]["objects"]], ["color", "clay"])
        self.assertEqual([obj["color"] for obj in final["scene"]["objects"]], ["#ff0000", "#0000ff"])
        self.assertEqual(final["pending_appearance"], [])
        repeated = await resolve_low_poly_appearance("filme", request_id, {"b": "clay"})
        self.assertEqual(repeated["revision"], final["revision"])
        self.assertEqual(len(self.builds), 1)

    async def test_clay_scene_keeps_colored_exception_and_roundtrip_keeps_originals(self):
        base = self.base()
        clay = await set_low_poly_appearance("filme", "ensaio", base["revision"], scene_mode="clay")
        self.assertEqual([obj["effective_appearance"] for obj in clay["appearance"]["objects"]], ["color", "clay"])
        self.assertEqual(clay["scene"]["lighting"], "clay")
        all_clay = await set_low_poly_appearance("filme", "ensaio", clay["revision"], all_mode="clay")
        self.assertEqual(all_clay["appearance"]["future_items"], "clay")
        self.assertTrue(all(obj["appearance"] is None for obj in all_clay["scene"]["objects"]))
        color = await set_low_poly_appearance("filme", "ensaio", all_clay["revision"], all_mode="color")
        self.assertEqual(color["scene"]["objects"][1]["color"], "#a3663f")
        self.assertEqual(color["scene"]["objects"][0]["actor"]["color"], "#ffad72")
        self.assertEqual(color["appearance"]["scene_mode"], "color")
        self.assertEqual(color["appearance"]["future_items"], "color")

    async def test_every_new_item_asks_again_until_a_future_rule_is_selected(self):
        base = self.base()
        waiting = await revise_low_poly_scene("ensaio", base["revision"], "filme", upsert_objects=[
            ObjectChanges(id="arvore", kind="tree"),
        ])
        final = await resolve_low_poly_appearance("filme", waiting["request_id"], {"arvore": "color"})
        self.assertEqual(final["appearance"]["future_items"], "ask")
        again = await revise_low_poly_scene("ensaio", final["revision"], "filme", upsert_objects=[
            ObjectChanges(id="pedra", kind="rock"),
        ])
        self.assertEqual(again["status"], "needs_appearance_choice")
        decided = await resolve_low_poly_appearance("filme", again["request_id"], all_mode="clay")
        automatic = await revise_low_poly_scene("ensaio", decided["revision"], "filme", upsert_objects=[
            ObjectChanges(id="banco", kind="cube"),
        ])
        state = director_state("filme", "ensaio")
        self.assertEqual(state["revision"], automatic["revision"])
        self.assertEqual(state["scene"]["objects"][-1]["appearance"], "clay")
        ask = await set_low_poly_appearance("filme", "ensaio", automatic["revision"], future_items="ask")
        waiting_again = await revise_low_poly_scene("ensaio", ask["revision"], "filme", upsert_objects=[
            ObjectChanges(id="porta", kind="cube"),
        ])
        self.assertEqual(waiting_again["status"], "needs_appearance_choice")

    async def test_explicit_choice_and_existing_object_edits_do_not_ask(self):
        base = self.base()
        explicit = await revise_low_poly_scene("ensaio", base["revision"], "filme", upsert_objects=[
            ObjectChanges(id="arvore", kind="tree", appearance="color"),
        ])
        moved = await revise_low_poly_scene("ensaio", explicit["revision"], "filme", upsert_objects=[
            ObjectChanges(id="casa", location=(3, 0, 0)),
        ])
        self.assertEqual(moved["parent_revision"], explicit["revision"])
        self.assertEqual(get_low_poly_appearance("filme", "ensaio")["pending_appearance"], [])

    async def test_replacing_the_list_preserves_choices_unless_explicitly_changed(self):
        base = self.base()
        replacement = SceneChanges(objects=[
            {"id": "pessoa", "kind": "actor", "actor": {"model": "female", "color": "#ffad72"}, "location": [2, 0, 0]},
            {"id": "casa", "kind": "house", "color": "#a3663f"},
        ])
        refined = await revise_low_poly_scene("ensaio", base["revision"], "filme", changes=replacement)
        state = director_state("filme", "ensaio")
        self.assertEqual(state["scene"]["objects"][0]["appearance"], "color")
        self.assertEqual(state["pending_appearance"], [])
        replacement.objects[0].appearance = None
        await revise_low_poly_scene("ensaio", refined["revision"], "filme", changes=replacement)
        self.assertIsNone(director_state("filme", "ensaio")["scene"]["objects"][0]["appearance"])

    async def test_cancelled_insertions_do_not_publish_and_can_be_replayed_safely(self):
        waiting = await create_low_poly_scene(self.scene(), "filme")
        with self.assertRaisesRegex(ValueError, "Cancele"):
            await resolve_low_poly_appearance("filme", waiting["request_id"], {"casa": "clay"}, cancel=True)
        cancelled = await resolve_low_poly_appearance("filme", waiting["request_id"], cancel=True)
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(cancelled["pending_appearance"], [])
        self.assertEqual(self.builds, [])
        self.assertIsNone(latest_revision("filme", waiting["scene_id"]))
        replayed = await resolve_low_poly_appearance("filme", waiting["request_id"], all_mode="color")
        self.assertEqual(replayed["status"], "cancelled")
        self.assertEqual(self.builds, [])

    async def test_pending_updates_are_visible_even_without_a_new_revision(self):
        base = self.base()
        waiting = await revise_low_poly_scene("ensaio", base["revision"], "filme", upsert_objects=[
            ObjectChanges(id="arvore", kind="tree"),
        ])
        unchanged = director_state("filme", "ensaio", base["revision"])
        self.assertNotIn("scene", unchanged)
        self.assertEqual(unchanged["pending_appearance"][0]["request_id"], waiting["request_id"])
        self.assertEqual(unchanged["appearance"]["future_items"], "ask")

    async def test_unknown_ids_and_stale_requests_cannot_publish(self):
        base = self.base()
        with self.assertRaisesRegex(ValueError, "inexistente"):
            await set_low_poly_appearance("filme", "ensaio", base["revision"], object_modes={"fantasma": "color"})
        waiting = await revise_low_poly_scene("ensaio", base["revision"], "filme", upsert_objects=[
            ObjectChanges(id="arvore", kind="tree"),
        ])
        with self.assertRaisesRegex(ValueError, "somente"):
            await resolve_low_poly_appearance("filme", waiting["request_id"], {"casa": "color"})
        moved = await revise_low_poly_scene("ensaio", base["revision"], "filme", changes=SceneChanges(lighting="overcast"))
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await resolve_low_poly_appearance("filme", waiting["request_id"], {"arvore": "clay"})
        self.assertEqual(latest_revision("filme", "ensaio").name, moved["revision"])

    async def test_parallel_answers_for_one_request_do_not_duplicate_a_revision(self):
        waiting = await create_low_poly_scene(self.scene(), "filme")
        results = await asyncio.gather(*[
            resolve_low_poly_appearance("filme", waiting["request_id"], all_mode="color") for _ in range(2)
        ])
        self.assertEqual(results[0]["revision"], results[1]["revision"])
        self.assertEqual(len(self.builds), 1)

    async def test_publication_is_recovered_after_interruption_before_draft_confirmation(self):
        waiting = await create_low_poly_scene(self.scene(), "filme")
        ready = await resolve_low_poly_appearance("filme", waiting["request_id"], all_mode="color")
        path = self.root / "filme" / ".pending-appearance" / (waiting["request_id"] + ".json")
        interrupted = json.loads(path.read_text())
        interrupted["status"] = "pending"
        interrupted.pop("revision")
        path.write_text(json.dumps(interrupted))
        recovered = await resolve_low_poly_appearance("filme", waiting["request_id"], cancel=True)
        self.assertEqual(recovered["revision"], ready["revision"])
        self.assertEqual(recovered["status"], "ready")
        self.assertEqual(len(self.builds), 1)

    async def test_last_answer_survives_compile_failure_and_empty_retry_publishes(self):
        waiting = await create_low_poly_scene(self.scene(), "filme")
        with patch("server.run_node", side_effect=RuntimeError("Compilação indisponível.")):
            with self.assertRaisesRegex(RuntimeError, "Compilação"):
                await resolve_low_poly_appearance("filme", waiting["request_id"], {"casa": "clay"})
        saved = get_low_poly_appearance("filme", waiting["scene_id"])
        pending = saved["pending_appearance"][0]
        self.assertEqual(pending["unresolved"], [])
        self.assertEqual(pending["objects"][-1]["appearance"], "clay")
        self.assertIsNone(saved["revision"])
        retry = await resolve_low_poly_appearance("filme", waiting["request_id"])
        self.assertEqual(retry["status"], "ready")
        self.assertEqual(retry["scene"]["objects"][-1]["appearance"], "clay")
        self.assertEqual(retry["pending_appearance"], [])
        self.assertEqual(len(self.builds), 1)

    async def test_resolved_draft_keeps_a_small_receipt_and_replays_without_geometry(self):
        waiting = await create_low_poly_scene(self.scene(), "filme")
        ready = await resolve_low_poly_appearance("filme", waiting["request_id"], all_mode="color")
        path = self.root / "filme" / ".pending-appearance" / (waiting["request_id"] + ".json")
        receipt = json.loads(path.read_text())
        self.assertEqual(receipt["revision"], ready["revision"])
        self.assertEqual(receipt["status"], "resolved")
        self.assertNotIn("scene", receipt)
        self.assertNotIn("direction", receipt)
        self.assertNotIn("new_ids", receipt)
        self.assertLess(path.stat().st_size, 512)
        replay = await resolve_low_poly_appearance("filme", waiting["request_id"])
        self.assertEqual(replay["revision"], ready["revision"])
        self.assertEqual(len(self.builds), 1)

    def test_legacy_scene_keeps_color_display_and_reading_is_nonmutating(self):
        legacy = SceneSpec.model_validate({"name": "legado", "lighting": "golden_hour", "objects": [
            {"id": "casa", "kind": "house", "color": "#a3663f"},
        ]})
        self.assertEqual(appearance_summary(legacy)["scene_mode"], "color")
        self.assertEqual(appearance_summary(legacy)["objects"][0]["effective_appearance"], "color")
        self.base(legacy)
        before = {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        get_low_poly_appearance("filme", "ensaio")
        self.assertEqual(before, {path: path.read_bytes() for path in self.root.rglob("*") if path.is_file()})


class AppearanceProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_unresolved_insertions_survive_separate_mcp_processes(self):
        with tempfile.TemporaryDirectory() as directory:
            params = StdioServerParameters(command=sys.executable,
                args=["-B", str(Path(__file__).resolve().parents[1] / "server.py")],
                env={"LOW_POLY_WORKSPACE_DIR": directory, "LOW_POLY_UPDATE_CHECK": "0"})
            async with Client(params, read_timeout_seconds=15) as client:
                result = await client.call_tool("create_low_poly_scene", {"project": "filme", "scene": {
                    "name": "ensaio", "objects": [{"id": "novo", "kind": "cube"}],
                }})
                self.assertFalse(result.is_error, result.content)
                pending = result.structured_content or json.loads(next(block.text for block in result.content if block.type == "text"))
            async with Client(params, read_timeout_seconds=15) as client:
                restored = await client.call_tool("get_low_poly_appearance", {"project": "filme", "scene_id": pending["scene_id"]})
                self.assertFalse(restored.is_error, restored.content)
                self.assertEqual(restored.structured_content["pending_appearance"][0]["request_id"], pending["request_id"])
                self.assertIsNone(restored.structured_content["revision"])
