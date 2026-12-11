"""Trajetória inicial: the first route drawn for a target, read from the revision history, is always one reset away.

Nothing is stored to keep it, so every scene has it, including scenes made before this existed."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from paths import PathLook
from scene_spec import SceneSpec
from test_trajectory_library import NODE_READY, camera_poses


class InitialTrajectoryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(temp)
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": temp, "LOW_POLY_UPDATE_CHECK": "0"}))

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))
        import server
        self.s = server
        self.spec = SceneSpec(name="cena", animation={"frames": 49, "fps": 24}, objects=[
            {"id": "carro", "kind": "cube", "location": [0, 0, 0], "keyframes": [{"frame": 49, "location": [6, 0, 0]}]},
            {"id": "poste", "kind": "pillar", "location": [3, 3, 0]}],
            camera={"location": [-6, -10, 4], "target": [0, 0, 0.5], "lens": 32,
                    "keyframes": [{"frame": 49, "location": [4, -9, 5], "target": [6, 2, 0.5]}]})
        self.base = server.build_revision("filme", "cena", self.spec)["revision"]

    def revisions(self):
        return sorted(p.name for p in (self.root / "filme" / "cena" / "revisions").iterdir() if not p.name.startswith("."))

    def scene_at(self, revision):
        return json.loads((self.root / "filme" / "cena" / "revisions" / revision / "scene.json").read_text())

    async def draw_three_versions(self):
        """The director's case: a first straight trace, then rewrites until the first shape is gone."""
        s = self.s
        first = await s.apply_low_poly_path("filme", "cena", self.base, "camera", [(-6, -10), (0, -4), (5, -9)])
        second = await s.apply_low_poly_path("filme", "cena", first["revision"], "camera", [(-6, -10), (2, 0), (5, -9)],
                                             interpolation="bezier", aim="path")
        third = await s.apply_low_poly_path("filme", "cena", second["revision"], "camera", [(-8, 0), (0, 6), (9, 2), (4, -9)],
                                            interpolation="bezier", aim="path", aim_pitch=-10,
                                            looks=[PathLook(height_offset=h) for h in (3, -1, 0, 2)])
        return first, second, third

    async def test_the_first_drawn_route_comes_back_exactly(self):
        s = self.s
        first, second, third = await self.draw_three_versions()
        before = self.revisions()
        shown = s.get_low_poly_initial_trajectory("cena", "camera", "filme")
        self.assertEqual(self.revisions(), before, "reading the initial trajectory publishes nothing")
        initial = shown["initial"]
        self.assertEqual(initial["revision"], first["revision"])
        self.assertEqual(initial["path"], first["scene"]["ground_paths"]["camera"])
        self.assertTrue(initial["check"]["ok"])
        self.assertFalse(initial["is_current"])
        self.assertEqual(initial["clock"], {"frames": 49, "fps": 24, "speed_windows": []})
        back = await s.reset_low_poly_trajectory("cena", "camera", third["revision"], "initial",
                                                 expected_initial_revision=initial["revision"], project="filme")
        self.assertEqual(back["scene"]["ground_paths"]["camera"], first["scene"]["ground_paths"]["camera"],
                         "exact frames, points and look: nothing re-timed")
        self.assertEqual({k: v for k, v in back["scene"].items() if k != "ground_paths"},
                         {k: v for k, v in third["scene"].items() if k != "ground_paths"},
                         "only the trajectory went back; the rest of the scene is today's")
        self.assertEqual(back["reset"], {"to": "initial", "target": "camera", "initial_revision": first["revision"]})
        # The initial one stays the first drawn, however many times the route changes or goes back.
        again = s.get_low_poly_initial_trajectory("cena", "camera", "filme")["initial"]
        self.assertEqual(again["revision"], first["revision"])
        self.assertTrue(again["is_current"])
        if NODE_READY:
            frames = [1, 9.5, 25, 37, 49]
            original, reset = camera_poses([first["scene"], back["scene"]], frames)
            self.assertEqual(original, reset, "the camera plays exactly as on the first trace")

    async def test_without_a_trace_returns_to_the_original_movement(self):
        s = self.s
        first, second, third = await self.draw_three_versions()
        authored = s.get_low_poly_initial_trajectory("cena", "camera", "filme")["authored"]
        self.assertIsNone(authored["path"])
        self.assertTrue(authored["check"]["ok"])
        plain = await s.reset_low_poly_trajectory("cena", "camera", third["revision"], "authored", project="filme")
        self.assertNotIn("camera", plain["scene"].get("ground_paths", {}))
        self.assertEqual(plain["scene"], self.scene_at(self.base), "the scene as it was created, authored camera included")
        # The history still has the first trace: going back to it remains possible after removing the route.
        initial = s.get_low_poly_initial_trajectory("cena", "camera", "filme")["initial"]
        self.assertEqual(initial["revision"], first["revision"])
        back = await s.reset_low_poly_trajectory("cena", "camera", plain["revision"], "initial", project="filme")
        self.assertEqual(back["scene"]["ground_paths"]["camera"], first["scene"]["ground_paths"]["camera"])

    async def test_each_target_has_its_own_initial_and_ids_are_normalized(self):
        s = self.s
        first, _, third = await self.draw_three_versions()
        car_one = await s.apply_low_poly_path("filme", "cena", third["revision"], "carro", [(0, 0), (6, 3)])
        car_two = await s.apply_low_poly_path("filme", "cena", car_one["revision"], "object:carro", [(0, 0), (2, 5), (6, 0)],
                                              interpolation="bezier")
        for spelling in ("carro", "object:carro"):
            car = s.get_low_poly_initial_trajectory("cena", spelling, "filme")
            self.assertEqual(car["target"], "object:carro")
            self.assertEqual(car["initial"]["path"], car_one["scene"]["ground_paths"]["carro"])
        self.assertEqual(s.get_low_poly_initial_trajectory("cena", "camera", "filme")["initial"]["revision"], first["revision"])
        back = await s.reset_low_poly_trajectory("cena", "carro", car_two["revision"], project="filme")
        self.assertEqual(back["scene"]["ground_paths"]["carro"], car_one["scene"]["ground_paths"]["carro"])
        self.assertEqual(back["scene"]["ground_paths"]["camera"], third["scene"]["ground_paths"]["camera"],
                         "resetting the car leaves the camera alone")

    async def test_never_drawn_stale_and_changed_history_are_refused_without_publishing(self):
        s = self.s
        never = s.get_low_poly_initial_trajectory("cena", "object:poste", "filme")
        self.assertIsNone(never["initial"])
        self.assertTrue(never["authored"]["is_current"])
        with self.assertRaisesRegex(ValueError, "ainda não teve trajetória desenhada"):
            await s.reset_low_poly_trajectory("cena", "object:poste", self.base, "initial", project="filme")
        same = await s.reset_low_poly_trajectory("cena", "object:poste", self.base, "authored", project="filme")
        self.assertEqual(same["revision"], self.base, "nothing to change: no new revision")
        first, second, third = await self.draw_three_versions()
        before = self.revisions()
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await s.reset_low_poly_trajectory("cena", "camera", second["revision"], project="filme")
        with self.assertRaisesRegex(ValueError, "mudou desde a prévia"):
            await s.reset_low_poly_trajectory("cena", "camera", third["revision"], expected_initial_revision=second["revision"],
                                              project="filme")
        self.assertEqual(self.revisions(), before)

    async def test_an_initial_route_longer_than_the_scene_is_refused_without_cutting(self):
        s = self.s
        first = await s.apply_low_poly_path("filme", "cena", self.base, "carro", [(0, 0), (6, 3)])
        plain = await s.reset_low_poly_trajectory("cena", "carro", first["revision"], "authored", project="filme")
        shorter = await s.revise_low_poly_scene("cena", plain["revision"], "filme",
                                                changes=s.SceneChanges(animation={"frames": 24, "fps": 24}))
        initial = s.get_low_poly_initial_trajectory("cena", "carro", "filme")["initial"]
        self.assertFalse(initial["check"]["ok"])
        self.assertIn("Nada foi cortado", initial["check"]["problems"][0])
        self.assertTrue(initial["check"]["clock_changed"])
        with self.assertRaisesRegex(ValueError, "Nada foi cortado"):
            await s.reset_low_poly_trajectory("cena", "carro", shorter["revision"], project="filme")

    async def test_scenes_made_before_this_feature_have_their_initial_too(self):
        # A history written by hand, the way older versions wrote it: only parent_revision links the revisions.
        s = self.s
        first, _, third = await self.draw_three_versions()
        for revision in self.revisions():
            meta = self.root / "filme" / "cena" / "revisions" / revision / "revision.json"
            stamp = meta.stat()
            data = json.loads(meta.read_text())
            meta.write_text(json.dumps({k: v for k, v in data.items() if k in {"project", "scene_id", "revision",
                                                                                 "parent_revision", "created_at"}}))
            # This simulates an old metadata shape, not a newly published revision. Preserve the publication
            # timestamp because latest_revision deliberately uses the file mtime to select the current head.
            os.utime(meta, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(s.get_low_poly_initial_trajectory("cena", "camera", "filme")["initial"]["revision"], first["revision"])


if __name__ == "__main__":
    unittest.main()
