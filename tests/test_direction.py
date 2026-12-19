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
from direction_method import DIRECTING_PRINCIPLE, direction_guide, director_instructions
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
                self.assertIn(director_instructions(), client.instructions)
                tools = await client.list_tools()
                planner = next(tool for tool in tools.tools if tool.name == PLAN)
                self.assertIn("subtexto", planner.description)
                self.assertEqual(planner.input_schema["required"], ["request"])
                result = await client.call_tool(PLAN, {"request": request})
                self.assertFalse(result.is_error, result.content)
                payload = result.structured_content
                self.assertEqual(payload["status"], "needs_input")
                self.assertEqual(payload["step"], "intent")
                self.assertIn("hipóteses de subtexto", " ".join(payload["guide"]["actions"]))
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
                self.assertIn(DIRECTING_PRINCIPLE, result.structured_content["directing_notes"])
                take = next(tool for tool in tools.tools if tool.name == "plan_low_poly_take")
                self.assertTrue(take.annotations.read_only_hint)
                self.assertFalse(take.input_schema["additionalProperties"])
                self.assertEqual(take.input_schema["required"], ["project", "basis", "record", "operations", "preserve"])
                data = {"project": "estacao", "basis": {"kind": "new", "scene": {"name": "estacao"}},
                        "record": {"request": "Só a luz.", "brief": {"action": "plan"}},
                        "operations": [{"type": "light", "preset": "overcast"}], "preserve": []}
                planned = await client.call_tool(take.name, data)
                self.assertFalse(planned.is_error, planned.content)
                self.assertEqual(json.loads(planned.content[0].text), planned.structured_content)
                self.assertTrue(planned.structured_content["cinema"]["timeline"])
                again = await client.call_tool(take.name, dict(reversed(data.items())))
                self.assertEqual(planned.structured_content["plan_hash"], again.structured_content["plan_hash"])
            self.assertFalse(workspace.exists())


class DirectionWorkflowTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.workspace = Path(folder)
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": folder}))

    def test_key_and_coffee_allow_two_readings_without_adding_a_fact(self):
        request = "Só discuta a cena da chave. Rui promete voltar. Lia guarda a chave e deixa a segunda xícara cheia."
        facts = ["Rui promete voltar.", "Lia guarda a chave.", "A segunda xícara fica cheia."]
        for reading in ("Lia repete o ritual diário.", "Lia oferece uma ocasião para ele ficar."):
            brief = DirectionBrief(action="discuss", intent="O público não sabe se ele volta.",
                                   requirements=facts, assumptions=[reading],
                                   staging="Lia procura uma resposta ao deixar o café ao alcance dele.",
                                   check="A oferta continua aberta quando ela recolhe a chave?")
            result = plan_low_poly_direction(request, brief=brief)
            self.assertEqual(result["request"], request)
            self.assertEqual(result["brief"]["requirements"], facts)
            self.assertEqual(result["brief"]["assumptions"], [reading])
            self.assertNotIn("separação", json.dumps(result["brief"], ensure_ascii=False))
            self.assertNotIn("question", result["brief"])
            self.assertIsNone(result["next_tool"])
        self.assertFalse(list(self.workspace.iterdir()))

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

    def test_cinema_rules_reach_guided_planning_and_fresh_clients(self):
        from server import get_low_poly_capabilities
        guide = get_low_poly_capabilities()["creative_direction"]
        self.assertIn(DIRECTING_PRINCIPLE, guide["use"])
        self.assertEqual(guide["step_order"], ["intent", "staging", "craft", "review"])
        for step, marker in zip(guide["steps"], [
            "quem sabe o quê", "transforme emoção em tarefa", "espaço de saída", "aprovação artística",
        ], strict=True):
            matching = next(action for action in step["actions"] if marker in action)
            self.assertIn(matching, director_instructions())
            step["actions"].clear()
        self.assertTrue(all(step["actions"] for step in direction_guide()["steps"]))

    def test_photography_reaches_the_guide_and_briefs_without_becoming_a_requirement(self):
        from server import get_low_poly_capabilities, mcp

        guide = get_low_poly_capabilities()["creative_direction"]
        craft = next(step for step in guide["steps"] if step["id"] == "craft")
        note = next(line for line in craft["actions"] if "light_rig" in line)
        for marker in ("pergunta da cena", "profundidade", "contraste", "basis.scene", "fixas no espaço",
                       "light substitui", "scenery.groups", "contato", "objects", "actor.finish"):
            self.assertIn(marker, note)
        self.assertIn(note, mcp.instructions)
        request = "Quando percebemos a segunda pessoa?"
        fields = dict(intent="Adiar a descoberta.", staging="A segunda pessoa cruza a porta.")
        partial = plan_low_poly_direction(request, brief=DirectionBrief(action="plan", **fields))
        self.assertIn(note, partial["guide"]["actions"])
        for action in ("plan", "create"):
            brief = DirectionBrief(action=action, **fields, form="Perfil recortado.",
                                   cinematography="Contraluz.", check="O perfil surge ao cruzar a porta.")
            result = plan_low_poly_direction(request, brief=brief)
            self.assertIn(note, result["directing_notes"])
            self.assertNotIn("light_rig", json.dumps(result.get("direction", result.get("brief"))))

    def test_body_direction_and_review_are_default_even_without_timeline_editing(self):
        from direction_method import directing_notes
        for timeline in (True, False):
            guide = direction_guide(timeline=timeline)
            for step, marker, actions in [
                ("staging", "reação em cadeia", ("plan", "create")),
                ("review", "Amplitude não mede emoção", ("inspect", "revise", "export")),
            ]:
                lines = next(s for s in guide["steps"] if s["id"] == step)["actions"]
                line = next(s for s in lines if marker in s)
                self.assertIn(line, director_instructions(timeline=timeline))
                for action in actions:
                    self.assertIn(line, directing_notes(action, timeline=timeline))
        self.assertEqual(directing_notes("unknown"), [])

    def test_instructions_are_not_recorded_as_user_intent(self):
        request = "Ela guarda a chave. Preserve a dúvida sobre a volta dele."
        fields = dict(
            intent="Manter a promessa ambígua.", requirements=["Ela guarda a chave."],
            assumptions=["Talvez Lia queira que ele fique."], staging="Lia recolhe a chave após servir.",
            form="Chave recortada contra a mesa.", cinematography="Plano de dois, luz lateral.",
            check="A xícara fica cheia quando a chave sai de quadro.",
        )
        for action in ("discuss", "plan", "create"):
            with self.subTest(action=action):
                brief = DirectionBrief(action=action, **fields)
                result = plan_low_poly_direction(request, brief=brief)
                self.assertTrue(result["directing_notes"])
                if action == "create":
                    notes = " ".join(result["directing_notes"])
                    self.assertIn("list_low_poly_character_motions", notes)
                    self.assertIn("evidência de carga", notes)
                    record = RecordedDirection(**result["direction"]).for_publication("create")
                    self.assertEqual(record, {"request": request, "brief": {"action": action, **fields}})
                else:
                    self.assertIsNone(result["next_tool"])
                    self.assertNotIn("direction", result)
                    self.assertEqual(result["brief"]["assumptions"], fields["assumptions"])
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
        notes = " ".join(result["directing_notes"])
        self.assertIn("preserve corpos e revisões", notes)
        self.assertIn("expected_version", notes)
        self.assertNotIn("directing_notes", result["direction"])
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
