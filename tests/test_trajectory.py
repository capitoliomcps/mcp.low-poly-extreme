"""Trajectory references remain attributable to the right scene and camera."""

import base64
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

from scene_spec import SceneSpec
from server import attach_low_poly_reference, build_revision, get_low_poly_trajectory, plan_low_poly_direction


class TrajectoryReferenceTests(unittest.TestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(root)
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": root}))

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))
        data = BytesIO()
        Image.new("RGB", (8, 8)).save(data, format="PNG")
        self.image = base64.b64encode(data.getvalue()).decode()

    def test_multiple_cameras_and_reference_notes_survive_reading_without_writing(self):
        scene = SceneSpec(
            name="ensaio", cameras=[{
                "id": "lateral", "name": "Câmera B", "location": [8, 0, 3], "target": [0, 0, 1],
            }], active_camera="lateral", ground_paths={"camera:lateral": {"keyframes": [
                {"frame": 1, "position": [8, 0]}, {"frame": 120, "position": [8, 6]},
            ]}},
        )
        base = build_revision("filme", "ensaio", scene)
        reference = attach_low_poly_reference(
            "esboco.png", "image/png", self.image, "filme", "trajectory",
            "Câmera B segue a seta azul.", "ensaio",
        )
        attach_low_poly_reference("outro.png", "image/png", self.image, "filme", "trajectory", "", "outra")
        before = {p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        result = get_low_poly_trajectory("filme", "ensaio", base["revision"], "camera:lateral")
        self.assertEqual(result["camera_count"], 2)
        self.assertEqual(result["active_camera"], "camera:lateral")
        self.assertEqual([ref["id"] for ref in result["references"]], [reference["id"]])
        self.assertEqual(result["references"][0]["notes"], "Câmera B segue a seta azul.")
        self.assertEqual(result["detail"]["ground_path"]["keyframes"][-1]["position"], [8, 6])
        context = plan_low_poly_direction("Veja a câmera B.", "filme", "ensaio", base["revision"])["context"]
        self.assertEqual(context["camera_count"], 2)
        self.assertEqual(context["camera"]["location"], [8, 0, 3])
        self.assertEqual(context["references"][0]["kind"], "trajectory")
        self.assertEqual({p: p.read_bytes() for p in self.root.rglob("*") if p.is_file()}, before)

    def test_legacy_images_keep_their_environment_meaning(self):
        reference = attach_low_poly_reference("legado.png", "image/png", self.image, "filme")
        path = self.root / "filme" / "references" / reference["id"] / "metadata.json"
        original = json.loads(path.read_text())
        for key in ("kind", "notes", "scene_id"):
            original.pop(key)
        path.write_text(json.dumps(original))
        from references import list_references
        restored = list_references(path.parent.parent)[0]
        self.assertEqual(restored["kind"], "environment")
        self.assertEqual(restored["notes"], "")
        self.assertIsNone(restored["scene_id"])
