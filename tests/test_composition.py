"""The server, rather than the client model, builds and reviews common environments."""

import asyncio
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from mcp import Client, StdioServerParameters

from composition import SceneSubject, compose, visual_review
from direction import DirectionBrief
from server import compose_low_poly_scene


class CompositionTests(unittest.TestCase):
    def test_urban_request_preserves_exclusions_and_supplies_a_detailed_preset(self):
        scene = compose("Avenida ao entardecer, sem pessoas e sem carros. Vamos colocar pessoas posteriormente.")
        self.assertEqual(scene.preset, "urban_street")
        self.assertEqual(scene.lighting, "golden_hour")
        self.assertEqual(scene.objects, [])
        self.assertIsNotNone(scene.camera)
        self.assertEqual(visual_review(scene, "sem pessoas e sem carros")["status"], "ready")

    def test_requested_crowd_and_vehicles_are_built_by_the_server(self):
        scene = compose("Avenida com multidão colorida nas calçadas e carros na rua.")
        self.assertEqual(sum(obj.kind == "actor" for obj in scene.objects), 40)
        self.assertEqual(sum(obj.kind == "car" for obj in scene.objects), 2)
        self.assertEqual(len({obj.color for obj in scene.objects if obj.kind == "actor"}), 5)
        self.assertTrue(all(abs(obj.location[1]) >= 5 for obj in scene.objects if obj.kind == "actor"))

    def test_recorded_chat_context_supplies_the_setting_but_latest_correction_wins(self):
        brief = DirectionBrief(action="create", intent="Mostrar Manhattanhenge com multidão.",
                               staging="Avenida vista ao nível da rua.",
                               requirements=["Multidão nas calçadas.", "Sem carros."])
        first = compose("Crie como conversamos.", brief=brief)
        self.assertEqual(first.preset, "urban_street")
        self.assertEqual(sum(item.kind == "actor" for item in first.objects), 40)
        self.assertEqual(sum(item.kind == "car" for item in first.objects), 0)
        corrected = compose("Agora inclua carros.", brief=brief)
        self.assertEqual(sum(item.kind == "car" for item in corrected.objects), 2)

    def test_homestead_uses_the_authored_roof_terrain_and_fence(self):
        scene = compose("Casa em uma fazenda cercada na caatinga.")
        objects = {obj.id: obj for obj in scene.objects}
        self.assertEqual(len(objects), 58)
        self.assertGreater(sum(len(part.faces) for part in objects["casa-telhado"].parts), 1000)
        self.assertGreater(sum(len(part.faces) for part in objects["cerca-estacas"].parts), 1000)
        self.assertIn("chao-do-sertao", objects)

    def test_rural_camera_may_enter_house_without_losing_environment(self):
        scene = compose("No terreiro da caatinga, a câmera desce e entra dentro da casa.")
        self.assertIsNotNone(scene)
        self.assertIn("casa-telhado", {obj.id for obj in scene.objects})

    def test_chickens_keep_their_short_motion_and_explicit_color_exception(self):
        scene = compose("Casa cercada na caatinga, cenário Clay e Color só nas galinhas ciscando.")
        self.assertEqual(scene.appearance, "clay")
        self.assertEqual(len(scene.objects), 98)
        base = [item for item in scene.objects if not item.id.startswith("galinha-")]
        chickens = [item for item in scene.objects if item.id.startswith("galinha-")]
        self.assertTrue(all(item.appearance == "clay" for item in base))
        self.assertTrue(all(item.appearance == "color" for item in chickens))
        self.assertTrue(all(max(keyframe.frame for keyframe in item.keyframes) <= scene.animation.frames for item in chickens))

    def test_unknown_subject_does_not_publish_a_generic_studio(self):
        self.assertIsNone(compose("Uma arraia atravessa uma lâmina de vidro."))
        self.assertIsNone(compose("Uma arraia atravessa uma lâmina de vidro.",
                                  subjects=[SceneSubject(id="arraia", kind="rock")]))
        scene = compose("Uma arraia atravessa uma lâmina de vidro.", setting="studio",
                        subjects=[SceneSubject(id="arraia", kind="rock", scale=(4, 2, 0.3))])
        self.assertEqual(scene.objects[0].id, "arraia")
        self.assertEqual(visual_review(scene, "Uma arraia atravessa uma lâmina de vidro.")["status"], "review")

    def test_manhattanhenge_has_a_landmark_and_low_sun(self):
        scene = compose("Manhattanhenge, avenida ao pôr do sol. Tudo Color.")
        self.assertEqual(scene.preset, "urban_street")
        self.assertIn("empire-base", {item.id for item in scene.objects})
        self.assertIn("sol-no-eixo", {item.id for item in scene.objects})
        self.assertEqual(scene.objects[0].location[2], 0)

    def test_review_catches_a_floating_tower_and_a_hidden_subject(self):
        scene = compose("Manhattanhenge, avenida ao pôr do sol. Tudo Color.")
        tower = next(item for item in scene.objects if item.id == "empire-base")
        tower.location = (tower.location[0], tower.location[1], 10)
        report = visual_review(scene, "Manhattanhenge", inspection={"visible_count": 0, "objects": []})
        self.assertEqual(report["status"], "review")
        self.assertTrue(any("suspenso" in warning for warning in report["warnings"]))
        self.assertTrue(any("primeiro quadro" in warning for warning in report["warnings"]))

    def test_review_catches_singular_exclusions(self):
        scene = compose("Avenida com pessoas e carros.")
        report = visual_review(scene, "Avenida sem pessoa e nenhum carro.")
        self.assertTrue(any("pessoas" in warning for warning in report["warnings"]))
        self.assertTrue(any("carros" in warning for warning in report["warnings"]))


class CompositionPublicationTests(unittest.IsolatedAsyncioTestCase):
    async def test_text_only_client_discovers_literal_request_as_the_only_required_field(self):
        with tempfile.TemporaryDirectory() as folder:
            transport = StdioServerParameters(command=sys.executable,
                args=["-B", str(Path(__file__).resolve().parents[1] / "server.py")],
                env={"LOW_POLY_WORKSPACE_DIR": folder, "LOW_POLY_UPDATE_CHECK": "0"})
            async with Client(transport, read_timeout_seconds=15) as client:
                tools = {item.name: item for item in (await client.list_tools()).tools}
                self.assertEqual(tools["compose_low_poly_scene"].input_schema["required"], ["request"])
                response = await client.call_tool("compose_low_poly_scene", {"request": "Uma arraia atravessa o vidro."})
                self.assertFalse(response.is_error, response.content)
                self.assertEqual(response.structured_content["status"], "needs_subjects")
            self.assertFalse(list(Path(folder).iterdir()))

    async def test_composed_scene_records_a_preview_review(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": folder}):
            def build(script, *args, timeout):
                destination = Path(args[args.index("--out") + 1])
                destination.mkdir(parents=True, exist_ok=True)
                if script == "build-preview.mjs":
                    (destination / "scene.html").write_text("scene", encoding="utf-8")
                elif script == "render.mjs":
                    picture = Image.new("RGB", (128, 72))
                    for y in range(72):
                        for x in range(128):
                            picture.putpixel((x, y), (x * 2, y * 3, (x + y) % 256))
                    picture.save(destination / "preview.png")
                else:
                    self.fail(script)

            with patch("server.run_node", side_effect=build):
                result = await compose_low_poly_scene("Avenida urbana ao entardecer, sem pessoas e sem carros.",
                                                      project="filme", name="avenida")
            self.assertEqual(result["status"], "ready")
            self.assertEqual(result["visual_review"]["status"], "ready")
            self.assertGreater(result["visual_review"]["preview_metrics"]["entropy_bits"], 1)
            self.assertIn("preview", result["artifacts"])
            self.assertTrue(Path(result["artifacts"]["preview"]["path"]).is_file())

    async def test_failed_capture_publishes_an_editable_scene_with_review_needed(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": folder}):
            def build(script, *args, timeout):
                if script == "render.mjs":
                    raise RuntimeError("Chromium indisponível")
                destination = Path(args[args.index("--out") + 1])
                destination.mkdir(parents=True, exist_ok=True)
                (destination / "scene.html").write_text("scene", encoding="utf-8")

            with patch("server.run_node", side_effect=build):
                result = await compose_low_poly_scene("Avenida urbana vazia.", project="filme", name="avenida")
            self.assertEqual(result["status"], "needs_refinement")
            self.assertEqual(result["next_tool"], "get_low_poly_status")
            self.assertIn("Chromium indisponível", result["visual_review"]["warnings"][0])
            self.assertTrue(Path(result["artifacts"]["viewer"]["path"]).is_file())

    async def test_unsupported_request_asks_for_subjects_without_writing(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": folder}):
            result = await compose_low_poly_scene("Uma arraia atravessa uma lâmina de vidro.")
            self.assertEqual(result["status"], "needs_subjects")
            self.assertFalse(list(Path(folder).iterdir()))


if __name__ == "__main__":
    unittest.main()
