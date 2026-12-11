import unittest
from asset_rules import asset_method,asset_warnings
from scene_spec import Vegetation,SceneObject,SceneSpec


class AssetRulesTests(unittest.TestCase):
    def test_families_and_variations_are_exposed_without_claiming_visual_certification(self):
        for category in ("vegetation","vehicles","characters"):
            self.assertEqual(list(asset_method(category)["rules"]),[category])
        self.assertIn("não certifica",asset_method()["limits"])

    def test_structured_trees_refuse_disproportion_and_deformation(self):
        for args in ({"height":2,"crown_width":10},{"height":2,"trunk_radius":1},{"height":float("nan")},
                     {"species":"conifer","height":5,"crown_width":6},
                     {"height":20,"crown_width":8,"trunk_radius":.03}):
            with self.subTest(args=args),self.assertRaises(ValueError):Vegetation(**args)
        with self.assertRaises(ValueError):SceneObject(id="bad",kind="tree",vegetation=Vegetation(),scale=(1,2,1))
        with self.assertRaises(ValueError):SceneObject(id="bad",kind="cube",vegetation=Vegetation())
        tree=SceneObject(id="tree",kind="tree",vegetation=Vegetation(species="palm"))
        self.assertEqual(tree.vegetation.species,"palm")

    def test_vehicle_review_reports_deformed_scale_but_preserves_a_normal_native_model(self):
        normal=SceneObject(id="sedan",kind="car",variant="sedan",scale=(.8,.8,.8))
        stretched=SceneObject(id="bad",kind="car",scale=(4,1,1))
        self.assertEqual(asset_warnings(SceneSpec(name="normal",objects=[normal])),[])
        self.assertTrue(any("deforma" in message for message in asset_warnings(SceneSpec(name="bad",objects=[stretched]))))
