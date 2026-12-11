"""Metric-depth exports preserve revisions, precision, cache scope and legacy geometry."""

import asyncio
import base64
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from mcp import Client, StdioServerParameters

import server
from architecture import architecture_scene, architecture_objects, building, Random
from architecture_spec import ArchitecturalVolume, ArchitectureParameters
from scene_spec import DepthSettings, MeshPart, SceneSpec


class ArchitectureDepthTests(unittest.TestCase):
    def test_old_recipe_keeps_exact_released_geometry_until_explicit_migration(self):
        scene, _ = architecture_scene("Rua", ArchitectureParameters(seed=391, facade_mode="legacy"))
        self.assertEqual(scene.architecture.geometry_hash, "99af72659287c351e003312b3bffd5da8b74465eb915427f5ad5dde8e4e40bec")
        old = scene.model_dump(mode="json")
        for key in ("facade_mode", "wall_thickness", "reveal_depth", "frame_width", "door_state", "window_glass"):
            old["architecture"]["parameters"].pop(key)
        loaded = SceneSpec.model_validate(old)
        self.assertEqual(loaded.architecture.parameters.facade_mode, "legacy")
        repeated, _ = architecture_scene("Rua", loaded.architecture.parameters)
        self.assertEqual(repeated.architecture.geometry_hash, scene.architecture.geometry_hash)
        migrated, _ = architecture_scene("Rua", ArchitectureParameters(seed=391))
        self.assertEqual(migrated.architecture.algorithm, "architecture/2")
        self.assertNotEqual(migrated.architecture.geometry_hash, scene.architecture.geometry_hash)
        self.assertNotIn("depth", SceneSpec(name="old").model_dump())
        part = MeshPart(vertices=[(0,0,0),(1,0,0),(0,1,0)], faces=[[0,1,2]])
        self.assertNotIn("depth_role", part.model_dump())

    def test_wall_and_apertures_are_real_intersectable_surfaces(self):
        # Axis-aligned probe through actual authored triangles, independent of colors or normals.
        def front_hit(obj, x, z, ignore_glass=False):
            intersections = []
            for part in obj.parts:
                if ignore_glass and part.depth_role == "glass":
                    continue
                for face in part.faces:
                    for index in range(1, len(face)-1):
                        a,b,c = (part.vertices[face[i]] for i in (0,index,index+1))
                        determinant = (b[0]-a[0])*(c[2]-a[2])-(c[0]-a[0])*(b[2]-a[2])
                        if abs(determinant) < 1e-9:
                            continue
                        u = ((x-a[0])*(c[2]-a[2])-(c[0]-a[0])*(z-a[2]))/determinant
                        v = ((b[0]-a[0])*(z-a[2])-(x-a[0])*(b[2]-a[2]))/determinant
                        y = a[1]+u*(b[1]-a[1])+v*(c[1]-a[1])
                        if u >= -1e-8 and v >= -1e-8 and u+v <= 1+1e-8 and y > -8:
                            intersections.append(y)
            return min(intersections) if intersections else None

        volume = ArchitecturalVolume(id="test", dimensions=(8,6,6), setbacks=0)
        p = ArchitectureParameters()
        closed = building(volume,p,Random(1),96).object()
        opened = building(volume,p.model_copy(update={"door_state":"open"}),Random(1),96).object()
        glass = next(part for part in closed.parts if part.depth_role == "glass")
        quad = glass.vertices[:4]
        x,z = sum(v[0] for v in quad)/4, sum(v[2] for v in quad)/4
        self.assertAlmostEqual(front_hit(closed,x,z),-3+p.reveal_depth)
        self.assertIsNone(front_hit(closed,x,z,True), "Aligned front/rear apertures must expose empty space when glass is ignored")
        self.assertAlmostEqual(front_hit(closed,3.7,.4),-3, msg="Solid facade stays in front of the recessed glass")
        self.assertLess(front_hit(closed,0,1),-2.8, "Closed door is an actual leaf")
        self.assertGreater(front_hit(opened,0,1),2.5, "Open door has no hidden facade plane")
        absent = building(volume,p.model_copy(update={"window_glass":"absent"}),Random(1),96).object()
        self.assertFalse(any(part.depth_role == "glass" for part in absent.parts))

    def test_invalid_ranges_and_walls_are_rejected(self):
        for args in ({"near":2,"far":1},{"near":0},{"far":211},{"far":float("nan")},{"invert":"false"}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                DepthSettings(**args)
        for args in ({"wall_thickness":.1,"reveal_depth":.2},{"height_range":(.5,2)},
                     {"layout":"custom","volumes":[{"id":"thin","dimensions":(.5,4,5)}]}):
            with self.subTest(args=args), self.assertRaises(ValueError):
                ArchitectureParameters(**args)

    def test_street_doors_face_sidewalks_and_tall_facades_keep_vertical_rhythm(self):
        objects, _, _ = architecture_objects(ArchitectureParameters(seed=1, height_range=(40,44)))
        for obj in objects[1:]:
            leaf = next(part for part in obj.parts if part.color=="#313c40" and part.depth_role=="surface")
            xs = [v[0] for v in leaf.vertices]
            if "building-l" in obj.id:self.assertGreater(min(xs),4.5)
            else:self.assertLess(max(xs),-4.5)
            front_windows = []
            for part in obj.parts:
                if part.depth_role!="glass":continue
                for offset in range(0,len(part.vertices),4):
                    quad=part.vertices[offset:offset+4]
                    if max(v[1] for v in quad)-min(v[1] for v in quad)<1e-9:
                        front_windows.append(sum(v[2] for v in quad)/4)
            self.assertGreaterEqual(len(set(front_windows)),4)
            self.assertGreater(max(front_windows)-min(front_windows),25)


class DepthExportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"}))
        self.path = self.root/"test"/"scene"/"revisions"/"0123456789ab"
        self.path.mkdir(parents=True)
        self.scene = SceneSpec(name="scene",width=160,height=90,depth=DepthSettings(near=1,far=30))
        (self.path/"scene.json").write_text(self.scene.model_dump_json())
        (self.path/"scene.html").write_text("Historical viewer without depth hooks")
        (self.path/"revision.json").write_text(json.dumps({"revision":self.path.name,"scene_id":"scene","project":"test"}))

    def renderer(self,script,*args,timeout):
        out = Path(args[args.index("--out")+1]);out.mkdir(parents=True,exist_ok=True)
        if script == "build-preview.mjs":
            (out/"scene.html").write_text("Fresh viewer")
        elif script == "render-depth.mjs":
            Image.new("I;16",(160,90),12345).save(out/"depth-16.png")
            Image.new("L",(160,90),48).save(out/"depth.png")
            metadata = {"bit_depth":16,"encoding":"linear-view-z-uint16","near":float(args[args.index("--near")+1]),
                        "far":float(args[args.index("--far")+1]),"frame":int(args[args.index("--frame")+1]),
                        "width":160,"height":90,"invert":"--invert" in args,"glass":args[args.index("--glass")+1]}
            (out/"depth.json").write_text(json.dumps(metadata))
            if "--video" in args:(out/"depth.mp4").write_bytes(b"video")

    async def test_variants_cache_exact_settings_and_preserve_revision_and_viewer(self):
        before = {name:(self.path/name).read_bytes() for name in ("scene.json","scene.html","revision.json")}
        with patch("server.run_node",side_effect=self.renderer) as render:
            first = await server.export_low_poly_depth("scene",self.path.name,"test",frame=2)
            self.assertEqual(render.call_count,2)
            cached = await server.export_low_poly_depth("scene",self.path.name,"test",frame=2)
            self.assertEqual(render.call_count,2)
            self.assertEqual(first["variant"],cached["variant"])
            changed = await server.export_low_poly_depth("scene",self.path.name,"test",frame=2,far=25)
            self.assertNotEqual(first["variant"],changed["variant"])
            frame = await server.export_low_poly_depth("scene",self.path.name,"test",frame=3)
            self.assertNotEqual(first["variant"],frame["variant"])
            with patch("server.depth_engine_hash",return_value="different-renderer"):
                updated = await server.export_low_poly_depth("scene",self.path.name,"test",frame=2)
            self.assertNotEqual(first["variant"],updated["variant"])
        self.assertEqual(first["depth_metadata"]["far"],30)
        self.assertEqual(first["download"]["mimeType"],"image/png")
        self.assertIn("depth-16.png",first["download"]["uri"])
        for name,data in before.items():self.assertEqual((self.path/name).read_bytes(),data)
        self.assertEqual(len(list(self.path.parent.iterdir())),1)
        self.assertIn("depth_16",server.describe_revision(self.path)["artifacts"])
        self.assertFalse(list(self.path.glob(".depth-*")))

    async def test_failed_capture_does_not_publish_or_replace_previous_export(self):
        with patch("server.run_node",side_effect=self.renderer):
            ready = await server.export_low_poly_depth("scene",self.path.name,"test")
        index = (self.path/"depth"/"latest.json").read_bytes()
        with patch("server.run_node",side_effect=RuntimeError("capture failed")):
            with self.assertRaises(RuntimeError):
                await server.export_low_poly_depth("scene",self.path.name,"test",far=20)
        self.assertEqual(index,(self.path/"depth"/"latest.json").read_bytes())
        self.assertTrue(Path(ready["artifacts"]["depth_16"]["path"]).is_file())

    async def test_corrupt_derived_exports_rebuild_without_breaking_scene_loading(self):
        with patch("server.run_node",side_effect=self.renderer) as render:
            ready = await server.export_low_poly_depth("scene",self.path.name,"test")
            data = Path(ready["artifacts"]["depth_16"]["path"])
            data.write_bytes(b"truncated")
            shown = server.describe_revision(self.path)
            self.assertIn("scene_spec",shown["artifacts"])
            self.assertNotIn("depth_16",shown["artifacts"])
            self.assertIn("depth_warning",shown)
            repaired = await server.export_low_poly_depth("scene",self.path.name,"test")
            self.assertEqual(ready["variant"],repaired["variant"])
            self.assertEqual(render.call_count,4)
            self.assertEqual(Image.open(data).getpixel((0,0)),12345)
            (self.path/"depth"/"latest.json").write_text("not-json")
            self.assertIn("depth_warning",server.describe_revision(self.path))
            await server.export_low_poly_depth("scene",self.path.name,"test")
            self.assertEqual(render.call_count,4)
            self.assertIn("depth_16",server.describe_revision(self.path)["artifacts"])

    async def test_reject_bad_frames_and_false_precision_before_publication(self):
        with patch("server.run_node") as render:
            for args in ({"frame":121},{"video":True,"frame":2},{"near":40,"far":20}):
                with self.subTest(args=args), self.assertRaises(ValueError):
                    await server.export_low_poly_depth("scene",self.path.name,"test",**args)
            render.assert_not_called()
        def wrong_precision(script,*args,timeout):
            self.renderer(script,*args,timeout=timeout)
            if script=="render-depth.mjs":
                Image.new("L",(160,90)).save(Path(args[args.index("--out")+1])/"depth-16.png")
        with patch("server.run_node",side_effect=wrong_precision),self.assertRaisesRegex(RuntimeError,"PNG cinza de 16 bits"):
            await server.export_low_poly_depth("scene",self.path.name,"test")
        self.assertFalse((self.path/"depth"/"latest.json").exists())

    async def test_download_scope_and_real_mcp_resource(self):
        with patch("server.run_node",side_effect=self.renderer):
            result = await server.export_low_poly_depth("scene",self.path.name,"test")
        variant = result["variant"]
        for project,scene,revision,entry in (("../test","scene",self.path.name,variant),("test","../scene",self.path.name,variant),
                                           ("test","scene",self.path.name,"../outside")):
            with self.assertRaises(ValueError):server.exported_depth_file(project,scene,revision,entry,"depth-16.png")
        params = StdioServerParameters(command=sys.executable,args=["-B",str(Path(server.__file__))],
                                      env={"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"})
        async with Client(params,read_timeout_seconds=15) as client:
            tools = {tool.name:tool for tool in (await client.list_tools()).tools}
            self.assertIn("export_low_poly_depth",tools)
            self.assertIn("app",tools["export_low_poly_depth"].meta["ui"]["visibility"])
            resource = await client.read_resource(result["download"]["uri"])
            self.assertEqual(resource.contents[0].mime_type,"image/png")
            self.assertEqual(base64.b64decode(resource.contents[0].blob),Path(result["artifacts"]["depth_16"]["path"]).read_bytes())
        file = Path(result["artifacts"]["depth_16"]["path"])
        outside = self.root/"private.png";outside.write_bytes(b"private");file.unlink();file.symlink_to(outside)
        with self.assertRaisesRegex(ValueError,"vínculo simbólico"):
            server.read_depth_16("test","scene",self.path.name,variant)
