"""The architectural method persists decisions and executes a deterministic recipe across MCP clients."""

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from mcp import Client, StdioServerParameters
from architecture import architecture_objects, architecture_scene, architecture_review, plan_architecture
from architecture_spec import ArchitecturalVolume, ArchitectureParameters
from scene_spec import SceneSpec, SceneObject


class ArchitectureTests(unittest.TestCase):
    def test_recipe_is_deterministic_and_round_trips_without_new_legacy_fields(self):
        p=ArchitectureParameters(seed=391)
        a,_=architecture_scene("Avenida vazia",p,["Fachadas altas em ambos os lados"],appearance="color")
        b,_=architecture_scene("Avenida vazia",p,["Fachadas altas em ambos os lados"],appearance="color")
        self.assertEqual(a.model_dump(),b.model_dump())
        self.assertTrue(architecture_review(SceneSpec.model_validate_json(a.model_dump_json()))["matches_recipe"])
        other,_=architecture_scene("Avenida vazia",p.model_copy(update={"seed":392}))
        self.assertNotEqual(a.architecture.geometry_hash,other.architecture.geometry_hash)
        self.assertNotIn("architecture",SceneSpec(name="legacy").model_dump())
        self.assertFalse(any(o.kind in {"actor","car","motorcycle","bus","truck"} for o in a.objects))

    def test_all_layouts_have_articulated_geometry_and_respect_the_scene_budget(self):
        for layout in ("street","courtyard","custom"):
            with self.subTest(layout=layout):
                p=ArchitectureParameters(layout=layout,buildings_per_side=10,height_range=(80,90),length=180,setbacks=3,
                    volumes=[ArchitecturalVolume(id=f"volume-{i}",location=(i*12,0,0),dimensions=(8,8,80),setbacks=4) for i in range(24)] if layout=="custom" else [],
                    landmarks=[ArchitecturalVolume(id=f"marco-{i}",location=(i*12,195,0),setbacks=4) for i in range(4)])
                scene,_=architecture_scene("Arquitetura",p)
                self.assertLessEqual(sum(len(part.vertices) for o in scene.objects for part in o.parts),64000)
                self.assertTrue(all(len(o.parts)<=24 for o in scene.objects))
                self.assertTrue(all(len(o.parts)>=3 for o in scene.objects[1:]))
                self.assertTrue(all(min(v[2] for part in o.parts for v in part.vertices)==0 for o in scene.objects[1:]))

    def test_origin_rotation_uniform_scale_and_walkable_areas_use_the_same_frame(self):
        p=ArchitectureParameters(seed=10)
        objects,camera,areas=architecture_objects(p)
        rotated,shot,paths=architecture_objects(p.model_copy(update={"origin":(10,20,3),"heading":90,"scale":.5}))
        for a,b in zip(objects,rotated):
            self.assertAlmostEqual(b.location[0],10-a.location[1]*.5)
            self.assertAlmostEqual(b.location[1],20+a.location[0]*.5)
            self.assertAlmostEqual(b.location[2],3+a.location[2]*.5)
            self.assertEqual(b.scale,(.5,.5,.5))
        self.assertAlmostEqual(shot.location[0],10-camera.location[1]*.5)
        self.assertEqual(paths[0]["width"],areas[0]["width"]*.5)
        self.assertEqual(paths[0]["path"][0][2],3.1)

    def test_unknown_reference_requires_observations_instead_of_claiming_to_read_it(self):
        result=plan_architecture("Faça igual à foto")
        self.assertEqual(result["status"],"needs_observations")
        known=plan_architecture("Faça igual à foto",observed_features=["Avenida com prédios altos"])
        self.assertEqual(known["status"],"ready")
        self.assertIn("estimada",known["assumptions"][0])
        measured=plan_architecture("Pátio",ArchitectureParameters(scale_basis="measured",scale_reference="Portão informado com 3 m"))
        self.assertIn("3 m",measured["assumptions"][0])

    def test_invalid_or_conflicting_recipes_are_refused(self):
        for args in ({"seed":True},{"scale":float("nan")},{"height_range":[40,10]},
                     {"layout":"custom"},{"length":15,"buildings_per_side":10},{"scale_basis":"measured"}):
            with self.subTest(args=args),self.assertRaises(ValueError): ArchitectureParameters(**args)
        with self.assertRaises(ValueError):
            architecture_objects(ArchitectureParameters(landmarks=[ArchitecturalVolume(id="site")]))

    def test_recipe_review_detects_manual_geometry_edits_without_claiming_visual_fidelity(self):
        s,_=architecture_scene("Pátio",ArchitectureParameters())
        self.assertFalse(architecture_review(s)["reference_inspected"])
        s.objects[1].location=(9,9,9)
        self.assertFalse(architecture_review(s)["matches_recipe"])


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.folder),"LOW_POLY_UPDATE_CHECK":"0"}))
        def build(script,*args,timeout):
            out=Path(args[args.index("--out")+1]);out.mkdir(parents=True,exist_ok=True)
            if script=="build-preview.mjs": (out/"scene.html").write_text("preview")
            elif script=="render.mjs":
                picture=Image.new("RGB",(128,72))
                for y in range(72):
                    for x in range(128): picture.putpixel((x,y),(x*2,y*3,(x+y)%256))
                picture.save(out/"preview.png")
        self.enterContext(patch("server.run_node",side_effect=build))

    async def test_generate_read_regenerate_preserve_other_objects_cameras_routes_and_clock(self):
        import server as s
        p=ArchitectureParameters(seed=19,buildings_per_side=2)
        first=await s.generate_low_poly_architecture("Crie uma avenida Color",project="test",parameters=p,appearance="color")
        recipe=s.get_low_poly_architecture(first["scene_id"],"test")
        self.assertTrue(recipe["review"]["matches_recipe"])
        self.assertEqual(recipe["recipe"]["parameters"]["seed"],19)
        original=json.loads(Path(first["artifacts"]["scene_spec"]["path"]).read_text())
        edited=SceneSpec.model_validate(original)
        edited.objects.append(SceneObject(id="approved",kind="cube",location=(30,30,0)))
        edited.ground_paths={"camera":s.GroundPath(keyframes=[{"frame":1,"position":[0,0]},{"frame":120,"position":[0,2]}])}
        base=s.build_revision("test",first["scene_id"],edited,first["revision"])
        second=await s.generate_low_poly_architecture("Alargue a avenida",project="test",scene_id=first["scene_id"],
            base_revision=base["revision"],parameters=p.model_copy(update={"width":20}))
        data=s.get_low_poly_scene(first["scene_id"],second["revision"],"test")["scene"]
        self.assertEqual(data["camera"],original["camera"])
        self.assertEqual(data["animation"],original["animation"])
        self.assertEqual(data["ground_paths"],edited.model_dump(mode="json")["ground_paths"])
        self.assertEqual(next(o for o in data["objects"] if o["id"]=="approved"),edited.objects[-1].model_dump(mode="json"))
        with self.assertRaisesRegex(ValueError,"outra revisão"):
            await s.generate_low_poly_architecture("Mude",project="test",scene_id=first["scene_id"],base_revision=base["revision"])

    async def test_appearance_waits_without_publishing_and_stores_recipe_after_resolution(self):
        import server as s
        pending=await s.generate_low_poly_architecture("Crie um pátio",project="test")
        self.assertEqual(pending["status"],"needs_appearance_choice")
        self.assertIsNone(s.latest_revision("test",pending["scene_id"]))
        ready=await s.resolve_low_poly_appearance("test",pending["request_id"],all_mode="clay")
        saved=s.get_low_poly_architecture(pending["scene_id"],"test")
        self.assertTrue(saved["review"]["matches_recipe"])
        self.assertEqual(ready["scene"]["appearance"],"clay")

    async def test_unknown_reference_does_not_write_and_authored_scene_cannot_be_overwritten(self):
        import server as s
        unknown=await s.generate_low_poly_architecture("Igual à imagem",project="test")
        self.assertEqual(unknown["status"],"needs_observations")
        self.assertFalse(list(self.folder.iterdir()))
        authored=s.build_revision("test","authored",SceneSpec(name="authored"))
        with self.assertRaisesRegex(ValueError,"não tem receita"):
            await s.generate_low_poly_architecture("Avenida",project="test",scene_id="authored",base_revision=authored["revision"])

    async def test_new_buildings_respect_future_color_in_an_existing_clay_scene(self):
        import server as s
        p=ArchitectureParameters(buildings_per_side=2)
        scene,_=architecture_scene("Avenida",p,appearance="clay")
        scene.appearance="clay";scene.insertion_appearance="color"
        base=s.build_revision("test","rua",scene)
        result=await s.generate_low_poly_architecture("Aumente a quantidade de prédios",project="test",scene_id="rua",
            base_revision=base["revision"],parameters=p.model_copy(update={"buildings_per_side":3}))
        saved=s.get_low_poly_scene("rua",result["revision"],"test")["scene"]
        old={o.id for o in scene.objects}
        self.assertEqual({o["appearance"] for o in saved["objects"] if o["id"] not in old},{"color"})
        self.assertEqual({o["appearance"] for o in saved["objects"] if o["id"] in old},{"clay"})

    async def test_text_only_mcp_discovers_method_and_can_plan_with_only_request(self):
        import sys
        root=Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as folder:
            transport=StdioServerParameters(command=sys.executable,args=["-B",str(root/"server.py")],
                env={"LOW_POLY_WORKSPACE_DIR":folder,"LOW_POLY_UPDATE_CHECK":"0"})
            async with Client(transport,read_timeout_seconds=15) as client:
                tools={t.name:t for t in (await client.list_tools()).tools}
                self.assertEqual(tools["plan_low_poly_architecture"].input_schema["required"],["request"])
                method=await client.call_tool("get_low_poly_architecture_method",{})
                self.assertFalse(method.is_error)
                plan=await client.call_tool("plan_low_poly_architecture",{"request":"Avenida com fachadas antigas"})
                self.assertEqual(plan.structured_content["status"],"ready")
            self.assertFalse(list(Path(folder).iterdir()))


if __name__=="__main__": unittest.main()
