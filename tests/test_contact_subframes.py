"""Regression tests for the source-clock contact audit."""

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
NODE = shutil.which(os.environ.get("LOW_POLY_NODE") or "node")
FPS = 24
METRES_PER_FRAME = (80 / 3.6) / FPS
CROSSING = 1.45
THICKNESS = .02


def crossing_scene(*, windows=(), lateral_clearance=0, teleport=False):
    """At 80 km/h the contact fits between both displayed frames and 240 Hz source samples."""
    mover = {
        "id": "em-movimento", "kind": "cube", "scale": [THICKNESS, .14, .3],
        "location": [-(CROSSING - 1) * METRES_PER_FRAME, lateral_clearance, 0],
    }
    destination = [(2 - CROSSING) * METRES_PER_FRAME, lateral_clearance, 0]
    scene = {
        "name": "auditoria-subquadros", "preset": "studio", "insertion_appearance": "color",
        "animation": {"fps": FPS, "frames": 8, "speed_windows": list(windows)},
        "objects": [mover, {"id": "obstaculo", "kind": "cube", "scale": [THICKNESS, .14, .3]}],
    }
    if teleport:
        scene["pose_events"] = {"em-movimento": [{"at": CROSSING, "location": destination}]}
    else:
        mover["keyframes"] = [{"frame": 2, "location": destination}]
    return scene


@unittest.skipUnless(NODE and (ROOT / "node_modules" / "three").is_dir(), "Node.js e node_modules são necessários")
class ContactSubframeTests(unittest.TestCase):
    def check(self, scene):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "scene.json"
            path.write_text(json.dumps(scene), encoding="utf-8")
            result = subprocess.run(
                [NODE, str(ROOT / "scripts" / "check-contacts.mjs"), "--spec", str(path)],
                cwd=ROOT, capture_output=True, text=True, timeout=60,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def single_swept_contact(self, report):
        self.assertEqual(report["contacts"], [], "displayed frames alone miss this contact")
        self.assertEqual(len(report["between_frames"]), 1)
        contact = report["between_frames"][0]
        self.assertEqual({contact["a"], contact["b"]}, {"em-movimento", "obstaculo"})
        self.assertEqual(contact["method"], "swept_obb")
        self.assertLess(abs(contact["source_frame"] - CROSSING), THICKNESS / METRES_PER_FRAME + 1e-6)
        return contact

    def test_thin_contact_at_80_kmh_is_found_between_source_samples(self):
        contact = self.single_swept_contact(self.check(crossing_scene()))
        self.assertEqual((contact["start_frame"], contact["end_frame"]), (1, 2))
        self.assertAlmostEqual(contact["screen_frame"], contact["source_frame"], places=6)

    def test_retiming_moves_the_screen_contact_without_moving_its_source(self):
        normal = self.single_swept_contact(self.check(crossing_scene()))
        for rate in (.5, 4):
            with self.subTest(rate=rate):
                retimed = self.single_swept_contact(self.check(crossing_scene(
                    windows=[{"start": 0, "end": 7 / FPS, "rate": rate}],
                )))
                self.assertAlmostEqual(retimed["source_frame"], normal["source_frame"], places=6)
                self.assertAlmostEqual(retimed["screen_frame"], 1 + (normal["source_frame"] - 1) / rate, places=6)

    def test_freeze_has_no_motion_and_thaw_can_resume_the_same_contact(self):
        frozen = self.check(crossing_scene(windows=[{"start": 0, "end": 7 / FPS, "rate": 0}]))
        self.assertEqual(frozen["contacts"], [])
        self.assertEqual(frozen["between_frames"], [])
        thawed = self.single_swept_contact(self.check(crossing_scene(
            windows=[{"start": 0, "end": 3 / FPS, "rate": 0}],
        )))
        self.assertEqual((thawed["start_frame"], thawed["end_frame"]), (4, 5))
        self.assertAlmostEqual(thawed["screen_frame"], thawed["source_frame"] + 3, places=6)

    def test_instant_pose_change_does_not_sweep_the_space_it_skips(self):
        report = self.check(crossing_scene(teleport=True))
        self.assertEqual(report["contacts"], [])
        self.assertEqual(report["between_frames"], [])

    def test_fast_parallel_clearance_does_not_produce_a_collision(self):
        report = self.check(crossing_scene(lateral_clearance=.19))
        self.assertEqual(report["contacts"], [])
        self.assertEqual(report["between_frames"], [])

    def test_subframe_sample_is_reported_separately_from_a_translation_sweep(self):
        scene = crossing_scene()
        mover = scene["objects"][0]
        mover["location"][0] = -.4 * METRES_PER_FRAME
        mover["keyframes"][0]["location"][0] = .6 * METRES_PER_FRAME
        mover["keyframes"][0]["rotation_z"] = 20
        report = self.check(scene)
        self.assertEqual(report["contacts"], [])
        self.assertEqual(len(report["between_frames"]), 1)
        contact = report["between_frames"][0]
        self.assertEqual(contact["method"], "subframe_sample")
        self.assertAlmostEqual(contact["source_frame"], 1.4, places=6)

    def test_car_at_80_kmh_passes_a_walker_at_5_kmh_on_a_separate_line(self):
        seconds = 24 / FPS
        scene = {
            "name": "passagem-rapida", "preset": "studio",
            "animation": {"fps": FPS, "frames": 25},
            "objects": [
                {"id": "carro", "kind": "car", "location": [-8, 0, 0], "keyframes": [
                    {"frame": 25, "location": [-8 + seconds * (80 / 3.6), 0, 0]},
                ]},
                {"id": "pedestre", "kind": "actor", "actor": {"model": "male"},
                 "location": [0, 2.5, 0], "keyframes": [
                    {"frame": 25, "location": [seconds * (5 / 3.6), 2.5, 0]},
                ]},
            ],
        }
        report = self.check(scene)
        self.assertEqual(report["checked"], ["carro", "pedestre"])
        self.assertEqual(report["contacts"], [])
        self.assertEqual(report["between_frames"], [])

    def test_mcp_reports_between_frame_hit_as_possible_contact(self):
        import server

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "LOW_POLY_WORKSPACE_DIR": directory, "LOW_POLY_UPDATE_CHECK": "0",
        }):
            revision = "abcdef123456"
            path = Path(directory) / "default" / "auditoria" / "revisions" / revision
            path.mkdir(parents=True)
            spec = server.SceneSpec.model_validate(crossing_scene())
            (path / "scene.json").write_text(spec.model_dump_json(), encoding="utf-8")
            (path / "revision.json").write_text(json.dumps({"scene_id": "auditoria", "revision": revision}), encoding="utf-8")
            response = asyncio.run(server.mcp.call_tool(
                "check_low_poly_contacts", {"scene_id": "auditoria", "revision": revision, "clearance": 0},
            ))
        report = response.structured_content or json.loads(response.content[0].text)
        self.single_swept_contact(report)
        self.assertFalse(report["ok"])
        self.assertTrue(any("em-movimento" in line and "obstaculo" in line for line in report["summary"]))
