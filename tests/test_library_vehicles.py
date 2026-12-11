"""Licensed local vehicles are insertable without publishing their source files."""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from composition import visual_review
from library_assets import catalog, vehicle_path
from scene_spec import SceneObject, SceneSpec
from server import add_low_poly_vehicle_asset, build_revision, director_state, get_low_poly_local_vehicle_asset


class VehicleLibraryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        models = self.root / "Models"
        models.mkdir()
        (models / "Sample Car.glb").write_bytes(b"glTF-local-test")
        self.enterContext(patch("library_assets.VEHICLES", models))
        self.enterContext(patch.dict(os.environ, {
            "LOW_POLY_WORKSPACE_DIR": str(self.root / "workspace"),
            "LOW_POLY_PROJECT_ROOTS": "", "LOW_POLY_UPDATE_CHECK": "0",
        }))

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))

    async def test_catalog_exact_asset_and_scene_insertion(self):
        with patch("library_assets.ROOT", self.root):
            listed = catalog("vehicles", "Sample Car")
        self.assertEqual(listed["next_tool"], "add_low_poly_vehicle_asset")
        self.assertEqual(listed["assets"][0]["id"], "vehicle:Sample Car")
        self.assertFalse(listed["assets"][0]["shareable"])
        self.assertEqual(vehicle_path("vehicle:Sample Car").name, "Sample Car.glb")
        self.assertEqual(get_low_poly_local_vehicle_asset("vehicle:Sample Car")["asset_id"], "vehicle:Sample Car")

        base = build_revision("film", "test-scene", SceneSpec(name="test-scene"))
        result = await add_low_poly_vehicle_asset(
            "test-scene", base["revision"], "vehicle:Sample Car", "car-01", (3, 4, 0),
            project="film", scale=1.2, appearance="color",
        )
        self.assertNotEqual(result["revision"], base["revision"])
        self.assertTrue(result["viewer_local_only"])
        obj = director_state("film", "test-scene")["scene"]["objects"][0]
        self.assertEqual(obj["library_asset"], "vehicle:Sample Car")
        self.assertEqual(obj["kind"], "library_vehicle")
        self.assertEqual(obj["appearance"], "color")
        self.assertEqual(obj["location"], [3.0, 4.0, 0.0])

    async def test_missing_asset_and_bad_scale_do_not_publish_revision(self):
        base = build_revision("film", "test-scene", SceneSpec(name="test-scene"))
        with self.assertRaisesRegex(ValueError, "Veículo não encontrado"):
            await add_low_poly_vehicle_asset("test-scene", base["revision"], "vehicle:Missing", "car-01", (0, 0, 0), project="film")
        with self.assertRaises(ValueError):
            vehicle_path("vehicle:../Sample Car")
        with self.assertRaisesRegex(ValueError, "escala uniforme"):
            SceneObject(id="car-01", kind="library_vehicle", library_asset="vehicle:Sample Car", scale=(1, 2, 1))
        self.assertEqual(director_state("film", "test-scene")["revision"], base["revision"])

    async def test_visual_review_counts_a_library_model_as_a_vehicle(self):
        scene = SceneSpec(name="car", objects=[
            SceneObject(id="car-01", kind="library_vehicle", library_asset="vehicle:Sample Car", appearance="color")
        ])
        review = visual_review(scene, "Mostre um carro")
        self.assertEqual(review["checks"]["vehicles"], 1)
        self.assertFalse(any("forma básica" in warning for warning in review["warnings"]))
        excluded = visual_review(scene, "Sem carros")
        self.assertTrue(any("carros" in warning for warning in excluded["warnings"]))
