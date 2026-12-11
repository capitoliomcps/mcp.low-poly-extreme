"""Saved trajectories (up to 10 per scene): exact copies, going back without re-timing, limits and no publication."""

import asyncio
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from paths import PathLook, PathNode, auto_handles, draw_ground_path
from scene_spec import SceneSpec
from trajectories import LIMIT, TrajectoryStore

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which(os.environ.get("LOW_POLY_NODE") or "node")
NODE_READY = NODE and (ROOT / "node_modules" / "three").is_dir()

ENGINE = r"""
import { build } from 'esbuild';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const result = await build({ stdin: { contents: "export { buildScene } from './web/scene.js';", resolveDir: process.cwd(), loader: 'js' },
  bundle: true, write: false, platform: 'node', format: 'esm', loader: { '.glb': 'binary' }, logLevel: 'silent' });
const folder = await mkdtemp(join(tmpdir(), 'low-poly-poses-'));
await writeFile(join(folder, 'engine.mjs'), result.outputFiles[0].text);
const { buildScene } = await import(pathToFileURL(join(folder, 'engine.mjs')).href);
await rm(folder, { recursive: true, force: true });
let input = ''; process.stdin.on('data', (d) => input += d);
process.stdin.on('end', () => {
  const out = JSON.parse(input).map(({ spec, frames }) => {
    const view = buildScene(spec);
    return frames.map((frame) => { view.draw(frame); return [...view.camera.position.toArray(), ...view.camera.quaternion.toArray(), view.camera.getFocalLength()]; });
  });
  process.stdout.write(JSON.stringify(out));
});
"""


def camera_poses(specs, frames):
    payload = json.dumps([{"spec": spec, "frames": frames} for spec in specs])
    output = subprocess.run([NODE, "--input-type=module", "-e", ENGINE], cwd=ROOT, input=payload,
                            capture_output=True, text=True, check=True).stdout
    return json.loads(output)


class LibraryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(temp)
        self.enterContext(patch.dict(os.environ, {"LOW_POLY_WORKSPACE_DIR": temp, "LOW_POLY_UPDATE_CHECK": "0"}))

        def build(script, *args, timeout):
            Path(args[args.index("--out") + 1], "scene.html").touch()

        self.enterContext(patch("server.run_node", side_effect=build))
        import server
        self.s = server
        # The director's case: a camera moved only by authored keyframes, with no drawn route.
        self.spec = SceneSpec(name="cena", animation={"frames": 49, "fps": 24}, objects=[
            {"id": "carro", "kind": "cube", "location": [0, 0, 0], "keyframes": [{"frame": 49, "location": [6, 0, 0]}]}],
            camera={"location": [-6, -10, 4], "target": [0, 0, 0.5], "lens": 32, "roll": 3,
                    "keyframes": [{"frame": 25, "location": [-2, -8, 6], "target": [2, 1, 1], "lens": 40},
                                  {"frame": 49, "location": [4, -9, 5], "target": [6, 2, 0.5], "lens": 28}]})
        self.base = server.build_revision("filme", "cena", self.spec)["revision"]

    def revisions(self):
        return sorted(p.name for p in (self.root / "filme" / "cena" / "revisions").iterdir() if not p.name.startswith("."))

    async def test_authored_a_then_bezier_b_then_back_to_a_is_identical(self):
        s = self.s
        a = s.save_low_poly_trajectory("cena", "A autoral", "camera", "filme", from_scene=True)["saved"]
        self.assertIsNone(a["path"])
        b = await s.apply_low_poly_path("filme", "cena", self.base, "camera", [(-6, -10), (0, -6), (5, -9)],
                                        interpolation="bezier", aim="path", aim_yaw=10)
        saved_b = s.save_low_poly_trajectory("cena", "B Bézier", "camera", "filme", from_scene=True)["saved"]
        self.assertEqual(saved_b["path"], b["scene"]["ground_paths"]["camera"])
        version_a = s.get_low_poly_saved_trajectory("cena", a["id"], "filme")["entry"]["library_version"]
        back = await s.restore_low_poly_trajectory("cena", a["id"], b["revision"], version_a, "filme")
        self.assertNotIn("camera", back["scene"].get("ground_paths", {}))
        original = json.loads((self.root / "filme" / "cena" / "revisions" / self.base / "scene.json").read_text())
        self.assertEqual(back["scene"], original)  # the authored movement and its clock, untouched
        if NODE_READY:
            frames = [1, 5.5, 13, 25, 37.25, 49]
            before, restored, with_b = camera_poses([original, back["scene"], b["scene"]], frames)
            self.assertEqual(before, restored)
            self.assertNotEqual(before, with_b)
        version_b = s.get_low_poly_saved_trajectory("cena", saved_b["id"], "filme")["entry"]["library_version"]
        again = await s.restore_low_poly_trajectory("cena", saved_b["id"], back["revision"], version_b, "filme")
        self.assertEqual(again["scene"]["ground_paths"]["camera"], saved_b["path"])  # exact frames, handles and look

    async def test_saving_loading_and_removing_never_publish(self):
        s = self.s
        before = self.revisions()
        _, curve = draw_ground_path(self.spec, "carro", [(0, 0), (3, 2), (6, 0)], interpolation="bezier")
        saved = s.save_low_poly_trajectory("cena", "Rascunho", "object:carro", "filme", path=curve)
        entry = saved["saved"]
        s.list_low_poly_trajectories("cena", "filme")
        got = s.get_low_poly_saved_trajectory("cena", entry["id"], "filme")
        self.assertTrue(got["check"]["ok"])
        self.assertFalse(got["check"]["applied"])
        s.remove_low_poly_trajectory("cena", entry["id"], "filme", base_version=saved["version"])
        self.assertEqual(self.revisions(), before)

    async def test_copies_are_independent_and_survive_reopening(self):
        s = self.s
        _, curve = draw_ground_path(self.spec, "carro", [(0, 0), (3, 2), (6, 0)], interpolation="bezier")
        first = s.save_low_poly_trajectory("cena", "Um", "object:carro", "filme", path=curve)["saved"]
        curve.keyframes[1].handle_in = (9, 9)  # editing the source afterwards must not reach the saved copy
        first["path"]["keyframes"][0]["position"] = [99, 99]  # nor editing a returned dict
        reopened = TrajectoryStore(self.root / "filme" / "cena").get(first["id"])
        self.assertNotEqual(tuple(reopened.path.keyframes[1].handle_in), (9, 9))
        self.assertEqual(tuple(reopened.path.keyframes[0].position), (0, 0))
        applied = await s.apply_low_poly_path("filme", "cena", self.base, "carro", [(0, 0), (6, 6)])
        listed = s.list_low_poly_trajectories("cena", "filme")
        self.assertEqual(listed["entries"][0]["path"], reopened.path.model_dump(mode="json"))
        self.assertEqual(listed["revision"], applied["revision"])

    async def test_restore_rejects_a_replaced_entry_and_bare_targets_are_canonical(self):
        s = self.s
        _, first_path = draw_ground_path(self.spec, "carro", [(0, 0), (3, 2), (6, 0)], interpolation="bezier")
        saved = s.save_low_poly_trajectory("cena", "A", "carro", "filme", path=first_path)
        entry = saved["saved"]
        self.assertEqual(entry["target"], "object:carro")
        loaded = s.get_low_poly_saved_trajectory("cena", entry["id"], "filme")["entry"]
        self.assertEqual(loaded["target"], "object:carro")
        _, second_path = draw_ground_path(self.spec, "carro", [(0, 0), (2, -3), (6, 0)], interpolation="bezier")
        s.save_low_poly_trajectory("cena", "B", "object:carro", "filme", path=second_path,
                                   replace_id=entry["id"], base_version=loaded["library_version"])
        before = self.revisions()
        with self.assertRaisesRegex(ValueError, "mudou desde a prévia"):
            await s.restore_low_poly_trajectory("cena", entry["id"], self.base, loaded["library_version"], "filme")
        self.assertEqual(self.revisions(), before)

    async def test_restore_returns_the_scene_from_its_own_revision_during_a_race(self):
        s = self.s
        saved = s.save_low_poly_trajectory("cena", "A", "camera", "filme", from_scene=True)["saved"]
        loaded = s.get_low_poly_saved_trajectory("cena", saved["id"], "filme")["entry"]
        _, curve = draw_ground_path(self.spec, "camera", [(-6, -10), (0, -6), (5, -9)], interpolation="bezier")
        current = await s.apply_low_poly_path("filme", "cena", self.base, "camera",
                                              [tuple(k.position) for k in curve.keyframes], interpolation="bezier",
                                              handles=[PathNode(handle_in=k.handle_in, handle_out=k.handle_out,
                                                                node_mode=k.node_mode or "smooth") for k in curve.keyframes])
        original_build = s.build_revision

        def publish_another_revision(*args, **kwargs):
            result = original_build(*args, **kwargs)
            returned_scene = json.loads((self.root / "filme" / "cena" / "revisions" / result["revision"] / "scene.json").read_text())
            newer = SceneSpec.model_validate({**returned_scene, "lighting": "overcast"})
            original_build("filme", "cena", newer, result["revision"], require_current=True)
            return result

        with patch("server.build_revision", side_effect=publish_another_revision):
            restored = await s.restore_low_poly_trajectory("cena", saved["id"], current["revision"],
                                                           loaded["library_version"], "filme")
        self.assertEqual(restored["scene"]["lighting"], "clay")
        self.assertEqual(json.loads((self.root / "filme" / "cena" / "revisions" /
                                    restored["revision"] / "scene.json").read_text()), restored["scene"])
        latest = s.latest_revision("filme", "cena")
        self.assertEqual(json.loads((latest / "scene.json").read_text())["lighting"], "overcast")

    async def test_camera_markers_survive_save_load_and_restore_exactly(self):
        # Four directed markers with height cues (aerial, under the lintel, inside, exit), then a plain route on top.
        looks = [PathLook(look_pitch=-35, height_offset=4), PathLook(look_pitch=-8, height_offset=-2.6),
                 PathLook(height_offset=-2.4), PathLook(look_yaw=30, look_pitch=10, height_offset=-1)]
        points = [(-12, -6), (0, 0), (4, 2), (9, 6)]
        marked = await self.s.apply_low_poly_path("filme", "cena", self.base, "camera", points, interpolation="bezier",
                                                  aim="path", aim_pitch=3, looks=looks)
        stored = marked["scene"]["ground_paths"]["camera"]
        self.assertEqual([k.get("height_offset") for k in stored["keyframes"]], [4, -2.6, -2.4, -1])
        self.assertEqual([k.get("look_pitch", 0) for k in stored["keyframes"]], [-35, -8, 0, 10])
        library = self.s.save_low_poly_trajectory("cena", "Rasante", "camera", project="filme", from_scene=True)
        entry_id = library["saved"]["id"]
        self.assertEqual(library["saved"]["path"], stored, "the saved copy keeps every marker cue")
        plain = await self.s.apply_low_poly_path("filme", "cena", marked["revision"], "camera", points)
        self.assertNotIn("height_offset", json.dumps(plain["scene"]["ground_paths"]["camera"]),
                         "a route without cues stores none: no zero keys")
        opened = self.s.get_low_poly_saved_trajectory("cena", entry_id, project="filme")
        self.assertEqual(opened["entry"]["path"], stored)
        back = await self.s.restore_low_poly_trajectory("cena", entry_id, plain["revision"],
                                                        opened["entry"]["library_version"], project="filme")
        self.assertEqual(back["scene"]["ground_paths"]["camera"], stored, "restoring republishes the exact cues")
        if NODE_READY:
            spec = marked["scene"]
            frames = [1, 9, 17, 25, 33, 41, 49]
            before, after = camera_poses([spec, back["scene"]], frames)
            self.assertEqual(before, after, "the reopened route plays the same camera, pose for pose")

    async def test_ten_then_eleventh_needs_an_explicit_choice(self):
        s = self.s
        library = None
        for n in range(LIMIT):
            library = s.save_low_poly_trajectory("cena", f"T{n}", "camera", "filme", from_scene=True)
        self.assertEqual(len(library["entries"]), LIMIT)
        stored = (self.root / "filme" / "cena" / "trajectories.json").read_bytes()
        with self.assertRaisesRegex(ValueError, "Nada foi sobrescrito"):
            s.save_low_poly_trajectory("cena", "T10", "camera", "filme", from_scene=True)
        self.assertEqual((self.root / "filme" / "cena" / "trajectories.json").read_bytes(), stored)
        victim = library["entries"][3]
        replaced = s.save_low_poly_trajectory("cena", "Substituto", "camera", "filme", from_scene=True,
                                              replace_id=victim["id"], base_version=library["version"])
        self.assertEqual(len(replaced["entries"]), LIMIT)
        self.assertEqual(replaced["entries"][3]["id"], victim["id"])
        self.assertEqual(replaced["entries"][3]["name"], "Substituto")
        with self.assertRaisesRegex(ValueError, "mudaram"):
            s.remove_low_poly_trajectory("cena", victim["id"], "filme", base_version=library["version"])

    async def test_loading_checks_target_and_times_without_truncating(self):
        s = self.s
        _, curve = draw_ground_path(self.spec, "carro", [(0, 0), (3, 2), (6, 0)], interpolation="bezier")
        entry = s.save_low_poly_trajectory("cena", "Carro", "object:carro", "filme", path=curve)["saved"]
        shorter = await s.revise_low_poly_scene("cena", self.base, "filme",
                                                changes=s.SceneChanges(animation={"frames": 24, "fps": 24}))
        check = s.get_low_poly_saved_trajectory("cena", entry["id"], "filme")["check"]
        self.assertFalse(check["ok"])
        self.assertIn("Nada foi cortado", check["problems"][0])
        with self.assertRaisesRegex(ValueError, "Nada foi cortado"):
            version = s.get_low_poly_saved_trajectory("cena", entry["id"], "filme")["entry"]["library_version"]
            await s.restore_low_poly_trajectory("cena", entry["id"], shorter["revision"], version, "filme")
        removed = await s.revise_low_poly_scene("cena", shorter["revision"], "filme", remove_objects=["carro"])
        check = s.get_low_poly_saved_trajectory("cena", entry["id"], "filme")["check"]
        self.assertIn("não existe mais", " ".join(check["problems"]))
        with self.assertRaisesRegex(ValueError, "outra revisão"):
            await s.restore_low_poly_trajectory("cena", entry["id"], self.base, version, "filme")
        self.assertTrue(removed["revision"])


@unittest.skipUnless(NODE, "Node.js é necessário")
class PreviewEqualsAppliedTests(unittest.TestCase):
    """The editor's preview (bakeGroundPath in JS) must be exactly the path the server stores."""

    def test_javascript_bake_equals_the_server_path(self):
        animation = {"frames": 73, "fps": 24, "speed_windows": [{"start": .4, "end": 1.1, "rate": .5}]}
        spec = SceneSpec(name="curva", animation=animation)
        cases = []
        points = [(0, 0), (0, 0), (4, 3), (8, -3), (12, 0)]
        handles = [PathNode(**node.model_dump()) for node in auto_handles(points[:1] + points)][1:]
        handles[2].node_mode = "corner"
        # Camera cues ride on the points: the duplicate's cue (index 1) must disappear with it on both sides.
        cues = {"keep": [PathLook(height_offset=h) for h in (3, 99, -1.4, 0, 2.5)],
                "path": [PathLook(look_yaw=y, look_pitch=t, height_offset=h)
                         for y, t, h in ((0, -35, 4), (170, 70, 99), (-170, -10, -4.6), (0, 0, -4.4), (30, 10, -3))],
                "none": None}
        for interpolation, nodes, aim, cue in (("linear", None, "keep", "none"), ("bezier", handles, "path", "none"),
                                               ("linear", None, "keep", "keep"), ("bezier", handles, "path", "path")):
            looks = cues[cue]
            _, stored = draw_ground_path(spec, "camera", points, interpolation=interpolation, handles=nodes,
                                         aim=aim, aim_yaw=12 if aim == "path" else 0, aim_pitch=-5 if aim == "path" else 0,
                                         looks=looks)
            cases.append({
                "expected": stored.model_dump(mode="json"), "interpolation": interpolation, "aim": aim,
                "nodes": [{"position": list(point), **({"handle_in": list(n.handle_in) if n.handle_in else None,
                                                        "handle_out": list(n.handle_out) if n.handle_out else None,
                                                        "node_mode": n.node_mode} if n else {}),
                           **(look.model_dump() if look else {})}
                          for point, n, look in zip(points, nodes or [None] * len(points), looks or [None] * len(points))],
            })
        self.assertEqual([key.get("height_offset") for key in cases[3]["expected"]["keyframes"]], [4, -4.6, -4.4, -3])
        script = ("import { bakeGroundPath } from './web/ground-path.js';"
                  "let input=''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => {"
                  "const { animation, cases } = JSON.parse(input); process.stdout.write(JSON.stringify(cases.map(c =>"
                  " bakeGroundPath(c.nodes, { interpolation: c.interpolation, animation, aim: c.aim,"
                  " aimYaw: c.aim === 'path' ? 12 : 0, aimPitch: c.aim === 'path' ? -5 : 0 })))); });")
        output = subprocess.run([NODE, "--input-type=module", "-e", script], cwd=ROOT,
                                input=json.dumps({"animation": animation, "cases": cases}),
                                capture_output=True, text=True, check=True).stdout
        def same(a, b, where="path"):
            # Same keys and order of everything; numbers equal up to 1e-9 (Python and JS hypot differ by an ulp).
            if isinstance(a, dict):
                self.assertEqual(list(a), list(b), where)
                for key in a:
                    same(a[key], b[key], f"{where}.{key}")
            elif isinstance(a, list):
                self.assertEqual(len(a), len(b), where)
                for index, (x, y) in enumerate(zip(a, b)):
                    same(x, y, f"{where}[{index}]")
            elif isinstance(a, (int, float)) and not isinstance(a, bool):
                self.assertAlmostEqual(a, b, delta=1e-9, msg=where)
            else:
                self.assertEqual(a, b, where)

        for case, baked in zip(cases, json.loads(output)):
            same(baked, case["expected"])


if __name__ == "__main__":
    unittest.main()
