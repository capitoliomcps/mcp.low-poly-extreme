import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from camera_moves import CardStore, Library, Move, check_times, compile_prompt, de, a, suggest, timecode  # noqa: E402


class LibraryTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.workspace = Path(self.folder.name)
        self.library = Library(self.workspace)

    def tearDown(self):
        self.folder.cleanup()

    def test_builtin_library_loads_the_guide_and_extras(self):
        moves, rules, _ = self.library.load()
        guide = [m for m in moves.values() if m.source.get("kind") == "guia"]
        self.assertGreaterEqual(len(guide), 9)
        self.assertEqual(len(rules), 5)
        for move in moves.values():
            for pair in move.pairs_with:
                self.assertIn(pair.id, moves, f"{move.id} combina com um movimento inexistente")

    def test_director_example_becomes_over_the_shoulder_with_drone(self):
        result = suggest(self.library, "uma câmera persegue o motoqueiro pelas costas", subject="o motoqueiro")
        first = result["suggestions"][0]
        self.assertEqual(first["move_id"], "chase-over-the-shoulder")
        self.assertEqual(first["secondary_move_id"], "drone-god-view")
        self.assertEqual(first["text"], "um tracking over the shoulder do motoqueiro com lente de 24 mm ou 35 mm, "
                                        "enquanto uma segunda câmera num drone acompanha o movimento de cima em god view")

    def test_secondary_camera_can_be_refused(self):
        result = suggest(self.library, "persegue o motoqueiro pelas costas", subject="o motoqueiro", with_secondary=False)
        self.assertIsNone(result["suggestions"][0]["secondary_move_id"])
        self.assertNotIn("drone", result["suggestions"][0]["text"])

    def test_secondary_camera_matches_the_request_not_an_earlier_suggestion(self):
        self.library.save(Move(id="aaa-primeiro", name="Primeiro", what="Primeiro movimento.",
                               prompt_pt="um drone acompanha {subject}", keywords=["teste-diretor"]))
        self.library.save(Move(id="bbb-segundo", name="Segundo", what="Segundo movimento.",
                               prompt_pt="um push in {de_subject}", keywords=["teste-diretor"],
                               pairs_with=[{"id": "drone-god-view", "keywords": ["drone"]}]))
        result = suggest(self.library, "teste-diretor", subject="o homem", limit=2)
        self.assertEqual([s["move_id"] for s in result["suggestions"]], ["aaa-primeiro", "bbb-segundo"])
        self.assertIsNone(result["suggestions"][1]["secondary_move_id"])
        requested = suggest(self.library, "teste-diretor com drone", subject="o homem", limit=2)
        self.assertEqual(requested["suggestions"][1]["secondary_move_id"], "drone-god-view")

    def test_english_line(self):
        result = suggest(self.library, "a camera chases the rider from behind", subject_en="the rider", language="en")
        self.assertTrue(result["suggestions"][0]["text"].startswith("Over-the-shoulder tracking shot close behind the rider"))

    def test_descriptions_reach_the_expected_moves(self):
        cases = {
            "aproxima devagar no rosto dela": "push-in",
            "a câmera sobe no final mostrando a cidade": "crane-up",
            "gira em volta do herói": "orbit",
            "efeito vertigo no corredor": "dolly-zoom",
            "a moto vem em direção à câmera": "low-tracking-front",
            "acompanha de perfil enquanto ela caminha": "truck-lateral",
        }
        for description, move_id in cases.items():
            with self.subTest(description=description):
                self.assertEqual(suggest(self.library, description)["suggestions"][0]["move_id"], move_id)

    def test_unknown_description_returns_a_note(self):
        result = suggest(self.library, "xyzzy")
        self.assertEqual(result["suggestions"], [])
        self.assertIn("save_camera_movement", result["note"])

    def test_director_moves_grow_the_library_and_win_the_search(self):
        self.library.save(Move(id="snorricam", name="Snorricam", what="Câmera presa ao corpo do personagem.",
                               prompt_pt="uma snorricam presa ao peito {de_subject}, com lente de {lens}",
                               lenses=["18 mm"], keywords=["presa ao corpo", "snorricam"]))
        result = suggest(self.library, "câmera presa ao corpo do motoqueiro", subject="o motoqueiro")
        self.assertEqual(result["suggestions"][0]["move_id"], "snorricam")
        self.assertEqual(result["suggestions"][0]["text"], "uma snorricam presa ao peito do motoqueiro, com lente de 18 mm")
        saved = json.loads((self.workspace / "camera-library.user.json").read_text())
        self.assertEqual(saved["moves"][0]["source"]["kind"], "diretor")
        self.assertTrue(self.library.remove("snorricam"))
        self.assertFalse(self.library.remove("snorricam"))

    def test_broken_template_is_refused_when_saving(self):
        # Codex review, finding 7: '{subject' was saved and later took suggest() down.
        for template in ["câmera passa por {subject", "câmera passa por subject}", "câmera em {sujeito}", "lente {lens!r}"]:
            with self.subTest(template=template), self.assertRaisesRegex(ValueError, "Template prompt_pt inválido"):
                Move(id="quebrado", name="Quebrado", what="x", prompt_pt=template, keywords=["passa"])
        with self.assertRaisesRegex(ValueError, "secondary_pt"):
            Move(id="quebrado", name="Quebrado", what="x", prompt_pt="ok {subject}", secondary_pt="e {", keywords=["passa"])

    def test_invalid_legacy_entries_do_not_break_suggestions(self):
        (self.workspace / "camera-library.user.json").write_text(json.dumps({"version": 1, "usage": {}, "moves": [
            {"id": "legado", "name": "Legado", "what": "x", "prompt_pt": "câmera passa por {subject", "keywords": ["persegu*"]},
            "lixo",
        ]}))
        result = suggest(self.library, "uma câmera persegue o motoqueiro pelas costas", subject="o motoqueiro")
        self.assertEqual(result["suggestions"][0]["move_id"], "chase-over-the-shoulder")
        self.assertIn("legado", result["ignored_moves"])

    def test_usage_is_counted(self):
        self.library.record_use("orbit", None, "orbit")
        _, _, usage = self.library.load()
        self.assertEqual(usage["orbit"], 2)

    def test_portuguese_contractions(self):
        self.assertEqual(de("o motoqueiro"), "do motoqueiro")
        self.assertEqual(de("a moto"), "da moto")
        self.assertEqual(de("Ana"), "de Ana")
        self.assertEqual(a("o rosto"), "ao rosto")
        self.assertEqual(a("a torre"), "à torre")


class CardsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.scene = Path(self.folder.name) / "cena"
        self.scene.mkdir()
        self.store = CardStore(self.scene)

    def tearDown(self):
        self.folder.cleanup()

    def test_add_edit_disable_and_remove(self):
        deck, first = self.store.add(text="um push in lento", start=2, end=4, duration=7)
        deck, second = self.store.add(text="um tracking over the shoulder", start=0.5, end=2, duration=7)
        self.assertEqual([c.id for c in deck.cards], [second.id, first.id])  # sorted by start
        self.assertEqual(deck.version, 2)
        deck, edited = self.store.update(first.id, duration=7, text="um push in bem lento", end=5.25, enabled=False)
        self.assertEqual((edited.text, edited.start, edited.end, edited.enabled), ("um push in bem lento", 2, 5.25, False))
        deck = self.store.remove(second.id)
        self.assertEqual([c.id for c in deck.cards], [first.id])

    def test_times_are_checked_against_the_scene(self):
        with self.assertRaisesRegex(ValueError, "dura 7,00 s"):
            self.store.add(text="x", start=1, end=8, duration=7)
        with self.assertRaisesRegex(ValueError, "terminar depois"):
            self.store.add(text="x", start=3, end=3, duration=7)

    def test_stale_versions_are_refused(self):
        deck, card = self.store.add(text="x", start=0, end=1, duration=7)
        self.store.update(card.id, duration=7, text="y", base_version=deck.version)
        with self.assertRaisesRegex(ValueError, "mudaram"):
            self.store.update(card.id, duration=7, text="z", base_version=deck.version)

    def test_prompt_lists_only_included_cards_with_timecodes(self):
        self.store.add(text="um tracking over the shoulder do motoqueiro", start=0.5, end=3.25, duration=7)
        deck, off = self.store.add(text="fora do prompt", start=4, end=5, duration=7)
        deck, _ = self.store.update(off.id, duration=7, enabled=False)
        self.store.add(text="uma grua subindo", start=5, end=7, duration=7)
        text = compile_prompt(scene_name="urban-take", revision="730fe1ec46d3", width=960, height=540,
                              fps=24, frames=168, deck=self.store.read())
        self.assertIn("[00:00.50 – 00:03.25] um tracking over the shoulder do motoqueiro", text)
        self.assertIn("[00:05.00 – 00:07.00] uma grua subindo", text)
        self.assertNotIn("fora do prompt", text)
        self.assertIn("7,00 s · 24 fps · 960×540", text)

    def test_end_of_a_fractional_duration_is_accepted(self):
        # Codex review, finding 6: 124 frames at 24 fps last 5.1666… s; the panel shows and sends 5,17.
        duration = 124 / 24
        for end in (duration, 5.17, round(duration, 2)):
            with self.subTest(end=end):
                start, clamped = check_times(4, end, duration)
                self.assertEqual(clamped, duration)
        with self.assertRaisesRegex(ValueError, "dura 5,17 s"):
            check_times(4, 5.18, duration)
        deck, card = self.store.add(text="até o fim", start=4, end=5.17, duration=duration)
        self.assertEqual(card.end, duration)
        text = compile_prompt(scene_name="x", revision="abcdef123456", width=960, height=540, fps=24, frames=124, deck=deck)
        self.assertIn("[00:04.00 – 00:05.17] até o fim", text)

    def test_timecode(self):
        self.assertEqual(timecode(0), "00:00.00")
        self.assertEqual(timecode(61.5), "01:01.50")


@unittest.skipUnless(os.environ.get("LOW_POLY_SERVER_TESTS", "1") == "1", "server tests disabled")
class ServerCardsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        os.environ["LOW_POLY_WORKSPACE_DIR"] = self.folder.name
        os.environ["LOW_POLY_UPDATE_CHECK"] = "0"
        import server
        self.server = server
        revision = Path(self.folder.name) / "curta" / "rua" / "revisions" / "abcdef123456"
        revision.mkdir(parents=True)
        (revision / "scene.json").write_text(json.dumps({"name": "rua", "animation": {"frames": 168, "fps": 24}}))
        (revision / "revision.json").write_text(json.dumps({
            "project": "curta", "scene_id": "rua", "revision": "abcdef123456", "parent_revision": None,
            "name": "rua", "created_at": "2026-11-28T00:00:00+00:00", "width": 960, "height": 540,
            "fps": 24, "frames": 168, "duration_seconds": 7}))
        self.revision = revision

    def tearDown(self):
        os.environ.pop("LOW_POLY_WORKSPACE_DIR", None)
        self.folder.cleanup()

    def test_cards_flow_and_prompt_file(self):
        s = self.server
        idea = s.suggest_camera_movement("uma câmera persegue o motoqueiro pelas costas", subject="o motoqueiro", start=0.5, end=3)
        best = idea["suggestions"][0]
        added = s.add_camera_card("rua", best["text"], 0.5, 3, project="curta",
                                  move_id=best["move_id"], secondary_move_id=best["secondary_move_id"])
        self.assertEqual(added["camera_cards"]["in_prompt"], 1)
        card_id = added["card"]["id"]
        s.update_camera_card("rua", card_id, project="curta", end=3.5)
        exported = s.export_camera_prompt("rua", "abcdef123456", project="curta")
        self.assertIn("[00:00.50 – 00:03.50] um tracking over the shoulder do motoqueiro", exported["prompt_text"])
        self.assertTrue((self.revision / "prompt.txt").is_file())
        self.assertIn("prompt", exported["artifacts"])
        listing = s.list_camera_movements()
        self.assertGreaterEqual(len(listing["moves"]), 13)
        self.assertEqual(s.read_camera_prompt("curta", "rua", "abcdef123456"), exported["prompt_text"])
        state = s.director_state("curta", "rua")
        self.assertEqual(state["camera_cards"]["cards"][0]["timecode"], "00:00.50 – 00:03.50")
        s.remove_camera_card("rua", card_id, project="curta")
        self.assertEqual(s.get_camera_cards("rua", project="curta")["camera_cards"]["cards"], [])
        usage = json.loads((Path(self.folder.name) / "camera-library.user.json").read_text())["usage"]
        self.assertEqual(usage, {"chase-over-the-shoulder": 1, "drone-god-view": 1})

    def test_video_export_writes_prompt_next_to_the_mp4(self):
        import asyncio
        from unittest.mock import patch
        s = self.server
        video = self.revision / "video"
        video.mkdir()
        (video / "preview.png").write_bytes(b"png")
        (video / "scene.mp4").write_bytes(b"mp4")
        (self.revision / "scene.html").write_text("<!doctype html>")
        s.add_camera_card("rua", "uma grua subindo", 5, 7, project="curta")
        with patch("server.run_node") as renderer:
            result = asyncio.run(s.export_low_poly_scene("rua", "abcdef123456", "curta"))
            renderer.assert_not_called()
        self.assertTrue((video / "prompt.txt").is_file())
        self.assertIn("[00:05.00 – 00:07.00] uma grua subindo", result["prompt_text"])
        self.assertTrue(result["artifacts"]["prompt"]["path"].endswith("video/prompt.txt"))
        self.assertEqual(result["prompt_download"]["mimeType"], "text/plain")


if __name__ == "__main__":
    unittest.main()
