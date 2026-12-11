"""Bézier ground paths: geometry against an independent oracle, timing by arc length, compatibility and publication."""

import asyncio
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from math import atan2, dist, hypot, pi
from pathlib import Path
from unittest.mock import patch

from pydantic import ValidationError

import paths
from paths import PathNode, auto_handles, draw_ground_path, ground_position, segment_controls, segment_lengths, source_frame
from scene_spec import Animation, GroundPath, SceneSpec

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"
ORACLE = json.loads((FIXTURES / "bezier-oracle.json").read_text())
NODE = shutil.which(os.environ.get("LOW_POLY_NODE") or "node")


def scene(frames=49, fps=24, windows=(), objects=(), cameras=()):
    return SceneSpec(name="curva", animation={"frames": frames, "fps": fps, "speed_windows": list(windows)},
                     objects=list(objects), cameras=list(cameras))


S_POINTS = [(0, 0), (4, 3), (8, -3), (12, 0)]
L_POINTS = [(0, 0), (10, 0), (10, 10)]


def path_polyline(path, per_segment=64):
    points = [tuple(path.keyframes[0].position)]
    for index in range(len(path.keyframes) - 1):
        controls = segment_controls(path.keyframes, index)
        points += [paths.cubic(controls, k / per_segment) for k in range(1, per_segment + 1)]
    return points


def crosses(a, b, c, d):
    def side(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    return side(a, b, c) * side(a, b, d) < 0 and side(c, d, a) * side(c, d, b) < 0


def self_intersections(points):
    found = 0
    for i in range(len(points) - 1):
        for j in range(i + 2, len(points) - 1):
            if crosses(points[i], points[i + 1], points[j], points[j + 1]):
                found += 1
    return found


class OracleGeometryTests(unittest.TestCase):
    """revisao/07/oracle: analytic cubic, adaptive Simpson (1e-10 m) and bisection, without project code."""

    def test_arc_length_and_distance_inversion_match_the_oracle(self):
        tolerance = ORACLE["tolerance_m"]
        for case in ORACLE["curves"]:
            controls = [tuple(point) for point in case["controls"]]
            table = paths.arc_table(controls)
            with self.subTest(curve=case["name"]):
                self.assertAlmostEqual(table[-1], case["length"], delta=1e-5)
                for sample in case["samples"]:
                    t = paths.parameter_at(controls, table, sample["fraction"] * case["length"])
                    self.assertLess(dist(paths.cubic(controls, t), sample["position"]), tolerance / 100)

    def test_linear_parameter_would_be_caught(self):
        s_curve = next(case for case in ORACLE["curves"] if case["name"] == "s_curve")
        error = dist(s_curve["quarter_t_position"], s_curve["quarter_arc_position"])
        self.assertGreater(error, 0.4)  # t = 0.25 is 0,42 m away from a quarter of the arc on the S

    def test_clock_matches_the_oracle_integration(self):
        clock = ORACLE["clock"]
        animation = Animation(frames=61, fps=clock["fps"], speed_windows=clock["windows"])
        for sample in clock["samples"]:
            self.assertAlmostEqual(source_frame(sample["screen_frame"], animation), sample["source_frame"], places=9)


class CurveShapeTests(unittest.TestCase):
    def test_two_points_make_a_straight_curve_with_the_linear_timing(self):
        base = scene()
        _, line = draw_ground_path(base, "camera", [(0, 0), (10, 0)])
        _, curve = draw_ground_path(base, "camera", [(0, 0), (10, 0)], interpolation="bezier")
        self.assertEqual([k.frame for k in curve.keyframes], [k.frame for k in line.keyframes])
        for frame in (1, 7.5, 13, 25.25, 49):
            (x, y), _ = ground_position(curve, frame)
            (lx, ly), _ = ground_position(line, frame)
            self.assertAlmostEqual(x, lx, places=9)
            self.assertAlmostEqual(y, ly, places=9)

    def test_anchors_are_exact_at_their_frames_and_extremes_hold(self):
        _, curve = draw_ground_path(scene(), "camera", S_POINTS, 5, 45, interpolation="bezier")
        for key in curve.keyframes:
            position, _ = ground_position(curve, key.frame)
            self.assertLess(dist(position, key.position), 1e-12)
        self.assertEqual(ground_position(curve, 1)[0], (0.0, 0.0))
        self.assertEqual(ground_position(curve, 60)[0], (12.0, 0.0))
        self.assertEqual(curve.keyframes[0].frame, 5)
        self.assertEqual(curve.keyframes[-1].frame, 45)

    def test_automatic_handles_are_smooth_bounded_and_loop_free(self):
        for points in (S_POINTS, L_POINTS, [(0, 0), (1, 0), (1.2, 4), (6, 4.1), (6, -3)],
                       [(0, 0), (1, 0), (.1, .01), (2, 0)]):
            nodes = auto_handles(points)
            with self.subTest(points=points):
                for index in range(1, len(points) - 1):
                    node, point = nodes[index], points[index]
                    if node.node_mode == "corner":
                        continue
                    a = atan2(point[1] - node.handle_in[1], point[0] - node.handle_in[0])
                    b = atan2(node.handle_out[1] - point[1], node.handle_out[0] - point[0])
                    self.assertAlmostEqual((a - b + pi) % (2 * pi) - pi, 0, places=9)  # aligned through the anchor
                    self.assertLessEqual(dist(point, node.handle_in), dist(point, points[index - 1]) / 3 + 1e-12)
                    self.assertLessEqual(dist(point, node.handle_out), dist(point, points[index + 1]) / 3 + 1e-12)
                _, curve = draw_ground_path(scene(), "camera", points, interpolation="bezier")
                self.assertEqual(self_intersections(path_polyline(curve)), 0)

    def test_automatic_near_reversal_becomes_a_corner_in_both_runtimes(self):
        points = [(0, 0), (1, 0), (.1, .01), (2, 0)]
        nodes = auto_handles(points)
        self.assertEqual(nodes[1].node_mode, "corner")
        script = ("import { autoHandles } from './web/ground-path.js';"
                  f"process.stdout.write(JSON.stringify(autoHandles({json.dumps(points)})));" )
        result = json.loads(subprocess.run([NODE, "--input-type=module", "-e", script], cwd=ROOT,
                                           capture_output=True, text=True, check=True).stdout)
        self.assertEqual(result[1]["node_mode"], "corner")
        self.assertEqual(result, [node.model_dump(mode="json") for node in nodes])

    def test_smooth_l_has_continuous_tangent_and_an_intentional_corner_keeps_its_break(self):
        _, smooth = draw_ground_path(scene(), "camera", L_POINTS, interpolation="bezier")
        corner_handles = [PathNode(handle_out=(10 / 3, 0)),
                          PathNode(handle_in=(20 / 3, 0), handle_out=(10, 10 / 3), node_mode="corner"),
                          PathNode(handle_in=(10, 20 / 3))]
        _, corner = draw_ground_path(scene(), "camera", L_POINTS, interpolation="bezier", handles=corner_handles)
        joint = 1

        def turn(path):
            incoming = paths.tangent(segment_controls(path.keyframes, joint - 1), 1)
            outgoing = paths.tangent(segment_controls(path.keyframes, joint), 0)
            angle = atan2(outgoing[1], outgoing[0]) - atan2(incoming[1], incoming[0])
            return abs((angle + pi) % (2 * pi) - pi)

        self.assertLess(turn(smooth), 1e-9)
        self.assertAlmostEqual(turn(corner), pi / 2, places=9)
        self.assertEqual(corner.keyframes[1].node_mode, "corner")
        self.assertEqual(tuple(corner.keyframes[1].handle_out), (10, 10 / 3))


class TimingTests(unittest.TestCase):
    def test_equal_time_steps_cover_equal_distance_on_the_curve(self):
        _, curve = draw_ground_path(scene(frames=97), "camera", S_POINTS, interpolation="bezier")
        total = sum(segment_lengths(curve))
        frames = [1 + k * 0.5 for k in range(193)]  # fractional frames, crossing both segment joints
        travelled = [ground_position(curve, frame)[1] for frame in frames]
        step = total / (len(frames) - 1)
        for before, after in zip(travelled, travelled[1:]):
            self.assertAlmostEqual(after - before, step, delta=1e-9)
        positions = [ground_position(curve, frame)[0] for frame in frames]
        chords = [dist(a, b) for a, b in zip(positions, positions[1:])]
        self.assertLess(max(chords) - min(chords), step * 0.02)  # visible speed is even, no t-parametrisation surge

    def test_speed_windows_and_partial_interval_use_the_scene_clock(self):
        animation = {"frames": 61, "fps": 24, "speed_windows": [{"start": .5, "end": 1.5, "rate": .5}]}
        base = SceneSpec(name="curva", animation=animation)
        _, curve = draw_ground_path(base, "camera", S_POINTS, 7, 49, interpolation="bezier")
        self.assertAlmostEqual(curve.keyframes[0].frame, source_frame(7, base.animation), places=12)
        self.assertAlmostEqual(curve.keyframes[-1].frame, source_frame(49, base.animation), places=12)
        lengths = segment_lengths(curve)
        span = curve.keyframes[-1].frame - curve.keyframes[0].frame
        self.assertAlmostEqual(curve.keyframes[1].frame - curve.keyframes[0].frame, span * lengths[0] / sum(lengths), places=9)


class CompatibilityAndValidationTests(unittest.TestCase):
    def test_linear_paths_keep_their_frames_and_their_json(self):
        base = SceneSpec(name="cena", animation={
            "fps": 10, "frames": 21, "speed_windows": [{"start": 0.5, "end": 1.5, "rate": 0.5}]})
        _, route = draw_ground_path(base, "camera", [(1, 1), (1, 1), (1, 3), (7, 3)], 6, 21)
        self.assertEqual([key.frame for key in route.keyframes], [6, 8.5, 16])
        self.assertEqual(route.model_dump(mode="json"), {"keyframes": [
            {"frame": 6.0, "position": [1.0, 1.0]}, {"frame": 8.5, "position": [1.0, 3.0]}, {"frame": 16.0, "position": [7.0, 3.0]}]})
        legacy = json.loads((FIXTURES / "bezier-legacy-spec.json").read_text())
        dumped = SceneSpec.model_validate(legacy).model_dump(mode="json")["ground_paths"]
        self.assertNotIn("interpolation", json.dumps(dumped))
        self.assertNotIn("handle_", json.dumps(dumped))

    def test_invalid_curves_are_refused(self):
        base = scene()
        with self.assertRaisesRegex(ValueError, "interpolation=bezier"):
            draw_ground_path(base, "camera", [(0, 0), (1, 0)], handles=[PathNode(), PathNode()])
        with self.assertRaisesRegex(ValueError, "cada ponto"):
            draw_ground_path(base, "camera", [(0, 0), (1, 0), (2, 0)], interpolation="bezier", handles=[PathNode(), PathNode()])
        with self.assertRaisesRegex(ValueError, "diferentes"):
            draw_ground_path(base, "camera", [(1, 1), (1, 1)], interpolation="bezier")
        with self.assertRaises(ValidationError):
            GroundPath.model_validate({"keyframes": [{"frame": 1, "position": [0, 0], "handle_out": [1, 1]},
                                                     {"frame": 2, "position": [2, 0]}]})
        with self.assertRaises(ValidationError):
            PathNode.model_validate({"handle_in": [float("nan"), 0]})
        with self.assertRaisesRegex(ValidationError, "alças alinhadas"):
            GroundPath.model_validate({"interpolation": "bezier", "keyframes": [
                {"frame": 1, "position": [0, 0], "handle_out": [3, 0], "node_mode": "smooth"},
                {"frame": 2, "position": [10, 0], "handle_in": [7, 0], "handle_out": [10, 3], "node_mode": "smooth"},
                {"frame": 3, "position": [10, 10], "handle_in": [10, 7], "node_mode": "smooth"}]})

    def test_repeated_anchors_drop_their_handles_with_them(self):
        handles = [PathNode(handle_out=(1, 1)), PathNode(handle_in=(9, 9), handle_out=(8, 8)), PathNode(handle_in=(3, 1)),
                   PathNode(handle_in=(4, 4))]
        _, curve = draw_ground_path(scene(), "camera", [(0, 0), (0, 0), (4, 0), (4, 0)], interpolation="bezier", handles=handles)
        self.assertEqual([tuple(k.position) for k in curve.keyframes], [(0, 0), (4, 0)])
        self.assertEqual(tuple(curve.keyframes[0].handle_out), (1, 1))
        self.assertEqual(tuple(curve.keyframes[1].handle_in), (3, 1))
        self.assertIsNone(curve.keyframes[0].handle_in)
        self.assertIsNone(curve.keyframes[-1].handle_out)


@unittest.skipUnless(NODE, "Node.js é necessário")
class EngineAgreementTests(unittest.TestCase):
    """paths.py and web/ground-path.js must describe the same curve and clock."""

    def test_python_and_javascript_agree(self):
        windows = [{"start": .5, "end": 1.2, "rate": .4}]
        base = SceneSpec(name="curva", animation={"frames": 73, "fps": 24, "speed_windows": windows})
        cases = []
        for points, handles in ((S_POINTS, None), (L_POINTS, None), ([(0, 0), (5, 8), (9, -2), (14, 3), (2, 1)], None)):
            _, curve = draw_ground_path(base, "camera", points, 4, 70, interpolation="bezier", handles=handles)
            frames = [0.5, 1, 3.75, *[k.frame for k in curve.keyframes], 20.3, 41.01, 66.6, 90]
            cases.append({"path": curve.model_dump(mode="json"), "frames": frames,
                          "expected": [[*ground_position(curve, f)[0], ground_position(curve, f)[1]] for f in frames]})
        script = ("import { sampleGroundPath } from './web/ground-path.js';"
                  "let input=''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => {"
                  "const cases = JSON.parse(input); process.stdout.write(JSON.stringify(cases.map(c => c.frames.map(f => {"
                  "const s = sampleGroundPath(c.path, f); return [...s.position, s.travelled]; })))); });")
        output = subprocess.run([NODE, "--input-type=module", "-e", script], cwd=ROOT, input=json.dumps(cases),
                                capture_output=True, text=True, check=True).stdout
        for case, got in zip(cases, json.loads(output)):
            for expected, actual in zip(case["expected"], got):
                for a, b in zip(expected, actual):
                    self.assertAlmostEqual(a, b, delta=1e-9)


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": temp, "LOW_POLY_UPDATE_CHECK": "0"}))

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))
        import server
        self.server = server
        spec = SceneSpec(name="cena", animation={"frames": 49, "fps": 24},
                         objects=[{"id": "camera", "kind": "cube", "location": [5, 4, 3]},
                                  {"id": "carro", "kind": "car", "location": [0, 0, 0],
                                   "keyframes": [{"frame": 49, "location": [0, 0, 2]}]}],
                         cameras=[{"id": "lateral", "name": "Lateral", "location": [3, 1, 5], "target": [0, 0, 0]}])
        self.base = server.build_revision("filme", "cena", spec)["revision"]

    async def test_curves_publish_reopen_and_keep_everything_else(self):
        s = self.server
        handles = [{"handle_out": [2, 3]}, {"handle_in": [3, 4], "handle_out": [5, 2], "node_mode": "corner"},
                   {"handle_in": [10, -1]}]
        revision = self.base
        for target in ("camera", "camera:lateral", "object:camera", "carro"):
            result = await s.apply_low_poly_path("filme", "cena", revision, target, [(0, 0), (4, 3), (12, 0)],
                                                 interpolation="bezier", handles=[PathNode(**h) for h in handles])
            revision = result["revision"]
        stored = result["scene"]["ground_paths"]
        self.assertEqual(set(stored), {"camera", "camera:lateral", "object:camera", "carro"})
        for path in stored.values():
            self.assertEqual(path["interpolation"], "bezier")
            self.assertEqual(path["keyframes"][1]["handle_out"], [5, 2])
            self.assertEqual(path["keyframes"][1]["node_mode"], "corner")
        car = next(o for o in result["scene"]["objects"] if o["id"] == "carro")
        self.assertEqual(car["keyframes"], [{"frame": 49.0, "location": [0.0, 0.0, 2.0], "rotation_z": 0.0,
                                             "pitch": None, "roll": None}])  # height animation untouched
        detail = s.get_low_poly_trajectory("filme", "cena", revision, "object:camera")["detail"]
        self.assertEqual(detail["interpolation"], "bezier")
        self.assertEqual(detail["ground_path"]["keyframes"][2]["handle_in"], [10, -1])
        self.assertGreater(detail["drawn_length_m"], dist((0, 0), (4, 3)) + dist((4, 3), (12, 0)) - 1e-9)
        again = await s.apply_low_poly_path("filme", "cena", revision, "carro", [(0, 0), (4, 3), (12, 0)],
                                            interpolation="bezier", handles=[PathNode(**h) for h in handles])
        self.assertEqual(again["revision"], revision)  # same curve, no new revision
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await s.apply_low_poly_path("filme", "cena", self.base, "camera", [(0, 0), (1, 1)], interpolation="bezier")

    async def test_curve_without_handles_gets_smooth_ones(self):
        result = await self.server.apply_low_poly_path("filme", "cena", self.base, "camera", L_POINTS, interpolation="bezier")
        keys = result["scene"]["ground_paths"]["camera"]["keyframes"]
        expected = auto_handles(L_POINTS)
        self.assertEqual(keys[1]["handle_in"], list(expected[1].handle_in))
        self.assertEqual(keys[1]["handle_out"], list(expected[1].handle_out))


if __name__ == "__main__":
    unittest.main()
