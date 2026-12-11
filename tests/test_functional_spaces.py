import json
import unittest

from functional_spaces import OpeningParameters, opening_objects


def bounds(part):
    return [(min(vertex[i] for vertex in part.vertices), max(vertex[i] for vertex in part.vertices)) for i in range(3)]


class FunctionalOpeningTests(unittest.TestCase):
    def test_aperture_is_a_real_gap_and_trim_preserves_its_clear_dimensions(self):
        p = OpeningParameters(id="door", offset_x=.5)
        result = opening_objects(p)
        obj = result["object"]
        gap = [(0, 1), (-p.wall_depth/2, p.wall_depth/2), (0, 2.1)]
        for part in obj.parts:
            box = bounds(part)
            self.assertFalse(all(min(b, d)-max(a, c) > 1e-9 for (a,b),(c,d) in zip(box,gap)), "no part fills the clear opening")
        self.assertTrue(result["portal"]["traversable"])
        self.assertEqual(result["portal"]["width"], 1)
        self.assertEqual(result["portal"]["height"], 2.1)
        self.assertEqual(result["part_roles"]["wall_lintel"], [2])
        self.assertEqual(obj.scale, (1, 1, 1))

    def test_window_has_a_real_sill_and_no_leaf_when_not_requested(self):
        result = opening_objects(OpeningParameters(kind="window", opening_height=1.2, sill=1))
        self.assertIn("wall_sill", result["part_roles"])
        self.assertIn("frame_sill", result["part_roles"])
        self.assertFalse(result["portal"]["leaf_present"])
        self.assertNotIn("articulations", result["object"].model_dump(mode="json"))
        self.assertEqual(result["portal"]["center_local"], [0, 0, 1.6])

    def test_world_portal_tracks_transformed_wall_and_uniform_scale(self):
        p = OpeningParameters(location=(10, 20, 3), offset_x=.5, rotation_z=90, scale=2)
        result = opening_objects(p)
        portal = result["portal"]
        self.assertAlmostEqual(portal["center"][0], 10)
        self.assertAlmostEqual(portal["center"][1], 21)
        self.assertAlmostEqual(portal["center"][2], 5.1)
        self.assertEqual(result["object"].rotation_z, 90)
        self.assertEqual(result["object"].scale, (2, 2, 2))
        self.assertEqual(portal["width"], 2)
        self.assertEqual(portal["depth"], .44)

    def test_geometry_metadata_and_role_indices_are_deterministic_and_serializable(self):
        p = OpeningParameters(kind="passage", frame_width=0)
        a, b = opening_objects(p), opening_objects(p)
        self.assertEqual(a, b)
        json.dumps({**a, "object": a["object"].model_dump(mode="json")}, allow_nan=False)
        self.assertEqual(len(a["object"].parts), 3)
        self.assertEqual(sorted(i for indices in a["part_roles"].values() for i in indices), [0, 1, 2])

    def test_invalid_dimensions_floats_and_leaf_configuration_are_rejected(self):
        for data in ({"opening_width":5}, {"opening_height":4}, {"offset_x":2}, {"frame_width":.5,"wall_width":1.7},
                     {"wall_height":float("nan")}, {"scale":float("inf")}, {"sill":.02},
                     {"kind":"window"}, {"open_angle":90}, {"kind":"passage","hinge":True}, {"hinge":True,"open_angle":121}):
            with self.subTest(data=data), self.assertRaises(ValueError):
                OpeningParameters(**data)

    def test_hinged_leaf_uses_the_left_jamb_pivot_and_declares_closed_obstruction(self):
        result = opening_objects(OpeningParameters(id="door", offset_x=.4, hinge=True))
        obj = result["object"]
        joint = obj.articulations[0]
        self.assertEqual(joint.id, "leaf")
        self.assertEqual(joint.parts, result["part_roles"]["leaf"])
        self.assertAlmostEqual(joint.pivot[0], -.1)
        self.assertAlmostEqual(joint.pivot[1], -.14)
        self.assertEqual(tuple(joint.axis), (0,0,1))
        self.assertEqual(tuple(joint.limits), (-120,120))
        self.assertEqual(result["portal"]["leaf_target"], "joint:door:leaf")
        self.assertFalse(result["portal"]["traversable"])
        self.assertEqual(result["portal"]["free_width"], 0)

    def test_open_leaf_leaves_a_conservative_free_strip(self):
        result = opening_objects(OpeningParameters(hinge=True, open_angle=-90))
        self.assertTrue(result["portal"]["traversable"])
        self.assertAlmostEqual(result["portal"]["free_width"], .96)
        self.assertAlmostEqual(result["portal"]["clear_center"][0], .02)
        self.assertEqual(result["object"].articulations[0].angle, -90)
        partially = opening_objects(OpeningParameters(hinge=True, open_angle=45))
        self.assertFalse(partially["portal"]["traversable"])
        self.assertLess(partially["portal"]["free_width"], .3)

    def test_too_short_an_aperture_is_not_a_camera_passage(self):
        result = opening_objects(OpeningParameters(opening_height=.1, frame_width=0))
        self.assertFalse(result["portal"]["traversable"])

    def test_leaf_at_quarter_turns_does_not_cut_through_its_wall_or_trim(self):
        for sign in (-1,1):
            result = opening_objects(OpeningParameters(hinge=True, open_angle=sign*90))
            obj = result["object"]
            joint = obj.articulations[0]
            leaf_index = result["part_roles"]["leaf"][0]
            x0,y0,z0 = joint.pivot
            rotated = [(x0-sign*(y-y0), y0+sign*(x-x0), z) for x,y,z in obj.parts[leaf_index].vertices]
            leaf_box = [(min(point[i] for point in rotated),max(point[i] for point in rotated)) for i in range(3)]
            for index,part in enumerate(obj.parts):
                if index==leaf_index:
                    continue
                box = bounds(part)
                self.assertFalse(all(min(b,d)-max(a,c)>1e-9 for (a,b),(c,d) in zip(box,leaf_box)),
                                 f"leaf at {sign*90}° intersects authored wall/trim part {index}")


if __name__ == "__main__":
    unittest.main()
