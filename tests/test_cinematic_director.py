"""Camera moves remain within the same authored scene and preserve its spatial identities."""

import json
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


class PlatformCameraTests(unittest.TestCase):
    def platform(self, variant):
        fixtures = Path(__file__).parent / "fixtures"
        raw = json.loads((fixtures / f"platform-{variant}.json").read_text())
        cameras = json.loads((fixtures / "platform-cameras.json").read_text())
        return raw, {**raw, **cameras, "active_camera": "geral"}

    def test_named_moves_and_world_lighting_preserve_the_two_performances(self):
        for variant in ("yes", "no"):
            raw, data = self.platform(variant)
            original = SceneSpec.model_validate(raw)
            for lighting in ("platform_dusk_v1", "platform_diffuse_v1", "platform_night_v1"):
                saved = SceneSpec.model_validate({**data, "lighting": lighting})
                self.assertEqual(SceneSpec.model_validate_json(saved.model_dump_json()), saved)
                self.assertEqual(saved.camera, original.camera)
                self.assertEqual(saved.choreography, original.choreography)
                self.assertEqual(saved.direction, original.direction)
                self.assertEqual(saved.objects, original.objects)
                self.assertEqual(plan_camera_move(saved, "Órbita", "viajante")["status"], "needs_manual_edit")
                self.assertNotIn("event_move", saved.cameras[1].model_dump())

    def test_event_camera_validates_proposals_before_installing_tracks(self):
        from choreography import compile_choreography, prepare_choreography
        from choreography_spec import StoryCue
        from paths import draw_ground_path
        from server import entry_check

        _, data = self.platform("yes")
        zoom = data["cameras"][-1]
        del zoom["lens"]
        zoom["event_move"]["ratio"] = 7
        spec = SceneSpec.model_validate(data)
        self.assertEqual(spec.cameras[-1].lens, 32)
        with self.assertRaises(ValueError):
            SceneSpec.model_validate({**data, "camera": {**data["camera"], "event_move": zoom["event_move"]}})
        points = [(0, 0), (1, 1)]
        with self.assertRaisesRegex(ValueError, "concorrente"):
            draw_ground_path(spec, "camera:geral", points)
        key, path = draw_ground_path(spec, "camera:dupla", points)
        self.assertFalse(entry_check(data, "camera:geral", path.model_dump(mode="json"))["ok"])
        spec.ground_paths["camera:geral"] = path
        with self.assertRaisesRegex(ValueError, "concorrente"):
            prepare_choreography(spec)
        spec.ground_paths = {key: path}
        saved = prepare_choreography(spec)
        self.assertEqual(SceneSpec.model_validate_json(saved.model_dump_json()), saved)
        spec.ground_paths = {}
        for edit, expected in [("cue", "concorrente"), ("remove", "evento dirigido"), ("timing", "Janela")]:
            proposed = spec.choreography.plan.model_copy(deep=True)
            event = next(e for e in proposed.events if e.id == "saida")
            if edit == "cue":
                event.participants.append("camera:geral")
                event.cues.append(StoryCue(target="camera:geral", at=8, lens=50))
            elif edit == "remove":
                proposed.events.remove(event)
            else:
                event.resolve_at = 9.6
            with self.subTest(edit=edit), self.assertRaisesRegex(ValueError, expected):
                compile_choreography(spec, proposed)
        with self.assertRaisesRegex(ValueError, "evento dirigido"):
            prepare_choreography(spec.model_copy(update={"choreography": None}))

    def test_rejected_event_camera_edits_never_enter_history(self):
        import asyncio
        import os
        import server
        from choreography_spec import StoryCue

        _, data = self.platform("yes")
        spec = SceneSpec.model_validate(data)
        proposal = spec.choreography.plan.model_copy(deep=True)
        event = next(e for e in proposal.events if e.id == "saida")
        event.participants.append("camera:geral")
        event.cues.append(StoryCue(target="camera:geral", at=8, lens=50))
        rev = "aaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {
            "LOW_POLY_WORKSPACE_DIR": folder, "LOW_POLY_COMPACT_HISTORY": "0",
        }):
            path = Path(folder) / "teste" / spec.name / "revisions" / rev
            path.mkdir(parents=True)
            (path / "scene.json").write_text(spec.model_dump_json())
            (path / "revision.json").write_text(json.dumps(dict(project="teste", scene_id=spec.name,
                                                                revision=rev, created_at="2026-12-18")))

            def history():
                return {p: p.read_bytes() if p.is_file() else None for p in Path(folder).rglob("*")}

            before = history()
            with self.assertRaisesRegex(ValueError, "concorrente"):
                asyncio.run(server.apply_low_poly_path("teste", spec.name, rev, "camera:geral", [(0, 0), (1, 1)]))
            with self.assertRaisesRegex(ValueError, "concorrente"):
                server.plan_low_poly_choreography(spec.name, "teste", proposal)
            with self.assertRaisesRegex(ValueError, "concorrente"):
                asyncio.run(server.configure_low_poly_choreography(spec.name, rev, "teste", proposal))
            with self.assertRaisesRegex(ValueError, "evento dirigido"):
                asyncio.run(server.configure_low_poly_choreography(spec.name, rev, "teste", clear=True))
            self.assertEqual(history(), before)
            self.assertEqual(SceneSpec.model_validate_json((path / "scene.json").read_bytes()), spec)

    def test_invalid_event_or_conflicting_controls_are_rejected(self):
        for patch in ({"event": "ausente"}, {"duration_s": 3}, {"shift_x": 10001}):
            _, data = self.platform("no")
            data["cameras"][0]["event_move"].update(patch)
            with self.assertRaises(ValueError):
                SceneSpec.model_validate(data)
        _, data = self.platform("no")
        with self.assertRaisesRegex(ValueError, "concorrente"):
            SceneSpec.model_validate({**data, "animation": {**data["animation"], "camera_orbit": 20}})
        with self.assertRaises(ValueError):
            SceneSpec.model_validate({**data, "lighting": "platform_dusk_v2"})
        data["cameras"][-1]["event_move"]["ratio"] = 3
        with self.assertRaisesRegex(ValueError, "250 mm"):
            SceneSpec.model_validate(data)
        _, data = self.platform("no")
        data["choreography"]["plan"]["continuity"].update(camera="camera:zoom", fixed_lens=85)
        with self.assertRaisesRegex(ValueError, "lente fixa"):
            SceneSpec.model_validate({**data, "active_camera": "zoom"})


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
