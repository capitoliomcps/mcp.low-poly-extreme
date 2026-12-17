"""Text-only workflow returns native images/files without requiring the director panel."""

import base64
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from PIL import Image
from mcp import Client, StdioServerParameters
import server
from download_links import sign_download, verify_download
from scene_spec import SceneSpec


class DownloadLinkTests(unittest.TestCase):
    def test_tickets_expire_and_authorize_only_one_revision_file(self):
        secret = "test-runtime-secret-" * 3
        scope = {"project":"test","scene_id":"scene","revision":"0123456789ab","artifact_id":"video-mp4"}
        url = sign_download("http://127.0.0.1:57883",secret,**scope,now=1000)
        self.assertNotIn(secret,url)
        query = parse_qs(urlsplit(url).query)
        args = (secret,scope,query["expires"][0],query["sig"][0])
        self.assertTrue(verify_download(*args,now=1200))
        self.assertFalse(verify_download(*args,now=1700))
        self.assertFalse(verify_download(secret,{**scope,"artifact_id":"scene-json"},args[2],args[3],now=1200))
        self.assertFalse(verify_download("wrong"*10,scope,args[2],args[3],now=1200))
        self.assertFalse(verify_download(secret,scope,"NaN",args[3],now=1200))
        for origin in ("http://example.com","https://user:pass@example.com","https://example.com/private","https://example.com?token=x"):
            with self.subTest(origin=origin),self.assertRaises(ValueError):sign_download(origin,secret,**scope)


class ChatWorkflowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0",
            "LOW_POLY_HTTP_TOKEN":"","LOW_POLY_HTTP_PUBLIC_URL":""}))
        self.path=self.root/"test"/"scene"/"revisions"/"0123456789ab"
        self.path.mkdir(parents=True)
        self.scene=SceneSpec(name="scene",width=160,height=90,appearance="color",animation={"frames":3,"fps":12})
        (self.path/"scene.json").write_text(self.scene.model_dump_json())
        (self.path/"scene.html").write_text("Historical viewer")
        (self.path/"revision.json").write_text(json.dumps({"project":"test","scene_id":"scene","revision":self.path.name}))

    def render(self,script,*args,timeout):
        out=Path(args[args.index("--out")+1]);out.mkdir(parents=True,exist_ok=True)
        if script=="build-preview.mjs":(out/"scene.html").write_text("Fresh viewer")
        elif script=="render.mjs":
            Image.new("RGB",(160,90),(64,128,192)).save(out/"preview.png")
            (out/"inspection.json").write_text("{}")
            if "--video" in args:
                (out/"scene.mp4").write_bytes(b"clip")
                first = int(args[args.index("--start")+1]) if "--start" in args else 1
                count = int(args[args.index("--frames")+1]) if "--frames" in args else 3
                (out/"render.json").write_text(json.dumps({"verification": {
                    "first_frame": first, "last_frame": first + count - 1, "decoded_frames": count}}))

    async def test_render_window_and_cache_identity(self):
        for start, end in [(0, 2), (1, 4), (3, 2), (1, None)]:
            with self.assertRaises(ValueError):
                await server.start_low_poly_render("scene", self.path.name, "test", first_frame=start, last_frame=end)
        with patch("server.run_node", side_effect=self.render) as capture:
            def run(start):
                return server.render_chat_revision(self.path, self.scene, "color", 1, True, None, start, 3)

            cached = run(2)
            self.assertEqual(run(2), cached)
            self.assertEqual(capture.call_count, 2)
            args = capture.call_args.args
            self.assertEqual(args[args.index("--start")+1], "2")
            self.assertEqual(args[args.index("--frames")+1], "2")
            self.assertNotEqual(run(1), cached)
            with patch.dict(os.environ, {"LOW_POLY_RENDER_BACKEND":"metal", "LOW_POLY_RENDER_ENCODER":"videotoolbox"}):
                self.assertNotEqual(run(2), cached)

    async def test_cached_mp4_and_verification_cannot_be_replaced(self):
        with patch("server.run_node", side_effect=self.render):
            def run():
                return server.render_chat_revision(self.path, self.scene, "color", 1, True)
            target = run()
            movie = target / "scene.mp4"
            movie.write_bytes(b"fake")
            with self.assertRaisesRegex(RuntimeError, "alterados"):
                run()
            movie.write_bytes(b"clip")
            (target / "render.json").write_text('{"verification":{"decoded_frames":1}}')
            with self.assertRaisesRegex(RuntimeError, "trecho"):
                run()

    async def test_preview_contains_inline_image_and_native_file_without_scene_edits(self):
        original={name:(self.path/name).read_bytes() for name in ("scene.json","scene.html","revision.json")}
        with patch("server.run_node",side_effect=self.render) as capture:
            response=await server.preview_low_poly_scene("scene",self.path.name,"test",frame=2,mode="clay")
            call=next(item for item in capture.call_args_list if item.args[0]=="render.mjs")
            self.assertEqual(call.args[call.args.index("--frame")+1],"2")
            self.assertEqual(call.args[call.args.index("--mode")+1],"clay")
            self.assertEqual(response.structured_content["frame"],2)
            self.assertEqual([item.type for item in response.content],["text","image","resource_link"])
            self.assertTrue(base64.b64decode(response.content[1].data).startswith(b"\x89PNG"))
            cached=await server.preview_low_poly_scene("scene",self.path.name,"test",frame=2,mode="clay")
            self.assertEqual(capture.call_count,2)
            self.assertEqual(response.structured_content,cached.structured_content)
        for name,data in original.items():self.assertEqual((self.path/name).read_bytes(),data)

    async def test_native_downloads_and_binary_resources_work_over_real_stdio(self):
        with patch("server.run_node",side_effect=self.render):
            preview=await server.preview_low_poly_scene("scene",self.path.name,"test")
        params=StdioServerParameters(command=sys.executable,args=["-B",str(Path(server.__file__))],
            env={"LOW_POLY_WORKSPACE_DIR":str(self.root),"LOW_POLY_UPDATE_CHECK":"0"})
        async with Client(params,read_timeout_seconds=20) as client:
            tools={item.name:item for item in (await client.list_tools()).tools}
            self.assertTrue({"preview_low_poly_scene","start_low_poly_render","get_low_poly_render_job","get_low_poly_downloads","read_low_poly_artifact"}<=tools.keys())
            self.assertIn("model",tools["attach_low_poly_reference"].meta["ui"]["visibility"])
            response=await client.call_tool("get_low_poly_downloads",{"project":"test","scene_id":"scene","revision":self.path.name,"include_project":True})
            self.assertFalse(response.is_error,response.content)
            manifest=response.structured_content
            archive=next(item for item in manifest["downloads"] if item["artifact_id"]=="project-zip")
            resource=await client.read_resource(archive["uri"])
            self.assertEqual(resource.contents[0].mime_type,"application/zip")
            self.assertTrue(base64.b64decode(resource.contents[0].blob).startswith(b"PK"))
            item=preview.structured_content["downloads"][0]
            shown=await client.call_tool("read_low_poly_artifact",{"project":"test","scene_id":"scene","revision":self.path.name,"artifact_id":item["artifact_id"]})
            self.assertFalse(shown.is_error,shown.content)
            self.assertTrue(any(block.type=="image" for block in shown.content))
            for bad in ("../scene.json","env","private-file"):
                rejected=await client.call_tool("read_low_poly_artifact",{"project":"test","scene_id":"scene","revision":self.path.name,"artifact_id":bad})
                self.assertTrue(rejected.is_error)

    async def test_job_start_validates_frame_before_launch_and_status_renews_links(self):
        with patch("server.JobStore.start") as start:
            for arguments in ({"frame":4},{"frame":2,"video":True}):
                with self.assertRaises(ValueError):await server.start_low_poly_render("scene",self.path.name,"test",**arguments)
            start.assert_not_called()
            start.return_value={"job_id":"a"*32,"status":"queued"}
            value=await server.start_low_poly_render("scene",self.path.name,"test",video=False,frame=2)
            self.assertEqual(value["status"],"queued")
        with patch("server.run_node",side_effect=self.render):
            view=await server.preview_low_poly_scene("scene",self.path.name,"test")
        record={"job_id":"a"*32,"status":"succeeded","result":{"downloads":view.structured_content["downloads"]}}
        with patch("server.JobStore.get",return_value=record),patch.dict(os.environ,{"LOW_POLY_HTTP_TOKEN":"runtime-secret-"*3,"LOW_POLY_HTTP_PUBLIC_URL":"http://127.0.0.1:57883"}):
            result=await server.get_low_poly_render_job("scene",self.path.name,"a"*32,"test")
        self.assertIn("download_url",result.structured_content["result"]["downloads"][0])
        self.assertTrue(any(block.type=="resource_link" for block in result.content))
