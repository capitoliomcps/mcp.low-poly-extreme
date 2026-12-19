"""Local, reproducible retrieval, with neither a film drive nor a model."""
import asyncio
import csv
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from mcp.client import Client
from mcp.client.stdio import StdioServerParameters

import film_studies as fs
from direction import DirectionBrief
from server import plan_low_poly_direction


ROOT = Path(__file__).resolve().parents[1]
LIFT = "Ela sente medo e quer convencer o outro passageiro de que está tudo bem. Ele precisa acreditar."


class RepertoireTests(unittest.TestCase):
    def setUp(self):
        self.empty = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": self.empty}))

    def test_curated_sources_and_measurements(self):
        ids = set()
        sources = {
            "yojimbo-1961": (6, 111, 308, 838),
            "metropolis-2001": (6, 108, 1080, 865),
            "bastardos-inglorios-2009": (7, 153, 469, None),
            "memento-2000": (8, 114, 1840, 1228),
            "era-uma-vez-no-oeste-1968": (8, 166, 1219, 967),
        }
        self.assertEqual(set(fs._FILMS), set(sources))
        for film, (count, *expected) in sources.items():
            entries = list(fs._read(film))
            self.assertEqual(len(entries), count)
            for terms, card in entries:
                self.assertNotIn(card["id"], ids)
                ids.add(card["id"])
                self.assertTrue(all(card.values()) and all(terms))
                self.assertEqual(fs.film_studies(card["id"], DirectionBrief()), [card])
            with (fs._ROOT / f"{film}.csv").open(encoding="utf-8") as data:
                rows = list(csv.DictReader(data))
            starts = [r["subtitle_starts"] for r in rows]
            subtitles = None if all(value == "" for value in starts) else sum(map(int, starts))
            self.assertEqual([len(rows), sum(int(r["visual_changes"]) for r in rows), subtitles], expected)
            for _, card in entries:
                previous = 0
                for span in card["time"].split(" e "):
                    self.assertRegex(span, r"^\d{2}:[0-5]\d:[0-5]\d–\d{2}:[0-5]\d:[0-5]\d$")
                    begin, end = [sum(n * factor for n, factor in zip(map(int, stamp.split(":")), (3600, 60, 1)))
                                  for stamp in span.split("–")]
                    self.assertTrue(previous <= begin < end <= float(rows[-1]["end_s"]), card["id"])
                    previous = end
            self.assertEqual([r["end_s"] for r in rows[:-1]], [r["start_s"] for r in rows[1:]])

    def test_optional_context_keeps_the_directors_record_identical(self):
        brief = DirectionBrief(action="create", intent="Ela quer acalmá-lo.", form="Dois passageiros.",
                               staging="Ele interrompe o gesto.", cinematography="Plano de dois.",
                               check="Quem tentou ajudar?")
        plan = plan_low_poly_direction(LIFT, brief=brief)
        control = plan_low_poly_direction(LIFT, brief=brief, use_film_studies=False)
        cards = plan["context"].pop("film_studies")
        self.assertEqual([c["id"] for c in cards], ["Y05", "M03"])
        self.assertEqual(plan, control)
        self.assertEqual(list(Path(self.empty).iterdir()), [])

    def test_scope_and_titles(self):
        for request, expected in [("Olhe METRÓPOLIS e o papel da arquitetura", ["M02"]),
                                   ("uma bala em Yojimbo", ["Y06"]),
                                   ("com medo mas sem a cinemateca", []),
                                   ("medo sem referências", []),
                                   ("Acenda a luz verde.", []),
                                   ("Uma sombra medonha.", []),
                                   ("Como dirigir o reencontro?", ["Y04"])]:
            with self.subTest(request=request):
                self.assertEqual([n["id"] for n in fs.film_studies(request, DirectionBrief())], expected)
        for action in ("inspect", "export", "open"):
            self.assertFalse(fs.film_studies(LIFT, DirectionBrief(action=action)))
        self.assertFalse(fs.film_studies("Corte mais cedo.", DirectionBrief(action="revise", preserve=LIFT)))
        self.assertFalse(fs.film_studies(LIFT, DirectionBrief(action="revise", question="Qual tomada?")))

    def test_silent_performance_cues(self):
        brief = DirectionBrief(action="discuss")
        for request, expected in (
            ("Ele tamborila os dedos na mesa.", ["B05", "O01"]),
            ("Rever a atuação sem expressão facial.", ["M03"]),
            ("Ele tamborila os dedos sem referências.", []),
        ):
            with self.subTest(request=request):
                self.assertEqual([c["id"] for c in fs.film_studies(request, brief)], expected)

    def test_titles_and_camera_notes(self):
        for title, code in (("Inglourious Basterds", "B01"), ("Inglorious Bastards", "B01"),
                            ("Amnésia", "N01"), ("Amnesia de Nolan", "N01"),
                            ("Once Upon a Time in the West", "O01")):
            with self.subTest(title=title):
                self.assertEqual([c["id"] for c in fs.film_studies(title, DirectionBrief())], [code])
        brief = DirectionBrief(action="plan", cinematography="Grua sobre o teto.")
        self.assertEqual([c["id"] for c in fs.film_studies("Apresentar a cidade.", brief)], ["O04"])
        self.assertFalse(fs.film_studies("Memento sem referências", brief))
        self.assertFalse(fs.film_studies("Ela tem amnésia.", DirectionBrief()))

    def test_new_mcp_client_without_film_files(self):
        async def check():
            transport = StdioServerParameters(command=sys.executable, args=["-B", str(ROOT / "server.py")],
                                              env={"LOW_POLY_WORKSPACE_DIR": self.empty, "LOW_POLY_UPDATE_CHECK": "0"})
            async with Client(transport, read_timeout_seconds=20) as client:
                self.assertIn("context.film_studies", client.instructions)
                for code in ("B05", "N05", "O04"):
                    result = await client.call_tool("plan_low_poly_direction", {
                        "request": f"Discutir {code}", "brief": {"action": "discuss"}})
                    self.assertFalse(result.is_error, result.content)
                    cards = result.structured_content["context"]["film_studies"]
                    self.assertEqual([c["id"] for c in cards], [code])
                    self.assertEqual(cards, fs.film_studies(code, DirectionBrief()))
                for enabled in (True, False):
                    result = await client.call_tool("plan_low_poly_direction", {
                        "request": LIFT, "brief": {"action": "discuss", "intent": "Testar a leitura."},
                        "use_film_studies": enabled})
                    self.assertFalse(result.is_error, result.content)
                    payload = result.structured_content
                    self.assertIsNone(payload["next_tool"])
                    self.assertEqual([r["id"] for r in payload["context"].get("film_studies", [])],
                                     ["Y05", "M03"] if enabled else [])
        asyncio.run(check())
