import json
import math
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from architecture import architecture_scene
from architecture_spec import ArchitectureParameters
from crowd_spec import CrowdArea, CrowdParameters, CrowdRecord
from crowds import generate_crowd
from scene_spec import SceneObject, SceneSpec


def corridor(**updates):
    data={"id":"calcada","path":[[0,0,0],[0,50,0]],"width":3}
    data.update(updates)
    return CrowdArea.model_validate(data)


def sample(person,frame):
    keys=[(1,person.location),*[(k.frame,k.location) for k in person.keyframes]]
    for a,b in zip(keys,keys[1:]):
        if frame<=b[0]:
            t=(frame-a[0])/(b[0]-a[0]);return tuple(a[1][j]*(1-t)+b[1][j]*t for j in range(3))
    return keys[-1][1]


class CrowdTests(unittest.TestCase):
    def setUp(self):self.scene=SceneSpec(name="test",insertion_appearance="color")

    def test_seed_identity_uniform_anatomy_and_both_directions_are_reproducible(self):
        p=CrowdParameters(count=24,seed=100,areas=[corridor()])
        report,a=generate_crowd(self.scene,p);second,b=generate_crowd(self.scene,p)
        self.assertEqual(report,second)
        self.assertEqual([x.model_dump() for x in a],[x.model_dump() for x in b])
        self.assertEqual(len(a),24)
        self.assertEqual(len({o.id for o in a}),24)
        self.assertEqual({o.actor.model for o in a},{"universal_pro","universal_female"})
        for fraction, model in [(0, "universal_pro"), (1, "universal_female")]:
            _, cast = generate_crowd(self.scene, p.model_copy(update={"female_fraction":fraction}))
            self.assertEqual({o.actor.model for o in cast}, {model})
            self.assertEqual([(o.keyframes, o.location, o.actor.color) for o in a],
                             [(o.keyframes, o.location, o.actor.color) for o in cast])
        self.assertTrue(all(len(set(o.scale))==1 for o in a))
        self.assertTrue(any(o.keyframes[-1].location[1]>o.location[1] for o in a))
        self.assertTrue(any(o.keyframes[-1].location[1]<o.location[1] for o in a))
        _,other=generate_crowd(self.scene,p.model_copy(update={"seed":101}))
        self.assertNotEqual(a[0].location,other[0].location)

    def test_entire_published_clock_has_spacing_and_avoids_declared_obstacles(self):
        p=CrowdParameters(count=24,seed=55,areas=[corridor()],obstacles=[{"id":"poste","center":[0,25],"radius":.3}])
        report,people=generate_crowd(self.scene,p)
        self.assertEqual(report["status"],"ready")
        for frame in range(1,121):
            poses=[sample(person,frame) for person in people]
            for i,a in enumerate(poses):
                self.assertGreaterEqual(math.hypot(a[0],a[1]-25),.3+.35*p.scale*(1+p.scale_variation)+p.edge_clearance)
                self.assertLessEqual(abs(a[0]),1.5)
                for b in poses[i+1:]:
                    self.assertGreaterEqual(math.dist(a,b)+1e-9,report["audit"]["spacing_used"])

    def test_short_overcrowded_or_undeclared_areas_cannot_publish_a_partial_crowd(self):
        with self.assertRaisesRegex(ValueError,"Informe areas"):generate_crowd(self.scene)
        with self.assertRaisesRegex(ValueError,"estreito"):
            generate_crowd(self.scene,CrowdParameters(count=2,areas=[corridor(width=.8)]))
        report,people=generate_crowd(self.scene,CrowdParameters(count=100,areas=[corridor(path=[[0,0,0],[0,4,0]])]))
        self.assertEqual(report["status"],"needs_adjustment")
        self.assertIsNone(people)
        self.assertLess(report["fitted"],100)

    def test_density_and_architecture_corridors_resolve_before_generation(self):
        scene,_=architecture_scene("Rua",ArchitectureParameters(scale=.55))
        report,people=generate_crowd(scene)
        self.assertEqual(report["parameters"]["scale"],.55)
        self.assertEqual(len(people),96)
        report,people=generate_crowd(self.scene,CrowdParameters(density=.1,areas=[corridor()]))
        self.assertEqual(len(people),15)
        self.assertEqual(report["parameters"]["count"],15)

    def test_existing_native_actors_have_reserved_space_and_id_collisions_are_refused(self):
        self.scene.objects=[SceneObject(id="approved",kind="actor",location=(0,25,0))]
        report,people=generate_crowd(self.scene,CrowdParameters(count=10,areas=[corridor()]))
        self.assertEqual(report["audit"]["native_assets_reserved"],1)
        for person in people:
            for frame in range(1,121):
                point=sample(person,frame)
                self.assertGreater(math.hypot(point[0],point[1]-25),.45)
        self.scene.objects.append(SceneObject(id="crowd-p-001",kind="cube"))
        with self.assertRaisesRegex(ValueError,"outro elemento"):
            generate_crowd(self.scene,CrowdParameters(count=2,areas=[corridor()]))

    def test_model_limits_and_path_reversals_are_validated(self):
        for args in ({"count":True},{"count":2,"density":.2},{"seed":-1},{"speed_range":[2,1]}):
            with self.subTest(args=args),self.assertRaises(ValueError):CrowdParameters(**args)
        with self.assertRaises(ValueError):corridor(path=[[0,0,0],[0,0,1]])
        with self.assertRaises(ValueError):corridor(lanes=1)
        with self.assertRaisesRegex(ValueError,"bruscamente"):
            generate_crowd(self.scene,CrowdParameters(count=2,areas=[corridor(path=[[0,0,0],[0,4,0],[0,0,0]])]))

    def test_tall_tree_reserves_its_crown_at_an_elevated_corridor(self):
        self.scene.objects=[SceneObject(id="tree",kind="tree",location=(0,25,0),
            vegetation={"height":6,"crown_width":3.4,"trunk_radius":.17})]
        parameters=CrowdParameters(count=8,seed=91,areas=[corridor(path=[[0,0,2.6],[0,50,2.6]])])
        report,people=generate_crowd(self.scene,parameters)
        self.assertEqual(report["status"],"ready")
        clearance=3.4*.65+.35*(1+parameters.scale_variation)+parameters.edge_clearance
        for person in people:
            for frame in range(1,121):
                x,y,_=sample(person,frame)
                self.assertGreaterEqual(math.hypot(x,y-25),clearance)


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"}))
        def build(script,*args,timeout):
            out=Path(args[args.index("--out")+1]);out.mkdir(parents=True,exist_ok=True)
            if script=="build-preview.mjs":(out/"scene.html").write_text("viewer")
            elif script=="render.mjs":
                picture=Image.new("RGB",(128,72))
                for y in range(72):
                    for x in range(128):picture.putpixel((x,y),(x*2,y*3,(x+y)%256))
                picture.save(out/"preview.png")
        self.enterContext(patch("server.run_node",side_effect=build))

    async def test_plan_is_read_only_apply_regenerate_and_cas_preserve_other_scene_data(self):
        import server as s
        scene,_=architecture_scene("Rua",ArchitectureParameters(seed=5),appearance="color")
        scene.insertion_appearance="color"
        base=s.build_revision("test","rua",scene)
        before=list((self.root/"test"/"rua"/"revisions").iterdir())
        p=CrowdParameters(count=12,seed=50)
        plan=s.plan_low_poly_crowd("rua","test",p)
        self.assertEqual(before,list((self.root/"test"/"rua"/"revisions").iterdir()))
        result=await s.generate_low_poly_crowd("Povoe as calçadas", "rua",base["revision"],"test",p)
        saved=s.get_low_poly_scene("rua",result["revision"],"test")["scene"]
        original=scene.model_dump(mode="json")
        for key in ("camera","animation","architecture"):self.assertEqual(saved[key],original[key])
        self.assertEqual(saved["objects"][:len(scene.objects)],original["objects"])
        self.assertEqual(len(saved["crowds"]["crowd"]["object_ids"]),12)
        again=await s.generate_low_poly_crowd("Repita a mesma receita", "rua",result["revision"],"test",p)
        restored=s.get_low_poly_scene("rua",again["revision"],"test")["scene"]
        self.assertEqual(saved,restored)
        with self.assertRaisesRegex(ValueError,"outra revisão"):
            await s.generate_low_poly_crowd("Povoe", "rua",base["revision"],"test",p)

    async def test_appearance_and_capacity_do_not_publish_unanswered_or_partial_groups(self):
        import server as s
        scene=SceneSpec(name="rua")
        base=s.build_revision("test","rua",scene)
        p=CrowdParameters(count=4,areas=[corridor()])
        pending=await s.generate_low_poly_crowd("Adicione pessoas", "rua",base["revision"],"test",p)
        self.assertEqual(pending["status"],"needs_appearance_choice")
        self.assertEqual(s.latest_revision("test","rua").name,base["revision"])
        resolved=await s.resolve_low_poly_appearance("test",pending["request_id"],all_mode="color")
        self.assertEqual(len(resolved["scene"]["crowds"]["crowd"]["object_ids"]),4)
        full=await s.generate_low_poly_crowd("Adicione cem", "rua",resolved["revision"],"test",
            CrowdParameters(count=100,areas=[corridor(path=[[0,0,0],[0,3,0]])]))
        self.assertEqual(full["status"],"needs_adjustment")
        self.assertEqual(s.latest_revision("test","rua").name,resolved["revision"])


if __name__=="__main__":unittest.main()
