"""Contact audits report intersections along directed movement."""

import asyncio
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

NODE_READY = shutil.which(os.environ.get("LOW_POLY_NODE") or "node") and (ROOT / "node_modules" / "three").is_dir()


class Workspace(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        os.environ["LOW_POLY_WORKSPACE_DIR"] = self.folder.name
        os.environ["LOW_POLY_UPDATE_CHECK"] = "0"
        import server
        self.server = server

    def tearDown(self):
        os.environ.pop("LOW_POLY_WORKSPACE_DIR", None)
        self.folder.cleanup()

    def revision(self, spec: dict) -> None:
        path = Path(self.folder.name) / "curta" / "rua" / "revisions" / "abcdef123456"
        path.mkdir(parents=True)
        (path / "scene.json").write_text(json.dumps(spec))
        (path / "revision.json").write_text(json.dumps({"scene_id": "rua", "revision": "abcdef123456"}))
        return path


@unittest.skipUnless(NODE_READY, "Node.js e node_modules são necessários")
class ContactTests(Workspace):
    def test_piece_with_only_a_temporal_offset_is_audited(self):
        spec = {
            "name": "offset",
            "animation": {"frames": 49, "fps": 24},
            "objects": [
                {"id": "caixa", "kind": "cube", "location": [-3, 0, 0]},
                {"id": "obstaculo", "kind": "cube", "location": [0, 0, 0]},
            ],
            "motion_offsets": {"caixa": [{"start_frame": 1, "end_frame": 49, "offset": [3, 0]}]},
        }
        self.revision(spec)
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta"))
        self.assertFalse(report["ok"])
        self.assertIn("caixa e obstaculo", report["summary"][0])

    def urban(self, olive_end: float) -> dict:
        spec = json.loads((ROOT / "examples" / "urban-take.json").read_text())
        olive = next(obj for obj in spec["objects"] if obj["id"] == "carro-oliva")
        olive["keyframes"][-1]["location"][0] = olive_end
        return spec

    def test_motorcycle_through_the_car_is_reported(self):
        self.revision(self.urban(19.6))  # the timing the example had before the fix
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta"))
        self.assertFalse(report["ok"])
        contact = report["contacts"][0]
        self.assertEqual((contact["a"], contact["b"]), ("moto-ambar", "carro-oliva"))
        self.assertLessEqual(contact["start_seconds"], 2.6)
        self.assertGreaterEqual(contact["end_seconds"], 3.0)
        self.assertIn("Possível contato entre moto-ambar e carro-oliva", report["summary"][0])
        self.assertIn("aproximadas", report["method"])

    def test_fixed_example_has_no_contacts(self):
        spec = json.loads((ROOT / "examples" / "urban-take.json").read_text())
        self.revision(spec)
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta", clearance=0))
        self.assertTrue(report["ok"])
        self.assertEqual(report["summary"], ["Nenhum possível contato entre objetos nesta revisão."])

    def test_riders_are_measured_in_their_pose(self):
        # The bind pose of Body-kun has open arms; measuring it made the rider "touch" the bus in the city example.
        spec = json.loads((ROOT / "examples" / "cidade-em-movimento.json").read_text())
        self.revision(spec)
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta", clearance=0.3))
        self.assertTrue(report["ok"], report["contacts"])
        self.assertTrue(any(n["a"] == "moto-marfim" and n["b"] == "onibus-linha-norte" for n in report["near_misses"]))


def box_scene(objects):
    return {"name": "teste", "preset": "studio", "lighting": "clay", "insertion_appearance": "color",
            "animation": {"frames": 24, "fps": 24}, "objects": objects}


def still(location, rotation_z=0):
    return [{"frame": 2, "location": location, "rotation_z": rotation_z}]


OFFSET_CUBE = {"vertices": [[4.5, -.5, 0], [5.5, -.5, 0], [5.5, .5, 0], [4.5, .5, 0],
                            [4.5, -.5, 1], [5.5, -.5, 1], [5.5, .5, 1], [4.5, .5, 1]],
               "faces": [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]}


def offset_mesh():
    """A part drawn 5 m away from its pivot, turned 90°: its box centre must rotate with it."""
    return {"id": "offset", "kind": "mesh", "rotation_z": 90, "parts": [OFFSET_CUBE], "keyframes": still([0, 0, 0], 90)}


@unittest.skipUnless(NODE_READY, "Node.js e node_modules são necessários")
class BoxGeometryTests(Workspace):
    """Reproductions from the Codex review (revisao/06/low-poly-*.json), one per finding."""

    def check(self, objects, clearance=0.3):
        self.revision(box_scene(objects))
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta", clearance=clearance))
        return {(c["a"], c["b"]) for c in report["contacts"]}, {(c["a"], c["b"]) for c in report["near_misses"]}

    def test_scaled_box_keeps_its_centre(self):
        # A 1×1×4 cube reaches 4 m; a cube at 3,8 m overlaps it. A centre left at 0,5 m missed it.
        contacts, _ = self.check([{"id": "tall", "kind": "cube", "scale": [1, 1, 4], "keyframes": still([0, 0, 0])},
                                  {"id": "obstacle", "kind": "cube", "location": [0, 0, 3.8]}])
        self.assertEqual(contacts, {("tall", "obstacle")})

    def test_native_landing_changes_contact_volume_without_a_path(self):
        contacts, _ = self.check([
            {"id": "ator", "kind": "actor", "actor": {"model": "universal_pro", "motion": "Jump_Land"}},
            {"id": "near", "kind": "cube", "location": [0, 0, 1.5], "scale": [.1, .1, .1]},
            {"id": "far", "kind": "cube", "location": [6, 0, 1.5], "scale": [.1, .1, .1]},
        ], clearance=0)
        self.assertEqual(contacts, {("ator", "near")})

    def test_translated_scaled_actor_is_measured_after_bone_matrices_update(self):
        contacts, _ = self.check([
            {"id": "person", "kind": "actor", "actor": {"model": "male"}, "location": [8, 4, 0],
             "scale": [.55, .55, .55], "rotation_z": 90, "keyframes": still([8, 4, 0], 90)},
            {"id": "real", "kind": "cube", "location": [8, 4, .45], "scale": [.12, .12, .15]},
            {"id": "ghost", "kind": "cube", "location": [12.4, 6.2, .45], "scale": [.12, .12, .15]},
        ], clearance=0)
        self.assertEqual(contacts, {("person", "real")})

    def test_rotated_offset_part_is_found_where_it_is(self):
        contacts, _ = self.check([offset_mesh(), {"id": "obstacle", "kind": "cube", "location": [0, 5, 0]}])
        self.assertEqual(contacts, {("offset", "obstacle")})

    def test_rotated_offset_part_is_not_found_where_it_was(self):
        contacts, near = self.check([offset_mesh(), {"id": "obstacle", "kind": "cube", "location": [5, 0, 0]}])
        self.assertEqual(contacts, set())
        self.assertEqual(near, set())

    def test_clearance_is_measured_in_metres_on_every_axis(self):
        # 10 m long, 0,1 m thick: the gap to the obstacle is 0,20 m, under the 0,30 m clearance.
        contacts, near = self.check([
            {"id": "thin", "kind": "cube", "scale": [10, 0.1, 1], "keyframes": still([0, 0, 0])},
            {"id": "obstacle", "kind": "cube", "location": [0, 0.3, 0], "scale": [1, 0.1, 1]}])
        self.assertEqual(contacts, set())
        self.assertEqual(near, {("thin", "obstacle")})

    def test_turning_vehicle_box_needs_the_world_box_too(self):
        # In the city example the turning motorcycle's oriented box pokes past the bus side, but the posed
        # geometry stays 0,14–0,20 m away: a near miss, not a possible contact.
        spec = json.loads((ROOT / "examples" / "cidade-em-movimento.json").read_text())
        self.revision(spec)
        report = asyncio.run(self.server.check_low_poly_contacts("rua", project="curta", clearance=0.3))
        self.assertEqual(report["contacts"], [])


if __name__ == "__main__":
    unittest.main()
