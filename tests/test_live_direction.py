"""A directed scene can reach the monitor before its visual refinement is complete."""

import unittest

from direction import DirectionBrief, RecordedDirection, read_direction


class LiveDirectionTests(unittest.TestCase):
    def test_staging_can_be_published_then_refined_in_the_same_scene(self):
        request = "Monte o arquivo da foto, com as duas estantes e o corredor estreito."
        create = DirectionBrief(
            action="create", intent="Mostrar a profundidade do corredor.",
            staging="Duas fileiras de gaveteiros delimitam uma faixa estreita de piso.",
        )
        first = read_direction(request, create, {"project": "arquivo"})
        self.assertEqual(first["next_tool"], "compose_low_poly_scene")
        self.assertEqual(first["live_preview"]["refine_after_publication"], ["form", "cinematography", "check"])
        self.assertEqual(RecordedDirection(**first["direction"]).for_publication("create")["phase"], "blocking")

        context = {"project": "arquivo", "scene_id": "arquivo-a", "revision": "000000000001"}
        adjust = DirectionBrief(
            action="revise", intent="Revelar a janela ao fundo.", change="Abaixar a estante da direita.",
            preserve="Manter a trajetória desenhada da câmera e a posição da janela.",
        )
        result = read_direction("Baixe só essa estante.", adjust, context)
        self.assertEqual(result["next_tool"], "revise_low_poly_scene")
        self.assertEqual(result["arguments"]["base_revision"], context["revision"])
        self.assertEqual(result["arguments"]["scene_id"], context["scene_id"])
        self.assertEqual(RecordedDirection(**result["direction"]).for_publication("revise")["phase"], "blocking")

    def test_planning_and_unresolved_questions_never_offer_live_publication(self):
        for action, question in [("discuss", None), ("plan", None), ("create", "A seta pertence a quem?")]:
            brief = DirectionBrief(action=action, intent="Discutir o esboço.", staging="Uma câmera sobe.", question=question)
            result = read_direction("Pense comigo.", brief, {"project": "arquivo"})
            self.assertNotIn("live_preview", result)
            self.assertNotIn("direction", result)
            with self.assertRaises(ValueError):
                RecordedDirection(request="Pense comigo.", brief=brief, phase="blocking").for_publication("create")

    def test_blocking_still_needs_an_identifiable_composition(self):
        brief = DirectionBrief(action="create", intent="Realizar uma ideia.")
        result = read_direction("Vamos criar.", brief, {"project": "arquivo"})
        self.assertEqual(result["next_tool"], "plan_low_poly_direction")
        self.assertIn("staging", result["missing"])
        with self.assertRaises(ValueError):
            RecordedDirection(request="Vamos criar.", brief=brief, phase="blocking").for_publication("create")
