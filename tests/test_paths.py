import asyncio
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from pydantic import ValidationError

from paths import PathLook, draw_ground_path
from scene_spec import SceneChanges, SceneSpec
from server import apply_low_poly_path, build_revision, latest_revision, revise_low_poly_scene


class GroundPathTest(unittest.TestCase):
    def test_length_timing_and_global_clock(self):
        scene = SceneSpec(name="cena", animation={
            "fps": 10, "frames": 21, "speed_windows": [{"start": 0.5, "end": 1.5, "rate": 0.5}],
        })
        _, route = draw_ground_path(scene, "camera", [(1, 1), (1, 1), (1, 3), (7, 3)], 6, 21)
        self.assertEqual([key.frame for key in route.keyframes], [6, 8.5, 16])
        self.assertEqual(route.keyframes[-1].position, (7, 3))

    def test_invalid_paths_do_not_move_a_target(self):
        scene = SceneSpec(name="cena", animation={
            "fps": 24, "frames": 24, "speed_windows": [{"start": 0, "end": 0.5, "rate": 0}],
        })
        with self.assertRaisesRegex(ValueError, "parado"):
            draw_ground_path(scene, "camera", [(1, 1), (2, 1)], 1, 13)
        with self.assertRaisesRegex(ValueError, "diferentes"):
            draw_ground_path(scene, "camera", [(1, 1), (1, 1)])
        with self.assertRaisesRegex(ValueError, "não existe"):
            draw_ground_path(scene, "personagem", [(1, 1), (2, 1)])
        with self.assertRaises(ValidationError):
            SceneSpec(name="cena", ground_paths={"solto": {"keyframes": [
                {"frame": 1, "position": [0, 0]}, {"frame": 2, "position": [1, 0]},
            ]}})

    def test_camera_look_is_kept_on_each_anchor(self):
        scene = SceneSpec(name="cena", animation={"frames": 25, "fps": 24})
        looks = [PathLook(look_pitch=-55), PathLook(), PathLook(look_yaw=20, look_pitch=15)]
        _, route = draw_ground_path(scene, "camera", [(0, 0), (2, 0), (4, 1)], aim="path", looks=looks)
        self.assertEqual([(key.look_yaw, key.look_pitch) for key in route.keyframes], [(0, -55), (0, 0), (20, 15)])
        self.assertEqual(route.model_dump(mode="json")["keyframes"][0]["look_pitch"], -55)
        with self.assertRaisesRegex(ValueError, "exigem aim=path"):
            draw_ground_path(scene, "camera", [(0, 0), (1, 0)], looks=[PathLook(look_pitch=-10), PathLook()])
        with self.assertRaisesRegex(ValueError, "só para câmeras"):
            draw_ground_path(SceneSpec(name="cena", objects=[{"id": "ator", "kind": "cube"}]), "ator",
                             [(0, 0), (1, 0)], aim="path", looks=[PathLook(), PathLook()])

    def test_height_is_position_and_works_while_keeping_the_direction(self):
        scene = SceneSpec(name="cena", animation={"frames": 25, "fps": 24},
                          cameras=[{"id": "drone", "name": "Drone", "location": [0, 0, 8], "target": [5, 0, 2]}])
        for target in ("camera", "camera:drone"):
            _, route = draw_ground_path(scene, target, [(0, 0), (3, 0), (3, 0), (6, 2)],
                                        looks=[PathLook(height_offset=4), PathLook(height_offset=-2.6),
                                               PathLook(height_offset=50), PathLook()])
            self.assertEqual(route.aim, "keep")
            dumped = route.model_dump(mode="json")["keyframes"]
            self.assertEqual([key.get("height_offset") for key in dumped], [4, -2.6, None],
                             "the repeated point is dropped together with its own cue")
            self.assertFalse(any("look_pitch" in key or "look_yaw" in key for key in dumped))
            SceneSpec.model_validate({**scene.model_dump(mode="json"), "ground_paths": {target: route.model_dump(mode="json")}})
        with self.assertRaisesRegex(ValueError, "uma direção de câmera para cada ponto"):
            draw_ground_path(scene, "camera", [(0, 0), (3, 0)], looks=[PathLook(height_offset=1)] * 3)

    def test_marker_cues_are_validated(self):
        for bad in ({"look_pitch": 81}, {"look_yaw": -181}, {"height_offset": 501}, {"height_offset": float("nan")},
                    {"height_offset": float("inf")}, {"look_pitch": 1, "roll": 2}):
            with self.assertRaises(ValidationError, msg=bad):
                PathLook(**bad)
        keys = [{"frame": 1, "position": [0, 0], "height_offset": 1}, {"frame": 9, "position": [2, 0]}]
        with self.assertRaisesRegex(ValidationError, "valem só para câmeras"):
            SceneSpec(name="cena", objects=[{"id": "ator", "kind": "cube"}], ground_paths={"ator": {"keyframes": keys}})
        with self.assertRaisesRegex(ValidationError, "só valem com aim=path"):
            SceneSpec(name="cena", ground_paths={"camera": {"keyframes": [{**keys[0], "look_pitch": -20}, keys[1]]}})
        legacy = SceneSpec(name="cena", ground_paths={"camera": {"keyframes": [{"frame": 1, "position": [0, 0]},
                                                                               {"frame": 9, "position": [2, 0]}]}})
        self.assertEqual(legacy.model_dump(mode="json")["ground_paths"]["camera"],
                         {"keyframes": [{"frame": 1.0, "position": [0.0, 0.0]}, {"frame": 9.0, "position": [2.0, 0.0]}]},
                         "routes without cues gain no new keys")


class PathPublicationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": temp}))
        self.barrier = None

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()
            if self.barrier:
                self.barrier.wait(timeout=5)

        self.enterContext(patch("server.run_node", side_effect=build))
        scene = SceneSpec(name="cena", objects=[{"id": "camera", "kind": "cube", "location": [5, 4, 3]}],
                          cameras=[{"id": "lateral", "name": "Lateral", "location": [3, 1, 5], "target": [0, 0, 0]}])
        self.base = build_revision("filme", "cena", scene)["revision"]

    async def test_independent_camera_targets_and_idempotence(self):
        points = [(2, 3), (5, 9)]
        first = await apply_low_poly_path("filme", "cena", self.base, "object:camera", points)
        self.assertIn("object:camera", first["scene"]["ground_paths"])
        self.assertEqual(first["scene"]["objects"][0]["location"], [5, 4, 3])
        named = await apply_low_poly_path("filme", "cena", first["revision"], "camera:lateral", points)
        reused = await apply_low_poly_path("filme", "cena", named["revision"], "camera:lateral", points)
        self.assertEqual(reused["revision"], named["revision"])
        self.assertEqual(set(reused["scene"]["ground_paths"]), {"object:camera", "camera:lateral"})
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await apply_low_poly_path("filme", "cena", self.base, "camera", points)

    async def test_publication_keeps_camera_look_markers(self):
        result = await apply_low_poly_path(
            "filme", "cena", self.base, "camera", [(0, 0), (3, 0), (6, 2)], aim="path", aim_pitch=5,
            looks=[PathLook(look_pitch=-55), PathLook(look_pitch=-5), PathLook(look_yaw=25, look_pitch=20)],
        )
        keys = result["scene"]["ground_paths"]["camera"]["keyframes"]
        self.assertEqual([key.get("look_pitch", 0) for key in keys], [-55, -5, 20])
        self.assertEqual(keys[-1]["look_yaw"], 25)
        lifted = await apply_low_poly_path("filme", "cena", result["revision"], "camera:lateral", [(0, 0), (3, 0)],
                                           looks=[PathLook(height_offset=-1.5), PathLook(height_offset=2)])
        self.assertEqual([k["height_offset"] for k in lifted["scene"]["ground_paths"]["camera:lateral"]["keyframes"]], [-1.5, 2])
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await apply_low_poly_path("filme", "cena", result["revision"], "camera", [(0, 0), (3, 0)],
                                      looks=[PathLook(height_offset=1), PathLook()])
        with self.assertRaisesRegex(ValueError, "só para câmeras"):
            await apply_low_poly_path("filme", "cena", lifted["revision"], "object:camera", [(0, 0), (3, 0)],
                                      looks=[PathLook(height_offset=1), PathLook()])

    async def test_racing_chat_and_drawing_publish_one_then_explicit_branch_still_works(self):
        self.barrier = threading.Barrier(2)
        results = await asyncio.gather(
            apply_low_poly_path("filme", "cena", self.base, "camera", [(0, 0), (3, 0)]),
            revise_low_poly_scene("cena", self.base, "filme", changes=SceneChanges(lighting="overcast")),
            return_exceptions=True,
        )
        successes = [entry for entry in results if isinstance(entry, dict)]
        self.assertEqual(len(successes), 1, results)
        self.assertTrue(any(isinstance(entry, ValueError) and "outra revisão" in str(entry) for entry in results))
        self.assertEqual(latest_revision("filme", "cena").name, successes[0]["revision"])
        self.barrier = None
        branch = await revise_low_poly_scene("cena", self.base, "filme", changes=SceneChanges(lighting="golden_hour"))
        self.assertEqual(branch["parent_revision"], self.base)

    async def test_removing_a_subject_also_removes_its_path(self):
        routed = await apply_low_poly_path("filme", "cena", self.base, "object:camera", [(0, 0), (3, 0)])
        removed = await revise_low_poly_scene("cena", routed["revision"], "filme", remove_objects=["camera"])
        self.assertEqual(removed["parent_revision"], routed["revision"])
        folder = latest_revision("filme", "cena")
        updated = SceneSpec.model_validate_json((folder / "scene.json").read_text())
        self.assertEqual(updated.ground_paths, {})
