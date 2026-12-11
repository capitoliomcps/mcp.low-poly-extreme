"""Regression tests for planning through the MCP without rendering a scene."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mcp.client import Client
from mcp.client.stdio import StdioServerParameters

from direction import DirectionBrief, RecordedDirection
from scene_spec import SceneSpec
from server import build_revision, get_low_poly_scene, plan_low_poly_direction


ROOT = Path(__file__).resolve().parents[1]
PLAN = "plan_low_poly_direction"


class DirectionProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_text_only_client_can_discover_and_follow_the_next_step(self):
        request = "Ainda estamos pensando. Como mostrar que uma peça de cerâmica é frágil?"
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary) / "output"
            transport = StdioServerParameters(
                command=sys.executable,
                args=["-B", str(ROOT / "server.py")],
                env={"LOW_POLY_WORKSPACE_DIR": str(workspace), "LOW_POLY_UPDATE_CHECK": "0"},
            )
            async with Client(transport, read_timeout_seconds=15) as client:
                tools = await client.list_tools()
                planner = next(tool for tool in tools.tools if tool.name == PLAN)
                self.assertEqual(planner.input_schema["required"], ["request"])
                result = await client.call_tool(PLAN, {"request": request})
                self.assertFalse(result.is_error, result.content)
                payload = result.structured_content
                self.assertEqual(payload["status"], "needs_input")
                self.assertEqual(payload["step"], "intent")
                self.assertIn("action", payload["missing"])
                fallback = next(item.text for item in result.content if item.type == "text")
                self.assertEqual(json.loads(fallback), payload)

                result = await client.call_tool(PLAN, {
                    "request": request,
                    "brief": {"action": "discuss", "intent": "Sugerir como mostrar fragilidade."},
                })
                self.assertFalse(result.is_error, result.content)
                self.assertEqual(result.structured_content["status"], "ready")
                self.assertIsNone(result.structured_content["next_tool"])
            self.assertFalse(list(workspace.rglob("*")))


class DirectionWorkflowTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.workspace = Path(folder)
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": folder}))

    def test_complete_brief_retains_user_constraints_and_creative_choices_separately(self):
        request = "Faça a arraia deslizar por cima do vidro. Use do anexo apenas a luz."
        brief = DirectionBrief(
            action="create", intent="Deixar o público perceber a distância entre a arraia e o vidro.",
            requirements=["A arraia passa por cima do vidro.", "Usar do anexo apenas a luz."],
            assumptions=["A câmera está abaixo do vidro."],
            staging="A sombra alcança a borda antes da ponta da nadadeira.",
            form="Dorso largo facetado que afina até a cauda e as extremidades das nadadeiras.",
            cinematography="Luz lateral baixa atravessa o vidro e destaca as nadadeiras.",
            check="No meio do plano, sombra e barriga continuam separadas por uma faixa de luz.",
        )
        result = plan_low_poly_direction(request, brief=brief)
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["next_tool"], "compose_low_poly_scene")
        self.assertEqual(result["direction"]["request"], request)
        for field in ("requirements", "assumptions", "form", "staging", "check"):
            self.assertEqual(result["direction"]["brief"][field], getattr(brief, field))
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_question_stops_even_an_explicit_generation_action(self):
        brief = DirectionBrief(action="create", question="O que deve atravessar a janela?")
        result = plan_low_poly_direction("Faça ela atravessar a janela.", brief=brief)
        self.assertEqual(result["status"], "needs_clarification")
        self.assertIsNone(result["next_tool"])
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_unresolved_or_discussion_only_brief_cannot_authorize_publication(self):
        fields = {
            "intent": "Explorar a dobra do papel.", "staging": "O vértice cede.",
            "form": "Vinco estreito.", "cinematography": "Luz rasante.", "check": "O vinco lê-se de perfil.",
        }
        for brief in [
            DirectionBrief(action="create", intent=fields["intent"]),
            DirectionBrief(action="create", question="Qual é o vinco?", **fields),
            DirectionBrief(action="plan", **fields),
        ]:
            with self.subTest(brief=brief), self.assertRaises(ValueError):
                RecordedDirection(request="Vamos pensar o movimento.", brief=brief).for_publication("create")

    def test_visual_proposal_walks_through_each_stage_without_publishing(self):
        request = "Só planeje uma embalagem que parece flutuar. Quero discutir a cena primeiro."
        fields = {"action": "plan", "intent": "Criar a impressão de suspensão."}
        for step, addition in [
            ("staging", {"staging": "A caixa fica acima da mesa, separada de sua sombra."}),
            ("craft", {"form": "Dobras marcam as quinas longas da caixa.",
                       "cinematography": "Uma luz lateral alonga a sombra sobre a mesa."}),
            ("review", {"check": "O vão entre caixa e sombra é visível do início ao fim."}),
        ]:
            result = plan_low_poly_direction(request, brief=DirectionBrief(**fields))
            self.assertEqual((result["status"], result["step"]), ("needs_input", step))
            self.assertTrue(set(addition).issubset(result["missing"]))
            fields.update(addition)
        result = plan_low_poly_direction(request, brief=DirectionBrief(**fields))
        self.assertEqual(result["status"], "ready")
        self.assertIsNone(result["next_tool"])
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_focused_revision_of_legacy_scene_only_needs_change_continuity_and_check(self):
        scene_id, revision = "rochedo", "0123456789ab"
        folder = self.workspace / "filme" / scene_id / "revisions" / revision
        folder.mkdir(parents=True)
        spec = SceneSpec(name="rochedo", objects=[{"id": "pedra", "kind": "rock"}])
        (folder / "scene.json").write_text(spec.model_dump_json(), encoding="utf-8")
        metadata = {
            "project": "filme", "scene_id": scene_id, "revision": revision,
            "parent_revision": None, "name": "rochedo", "created_at": "2026-01-01T00:00:00Z",
            "width": 960, "height": 540, "frames": 120, "fps": 24, "duration_seconds": 5,
        }
        (folder / "revision.json").write_text(json.dumps(metadata), encoding="utf-8")
        original = {p: p.read_bytes() for p in self.workspace.rglob("*") if p.is_file()}

        args = {"project": "filme", "scene_id": scene_id, "base_revision": revision}
        request = "Só aproxime a câmera para a fenda do rochedo ficar visível."
        fields = dict(action="revise", intent="Revelar a fenda.", change="Aproximar a câmera.")
        partial = plan_low_poly_direction(request, **args, brief=DirectionBrief(**fields))
        self.assertEqual(partial["status"], "needs_input")
        self.assertIn("preserve", partial["missing"])
        brief = DirectionBrief(**fields, preserve="Manter pedra, posição e luz.",
                               check="A fenda fica visível e o rochedo segue no mesmo lugar.")
        result = plan_low_poly_direction(request, **args, brief=brief)
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["next_tool"], "revise_low_poly_scene")
        self.assertTrue(result["context"])
        self.assertEqual(result["direction"]["brief"]["preserve"], brief.preserve)
        current = {p: p.read_bytes() for p in self.workspace.rglob("*") if p.is_file()}
        self.assertEqual(current, original)

    def test_saved_direction_follows_its_own_branch_across_legacy_edits(self):
        def build_placeholder(script, *args, timeout):
            self.assertEqual(script, "build-preview.mjs")
            output = Path(args[args.index("--out") + 1])
            (output / "scene.html").touch()

        spec = SceneSpec(name="rochedo", objects=[{"id": "pedra", "kind": "rock"}])
        initial = RecordedDirection(request="Crie um rochedo fendido.", brief=DirectionBrief(
            action="create", intent="Mostrar a fenda.", staging="A pedra ocupa o centro.",
            form="Duas arestas irregulares.", cinematography="Luz rasante.",
            check="O vão separa as duas arestas.",
        ))
        adjustment = RecordedDirection(request="Quero ver melhor a sombra.", brief=DirectionBrief(
            action="revise", intent="Destacar a sombra.", change="Deslocar a luz.",
            preserve="A posição da pedra.", check="A sombra cruza a fenda.",
        ))
        with patch("server.run_node", side_effect=build_placeholder):
            base = build_revision("filme", "rochedo", spec, direction=initial)["revision"]
            adjusted = build_revision("filme", "rochedo", spec, base, adjustment)["revision"]
            legacy_after_adjustment = build_revision("filme", "rochedo", spec, adjusted)["revision"]
            legacy_sibling = build_revision("filme", "rochedo", spec, base)["revision"]

        for revision, source, record in [
            (adjusted, adjusted, adjustment),
            (legacy_after_adjustment, adjusted, adjustment),
            (legacy_sibling, base, initial),
        ]:
            with self.subTest(revision=revision):
                scene = get_low_poly_scene("rochedo", revision, project="filme")
                expected = {"revision": source, **record.for_publication(record.brief.action)}
                self.assertEqual(scene["direction"], expected)
                result = plan_low_poly_direction("E agora?", "filme", "rochedo", revision)
                self.assertEqual(result["context"]["previous_direction"], expected)


if __name__ == "__main__":
    unittest.main()
