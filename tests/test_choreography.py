"""Executable scene contracts survive providers, publication, retiming and ordinary revisions."""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from mcp import Client, StdioServerParameters
from choreography_spec import ChoreographyPlan, ChoreographyRecord, StoryCue, StoryEvent
from choreography import compile_choreography, prepare_choreography, scene_story_prompt
from functional_spaces import OpeningParameters, opening_objects
from scene_spec import SceneSpec, SceneChanges, ObjectChanges


def fixture():
    door=opening_objects(OpeningParameters(id="door",hinge=True))['object']
    return SceneSpec(name="door-take",insertion_appearance="color",camera={"location":[0,-6,1.3],"target":[0,1,1.3],"lens":24},
        objects=[door,{"id":"subject","kind":"cube","color":"#bd7447"}],
        animation={"frames":120,"fps":24,"speed_windows":[{"start":.5,"end":1.5,"rate":.25}]})


def score():
    return ChoreographyPlan.model_validate({
        "events":[{"id":"pass","title":"A passagem","setup_at":0,"at":1,"resolve_at":2,
            "preparation":"O assunto se aproxima e a porta começa a abrir.","action":"O assunto passa pelo vão aberto.",
            "aftermath":"A porta continua se movendo e o assunto segue.","participants":["object:subject","joint:door:leaf"],
            "cues":[{"target":"object:subject","at":0,"location":[0,-2,0]},
                    {"target":"object:subject","at":1,"location":[0,0,0]},
                    {"target":"object:subject","at":2,"location":[0,2,0]},
                    {"target":"joint:door:leaf","at":0,"angle":0},
                    {"target":"joint:door:leaf","at":1,"angle":90},
                    {"target":"joint:door:leaf","at":2,"angle":110}]}],
        "continuity":{"continuous_take":True,"fixed_lens":24,"identities":[{"object_id":"subject"}],"counts":[{"kind":"cube","count":1}],"exclusions":["Pessoas e carros não fazem parte deste ensaio."]},
        "reference_notes":["Usar a referência apenas para o desenho da porta."],
        "finish":"O assunto continua além do vão.","delivery_style":"Acabamento cinematográfico conforme a referência aprovada."})


class CompilerTests(unittest.TestCase):
    def test_same_recipe_repeats_and_screen_times_use_global_slow_motion(self):
        s=fixture();before=s.model_dump(mode="json")
        a=compile_choreography(s,score());b=compile_choreography(s,score())
        self.assertEqual(a,b)
        self.assertEqual(s.model_dump(mode="json"),before)
        for track in a.tracks:self.assertEqual([k.frame for k in track.keys],[1,16,31])
        self.assertIn("color",a.identities["subject"])
        self.assertNotIn("choreography",SceneSpec(name="legacy").model_dump())

    def test_sparse_channel_bases_and_same_instant_conflicts_are_explicit(self):
        p=score();p.events[0].cues=p.events[0].cues[:3]
        p.events[0].cues[0].location=None;p.events[0].cues[0].rotation_z=0
        result=compile_choreography(fixture(),p)
        track=next(t for t in result.tracks if t.target=="object:subject")
        self.assertEqual(track.keys[0].location,(0,0,0))
        p.events[0].cues.append(StoryCue(target="object:subject",at=1,location=[99,0,0]))
        with self.assertRaisesRegex(ValueError,"conflitantes"):compile_choreography(fixture(),p)

    def test_frozen_time_cannot_hide_two_different_poses(self):
        s=fixture();s.animation.speed_windows[0].rate=0
        p=score();p.events[0].cues.append(StoryCue(target="object:subject",at=1.2,location=[1,0,0]))
        with self.assertRaisesRegex(ValueError,"congelamento"):compile_choreography(s,p)

    def test_identity_counts_and_targets_cannot_be_bypassed(self):
        s=fixture();record=compile_choreography(s,score())
        s.objects[-1].color="#ffffff"
        with self.assertRaisesRegex(ValueError,"Identidade protegida"):compile_choreography(s,score(),record)
        self.assertEqual(compile_choreography(s,score(),record,rebaseline=True).identities["subject"]["color"],"#ffffff")
        s.objects.pop()
        with self.assertRaisesRegex(ValueError,"não encontrado"):compile_choreography(s,score())
        s=fixture();p=score();p.continuity.counts[0].count=2
        with self.assertRaisesRegex(ValueError,"Continuidade"):compile_choreography(s,p)

    def test_camera_lens_paths_joint_limits_duration_and_inactive_camera_are_refused(self):
        cases=[]
        s=fixture();s.camera.lens=35;cases.append((s,score(),"lente"))
        s=fixture();s=SceneSpec.model_validate({**s.model_dump(),"ground_paths":{"subject":{"keyframes":[{"frame":1,"position":[0,0]},{"frame":120,"position":[2,0]}]}}});cases.append((s,score(),"trajetória"))
        p=score();p.events[0].cues[-1].angle=180;cases.append((fixture(),p,"limites"))
        p=score();p.events[0].resolve_at=6;cases.append((fixture(),p,"duração"))
        s=fixture();s=SceneSpec.model_validate({**s.model_dump(),"cameras":[{"id":"b","name":"B","location":[0,0,4],"target":[1,1,0]}],"active_camera":"b"});cases.append((s,score(),"ativa"))
        for scene,plan,error in cases:
            with self.subTest(error=error),self.assertRaisesRegex(ValueError,error):compile_choreography(scene,plan)

    def test_malformed_channels_and_noncausal_events_are_rejected(self):
        for data in ({"target":"object:subject","at":1,"lens":24},{"target":"joint:door:leaf","at":1,"angle":float("nan")},
                     {"target":"rider:bike","at":1,"rise":1.5},{"target":"object:subject","at":1}):
            with self.subTest(data=data),self.assertRaises(ValueError):StoryCue.model_validate(data)
        bad=score().events[0].model_dump();bad["setup_at"]=bad["at"]
        with self.assertRaises(ValueError):StoryEvent.model_validate(bad)

    def test_saved_contract_cannot_be_removed_by_an_ordinary_revision(self):
        s=fixture();s.choreography=compile_choreography(s,score())
        updated=s.model_copy(deep=True);updated.choreography=None
        with self.assertRaisesRegex(ValueError,"configure_low_poly"):prepare_choreography(updated,s)
        self.assertIsNone(prepare_choreography(updated,s,allow_change=True).choreography)

    def test_identity_protects_inherited_palette_and_effective_appearance(self):
        s=fixture();s.objects[-1].color=None;s.palette.terrain="#ff0000"
        plan=score();plan.continuity.identities[0].fields=["color","appearance"]
        record=compile_choreography(s,plan)
        changed=s.model_copy(deep=True);changed.palette.terrain="#0000ff"
        with self.assertRaisesRegex(ValueError,"Identidade protegida"):compile_choreography(changed,plan,record)
        changed=s.model_copy(deep=True);changed.appearance="clay"
        with self.assertRaisesRegex(ValueError,"Identidade protegida"):compile_choreography(changed,plan,record)

    def test_full_prompt_contains_actions_references_identity_appearance_and_finish(self):
        s=fixture();s.choreography=compile_choreography(s,score())
        text=scene_story_prompt(s)
        for expected in ("preparation","aftermath","0.5–1.5 s: 25%","REFERÊNCIAS","Quantidade obrigatória: 1 × cube", "Aparência da cena", "ESTADO FINAL", "lente", "Pessoas e carros não fazem parte"):
            self.assertIn(expected,text)

    def test_prompt_lists_persistent_pose_changes_in_source_order(self):
        scene = SceneSpec.model_validate({
            "name": "cone",
            "objects": [{"id": "cone", "kind": "cone"}],
            "pose_events": {"cone": [
                {"at": 24, "location": [0, 2, 0], "rotation_z": 0},
                {"at": 42, "location": [0, 4, 0], "rotation_z": 45},
            ]},
        })
        text = scene_story_prompt(scene)
        self.assertIn("Mantenha a identidade e a nova pose até outro evento", text)
        self.assertLess(text.index("Quadro-fonte 24 · cone"), text.index("Quadro-fonte 42 · cone"))


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"}))
        def run(script,*args,timeout):
            out=Path(args[args.index("--out")+1]);out.mkdir(parents=True,exist_ok=True)
            if script=="build-preview.mjs":(out/"scene.html").write_text("viewer")
            if script=="check-choreography.mjs":
                from server import expected_choreography_checks
                spec=SceneSpec.model_validate_json(Path(args[args.index("--spec")+1]).read_text())
                return json.dumps({"version":"choreography-review/1","applicable":True,"status":"ready",
                    "checks":[{**check,"ok":True,"message":"Test engine stub"} for check in expected_choreography_checks(spec)],
                    "warnings":[],"captures":[],"scope":"Test engine stub"})
            return ""
        self.enterContext(patch("server.run_node",side_effect=run))
        self.run_stub=run

    async def test_plan_read_only_publish_compare_and_set_clear_restore_author_animation(self):
        import server as s
        original=fixture();base=s.build_revision("test","door",original)
        before=sorted(self.root.rglob("*"))
        proposed=s.plan_low_poly_choreography("door","test",score())
        self.assertEqual(proposed["status"],"ready")
        self.assertEqual(before,sorted(self.root.rglob("*")))
        result=await s.configure_low_poly_choreography("door",base["revision"],"test",score())
        self.assertTrue(result["choreography_review"]["engine_checked"])
        saved=s.get_low_poly_choreography("door","test")
        self.assertEqual(len(saved["timeline"]),3)
        with self.assertRaisesRegex(ValueError,"outra revisão"):
            await s.configure_low_poly_choreography("door",base["revision"],"test",score())
        with self.assertRaisesRegex(ValueError,"Identidade protegida"):
            await s.revise_low_poly_scene("door",result["revision"],"test",upsert_objects=[ObjectChanges(id="subject",scale=(2,2,2))])
        cleared=await s.configure_low_poly_choreography("door",result["revision"],"test",clear=True)
        restored=s.get_low_poly_scene("door",cleared["revision"],"test")["scene"]
        self.assertEqual(restored,original.model_dump(mode="json"))

    async def test_authorized_identity_change_is_atomic_and_updates_the_approved_snapshot(self):
        import server as s
        scene=fixture();scene.choreography=compile_choreography(scene,score())
        base=s.build_revision("test","door",scene)
        result=await s.configure_low_poly_choreography("door",base["revision"],"test",score(),rebaseline=True,
            identity_updates=[ObjectChanges(id="subject",color="#ffffff")],request="Troque a cor aprovada do assunto por branco.")
        saved=s.get_low_poly_scene("door",result["revision"],"test")["scene"]
        self.assertEqual(saved["choreography"]["identities"]["subject"]["color"],"#ffffff")
        with self.assertRaisesRegex(ValueError,"exigem"):
            await s.configure_low_poly_choreography("door",result["revision"],"test",score(),identity_updates=[ObjectChanges(id="subject",color="#000000")])

    async def test_old_unprotected_base_cannot_replace_the_current_protected_head(self):
        import server as s
        base=s.build_revision("test","door",fixture())
        protected=await s.configure_low_poly_choreography("door",base["revision"],"test",score())
        with self.assertRaisesRegex(ValueError,"contrato protegido"):
            await s.revise_low_poly_scene("door",base["revision"],"test",upsert_objects=[ObjectChanges(id="subject",color="#ffffff")])
        self.assertEqual(s.latest_revision("test","door").name,protected["revision"])

    async def test_contract_installed_during_a_stale_build_is_checked_inside_publish_lock(self):
        import server as s
        original=fixture();first=s.build_revision("test","door",original)
        current=s.build_revision("test","door",original,first["revision"])
        installed=[]
        def interleave(script,*args,timeout):
            if script=="build-preview.mjs" and not installed:
                installed.append(True)
                protected=fixture();protected.choreography=compile_choreography(protected,score())
                result=s.build_revision("test","door",protected,current["revision"],allow_choreography_change=True)
                installed.append(result["revision"])
            return self.run_stub(script,*args,timeout=timeout)
        with patch("server.run_node",side_effect=interleave),self.assertRaisesRegex(ValueError,"outra revisão"):
            await s.revise_low_poly_scene("door",first["revision"],"test",upsert_objects=[ObjectChanges(id="subject",color="#ffffff")])
        self.assertEqual(s.latest_revision("test","door").name,installed[-1])

    async def test_incomplete_review_cannot_be_upgraded_to_ready_and_numeric_review_keeps_captures(self):
        import server as s
        scene=fixture();scene.choreography=compile_choreography(scene,score())
        base=s.build_revision("test","door",scene)
        path=s.revision_path("test","door",base["revision"])
        for broken in ({"status":"ready"},{"version":"choreography-review/1","applicable":True,"status":"review","checks":[],"warnings":[],"captures":[]}):
            with self.subTest(report=broken),patch("server.run_node",return_value=json.dumps(broken)):
                report=s.audit_choreography_revision(path,scene)
                self.assertEqual(report["status"],"review")
                self.assertFalse(report["engine_checked"])
        report=s.audit_choreography_revision(path,scene)
        folder=path/"choreography-check";images=folder/"captures-seed";images.mkdir()
        (images/"moment-001.png").write_bytes(b"capture evidence")
        report["captures"]=[{"at":0,"path":"captures-seed/moment-001.png"}]
        s.write_json(folder/"choreography-review.json",report)
        checked=s.audit_choreography_revision(path,scene,capture=False)
        self.assertEqual(checked["captures"],report["captures"])
        self.assertEqual((images/"moment-001.png").read_bytes(),b"capture evidence")
        # The same immutable revision can be checked from UI and export concurrently.
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures=[pool.submit(s.audit_choreography_revision,path,scene,False) for _ in range(4)]
            for _ in range(40):self.assertIn(s.read_json(folder/"choreography-review.json")["status"],("ready","review"))
            for future in futures:self.assertEqual(future.result()["captures"],report["captures"])

    async def test_real_stdio_exposes_portable_method_without_starting_or_writing_a_scene(self):
        root=Path(__file__).resolve().parents[1]
        transport=StdioServerParameters(command=sys.executable,args=["-B",str(root/"server.py")],
            env={"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"})
        async with Client(transport,read_timeout_seconds=20) as client:
            tools={t.name:t for t in (await client.list_tools()).tools}
            for name in ("get_low_poly_choreography_method","plan_low_poly_choreography","plan_low_poly_opening"):
                self.assertTrue(tools[name].annotations.read_only_hint)
            result=await client.call_tool("get_low_poly_choreography_method",{})
            self.assertFalse(result.is_error)
            self.assertEqual(result.structured_content["version"],"choreography/1")
        self.assertFalse(list(self.root.iterdir()))


if __name__=="__main__":unittest.main()
