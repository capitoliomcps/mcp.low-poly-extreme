"""Camera moves remain within the same authored scene and preserve its spatial identities."""

import unittest
from pathlib import Path
import tempfile
from unittest.mock import patch

from cinematic_director import plan_camera_move
from scene_spec import SceneSpec
from server import direct_low_poly_camera_move, plan_low_poly_camera_move


def scene(**changes):
    data = {
        "name": "ensaio", "preset": "studio", "animation": {"frames": 121, "fps": 24},
        "camera": {"location": [0, -8, 3], "target": [0, 0, 1], "lens": 42},
        "objects": [{"id": "ator", "kind": "actor", "location": [0, 0, 0],
                     "actor": {"model": "male"}}],
    }
    data.update(changes)
    return SceneSpec.model_validate(data)


class CinematicDirectorTests(unittest.TestCase):
    def test_orbit_preserves_scene_identity_and_lens(self):
        original = scene()
        proposal = plan_camera_move(original, "A câmera contorna o ator.", degrees=90)
        self.assertEqual(proposal["status"], "ready")
        self.assertEqual(proposal["move"], "orbit")
        self.assertEqual(proposal["subject_id"], "ator")
        self.assertEqual(proposal["continuity"]["objects_preserved"], 1)
        self.assertEqual(proposal["camera"]["lens"], 42)
        self.assertEqual(len(proposal["camera"]["keyframes"]), 5)
        self.assertEqual(original.camera.keyframes, [])
        self.assertAlmostEqual(proposal["camera"]["keyframes"][-1]["location"][0], 8)

    def test_short_scene_does_not_repeat_the_initial_camera_frame(self):
        original = scene(animation={"frames": 3, "fps": 24})
        proposal = plan_camera_move(original, "A câmera contorna o ator.")
        self.assertEqual(proposal["status"], "ready")
        self.assertEqual([key["frame"] for key in proposal["camera"]["keyframes"]], [2, 3])

    def test_follow_uses_the_subjects_authored_motion(self):
        original = scene(objects=[{"id": "ator", "kind": "actor", "location": [0, 0, 0],
            "keyframes": [{"frame": 61, "location": [4, 2, 0]}, {"frame": 121, "location": [8, 3, 0]}]}])
        proposal = plan_camera_move(original, "A câmera acompanha o ator.")
        self.assertEqual(proposal["status"], "ready")
        self.assertEqual(proposal["camera"]["keyframes"][0]["location"], [4, -6, 3])
        self.assertEqual(proposal["camera"]["keyframes"][-1]["target"], [8, 3, 1])

    def test_orbit_tracks_a_moving_subject_instead_of_its_starting_mark(self):
        original = scene(objects=[{"id": "ator", "kind": "actor", "location": [0, 0, 0],
            "keyframes": [{"frame": 121, "location": [5, 0, 0]}]}])
        proposal = plan_camera_move(original, "A câmera contorna o ator.")
        middle = proposal["camera"]["keyframes"][2]
        self.assertAlmostEqual(middle["target"][0], 3)
        self.assertAlmostEqual(proposal["camera"]["keyframes"][-1]["target"][0], 5)

    def test_follow_uses_drawn_subject_route_without_repeating_frame_one(self):
        original = scene(ground_paths={"ator": {"keyframes": [
            {"frame": 1, "position": [0, 0]}, {"frame": 121, "position": [5, 2]}]}})
        proposal = plan_camera_move(original, "A câmera segue o ator.")
        self.assertEqual(proposal["status"], "ready")
        self.assertEqual([key["frame"] for key in proposal["camera"]["keyframes"]], [121])
        self.assertEqual(proposal["camera"]["keyframes"][-1]["target"], [5, 2, 1])

    def test_existing_camera_route_is_not_overwritten(self):
        original = scene(camera={"location": [0, -8, 3], "target": [0, 0, 1],
                                 "keyframes": [{"frame": 121, "location": [0, -4, 3], "target": [0, 0, 1]}]})
        proposal = plan_camera_move(original, "A câmera gira em volta do ator.")
        self.assertEqual(proposal["status"], "needs_manual_edit")

    def test_ambiguous_subject_and_unrecognized_move_are_reported(self):
        original = scene(objects=[{"id": "ator", "kind": "actor"}, {"id": "moto", "kind": "motorcycle"}])
        self.assertEqual(plan_camera_move(original, "A câmera orbita.")["status"], "needs_subject")
        self.assertEqual(plan_camera_move(original, "A câmera observa.", subject_id="ator")["status"], "needs_move")

    def test_follow_requires_motion_and_dolly_limits_proximity(self):
        original = scene()
        self.assertEqual(plan_camera_move(original, "A câmera segue o ator.")["status"], "needs_subject_motion")
        proposal = plan_camera_move(original, "A câmera aproxima do ator.", distance=50)
        self.assertEqual(proposal["status"], "ready")
        self.assertTrue(proposal["warnings"])
        last = proposal["camera"]["keyframes"][-1]["location"]
        self.assertGreaterEqual((last[0] ** 2 + last[1] ** 2) ** .5, 2.4)


class CameraToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_plan_and_publication_change_only_the_camera(self):
        original = scene()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "aaaaaaaaaaaa"
            path.mkdir()
            (path / "scene.json").write_text(original.model_dump_json())
            published = []
            def build(project, scene_id, edited, parent, direction, **options):
                published.append((edited, parent, options))
                return {"revision": "bbbbbbbbbbbb", "visual_review": {"status": "ready", "warnings": []}}
            with patch("server.revision_path", return_value=path), patch("server.latest_revision", return_value=path), patch("server.build_revision", side_effect=build):
                plan = plan_low_poly_camera_move("A câmera contorna o ator.", "ensaio", revision="aaaaaaaaaaaa")
                self.assertEqual(plan["next_tool"], "direct_low_poly_camera_move")
                result = await direct_low_poly_camera_move("A câmera contorna o ator.", "ensaio", "aaaaaaaaaaaa")
            self.assertEqual(result["status"], "ready")
            edited, parent, options = published[0]
            self.assertEqual(parent, "aaaaaaaaaaaa")
            self.assertEqual(edited.objects, original.objects)
            self.assertEqual(edited.camera.lens, original.camera.lens)
            self.assertEqual(len(edited.camera.keyframes), 5)
            self.assertTrue(options["require_current"])
            self.assertTrue(options["capture_preview"])


if __name__ == "__main__":
    unittest.main()
