"""HTTP Chat connection requires authentication and keeps MCP/download scope and DNS defenses."""

import asyncio
import base64
import json
import logging
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

import chat_http
from chat_http import HTTPSettings, create_app, load_settings
from download_links import sign_download
from revision_store import RevisionStore


TOKEN = "0123456789abcdef" * 4


class HTTPConfigurationTests(unittest.TestCase):
    def test_token_is_required_and_never_echoed_or_repr_printed(self):
        for token in ("", "short-secret", "A"*32+"\n", "secret value "+"a"*32, "☃"*32):
            with self.subTest(token=bool(token)), self.assertRaisesRegex(ValueError,"LOW_POLY_HTTP_TOKEN") as raised:
                load_settings({"LOW_POLY_HTTP_TOKEN":token})
            if token:self.assertNotIn(token,str(raised.exception))
        settings=load_settings({"LOW_POLY_HTTP_TOKEN":TOKEN})
        self.assertEqual(settings.host,"127.0.0.1")
        self.assertEqual(settings.port,8000)
        self.assertEqual(settings.allowed_origins,())
        self.assertNotIn(TOKEN,repr(settings))
        with self.assertRaisesRegex(ValueError,"LOW_POLY_HTTP_TOKEN"):create_app(HTTPSettings(token=""))

    def test_invalid_bind_hosts_ports_and_broad_origins_are_refused(self):
        bad=({"LOW_POLY_HTTP_HOST":"bad/host"},{"LOW_POLY_HTTP_PORT":"0"},{"LOW_POLY_HTTP_PORT":"65536"},
             {"LOW_POLY_HTTP_PORT":"8000/secret"},{"LOW_POLY_HTTP_ALLOWED_HOSTS":"*"},
             {"LOW_POLY_HTTP_ALLOWED_HOSTS":"*:*"},{"LOW_POLY_HTTP_ALLOWED_HOSTS":"https://example.com"},
             {"LOW_POLY_HTTP_ALLOWED_HOSTS":"example.com:99999"},
             {"LOW_POLY_HTTP_ALLOWED_ORIGINS":"*"},{"LOW_POLY_HTTP_ALLOWED_ORIGINS":"https://example.com/path"},
             {"LOW_POLY_HTTP_ALLOWED_ORIGINS":"https://example.com:*"})
        for values in bad:
            with self.subTest(values=values),self.assertRaises(ValueError):load_settings({"LOW_POLY_HTTP_TOKEN":TOKEN,**values})
        settings=load_settings({"LOW_POLY_HTTP_TOKEN":TOKEN,"LOW_POLY_HTTP_HOST":"0.0.0.0",
                               "LOW_POLY_HTTP_ALLOWED_HOSTS":"localhost:*,my-chat.example.com",
                               "LOW_POLY_HTTP_ALLOWED_ORIGINS":"https://chatgpt.com"})
        self.assertEqual(settings.host,"0.0.0.0")
        self.assertEqual(settings.allowed_origins,("https://chatgpt.com",))


class HTTPTransportTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.folder=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ,{"LOW_POLY_WORKSPACE_DIR":str(self.folder),"LOW_POLY_UPDATE_CHECK":"0"}))
        self.enterContext(patch.object(logging.getLogger("httpx2"),"level",logging.WARNING))
        self.revision=self.folder/"test"/"scene"/"revisions"/"0123456789ab"
        self.revision.mkdir(parents=True)
        (self.revision/"revision.json").write_text(json.dumps({"project":"test","scene_id":"scene","revision":self.revision.name}))
        (self.revision/"scene.json").write_text('{"name":"scene"}')
        (self.revision/"scene.html").write_text("<!doctype html><title>Scene</title>")
        self.app=create_app(HTTPSettings(token=TOKEN))
        self.ready=asyncio.Event();self.stopped=asyncio.Event()
        async def lifecycle():
            async with self.app.router.lifespan_context(self.app):
                self.ready.set()
                await self.stopped.wait()
        self.lifecycle=asyncio.create_task(lifecycle())
        await asyncio.wait_for(self.ready.wait(),5)
        self.http=httpx2.AsyncClient(transport=httpx2.ASGITransport(app=self.app),base_url="http://localhost:8000")

    async def asyncTearDown(self):
        await self.http.aclose()
        self.stopped.set()
        await asyncio.wait_for(self.lifecycle,5)

    async def test_all_mcp_methods_require_exact_bearer_token_before_reading_body(self):
        for method in ("GET","POST","DELETE","OPTIONS"):
            for auth in (None,"Basic "+TOKEN,"Bearer wrong-token","Bearer "+TOKEN+" ","Bearer "+TOKEN+"x"):
                headers={} if auth is None else {"Authorization":auth}
                response=await self.http.request(method,"/mcp",headers=headers,content=b"malformed body")
                self.assertEqual(response.status_code,401,(method,auth))
                self.assertIn("Bearer",response.headers["www-authenticate"])
                self.assertNotIn(TOKEN,response.text)
        response=await self.http.get("/mcp",headers=[("Authorization","Bearer "+TOKEN),("Authorization","Bearer "+TOKEN)])
        self.assertEqual(response.status_code,401)

    async def test_host_and_origin_protections_apply_even_with_valid_credentials(self):
        auth={"Authorization":"Bearer "+TOKEN}
        for host in ("evil.example:8000","localhost.evil:8000","localhost:bad","localhost:8000@evil.example"):
            response=await self.http.post("/mcp",headers={**auth,"Host":host},json={"jsonrpc":"2.0","id":1,"method":"ping"})
            self.assertEqual(response.status_code,421)
        response=await self.http.post("/mcp",headers={**auth,"Origin":"https://evil.example"},json={"jsonrpc":"2.0","id":1,"method":"ping"})
        self.assertEqual(response.status_code,403)
        self.assertNotIn("evil.example",response.text)
        # These headers cannot override the Host/Origin check as uvicorn proxy header support is disabled.
        response=await self.http.get("/mcp",headers={**auth,"Host":"evil.example","X-Forwarded-Host":"localhost:8000"})
        self.assertEqual(response.status_code,421)

    async def test_authenticated_real_mcp_initialization_tools_and_binary_resource(self):
        self.http.headers["Authorization"]="Bearer "+TOKEN
        async with streamable_http_client("http://localhost:8000/mcp",http_client=self.http,terminate_on_close=False) as streams:
            async with ClientSession(*streams,read_timeout_seconds=10) as client:
                initialized=await client.initialize()
                self.assertEqual(initialized.server_info.name,"low-poly-director")
                self.assertIn("Direção cinematográfica", initialized.instructions)
                self.assertIn("transforme emoção em tarefa", initialized.instructions)
                plan = await client.call_tool("plan_low_poly_direction", {
                    "request": "Só explique o corte.",
                    "brief": {"action": "discuss", "intent": "Explicar a espera."},
                })
                self.assertFalse(plan.is_error, plan.content)
                self.assertIsNone(plan.structured_content["next_tool"])
                self.assertIn("sem gravação", " ".join(plan.structured_content["directing_notes"]))
                study = await client.call_tool("plan_low_poly_direction", {
                    "request": "Como mostrar que ela tenta acalmá-lo?",
                    "brief": {"action": "discuss", "intent": "Preservar o medo."},
                })
                self.assertFalse(study.is_error, study.content)
                cards = study.structured_content["context"]["film_studies"]
                self.assertEqual([c["id"] for c in cards], ["Y05", "M03"])
                self.assertNotIn("direction", study.structured_content)
                films = await client.call_tool("plan_low_poly_direction", {
                    "request": "Bastardos Inglórios, Memento e Era uma Vez no Oeste",
                    "brief": {"action": "discuss", "cinematography": "O gesto ambíguo, a perseguição e a grua."},
                })
                self.assertFalse(films.is_error, films.content)
                self.assertEqual([c["id"] for c in films.structured_content["context"]["film_studies"]],
                                 ["B05", "N04", "O04"])
                tools={tool.name for tool in (await client.list_tools()).tools}
                self.assertIn("get_low_poly_help",tools)
                self.assertIn("Deseja instalar a versão -private?", initialized.instructions)
                self.assertTrue(tools.isdisjoint({"check_extreme_private", "inspect_private_rule",
                                                "interpret_private_scene", "narrate_private_scene"}))
                option = await client.call_tool("get_low_poly_help", {"topic": "private"})
                self.assertFalse(option.is_error)
                self.assertIn("Nunca cole", option.structured_content["guide"])
                self.assertIn("get_low_poly_downloads",tools)
                help_result=await client.call_tool("get_low_poly_help",{"topic":"start"})
                self.assertFalse(help_result.is_error,help_result.content)
                result=await client.call_tool("get_low_poly_downloads",{"project":"test","scene_id":"scene","revision":self.revision.name})
                self.assertFalse(result.is_error,result.content)
                resource=next(item for item in result.content if item.type=="resource_link" and item.mime_type=="text/html")
                downloaded=await client.read_resource(str(resource.uri))
                self.assertEqual(downloaded.contents[0].mime_type,"text/html")
                value=downloaded.contents[0]
                contents=base64.b64decode(value.blob) if getattr(value,"blob",None) is not None else value.text.encode()
                self.assertEqual(contents,(self.revision/"scene.html").read_bytes())

    async def test_project_picker_is_read_only_and_creation_is_a_separate_write(self):
        self.http.headers["Authorization"] = "Bearer " + TOKEN
        async with streamable_http_client("http://localhost:8000/mcp", http_client=self.http, terminate_on_close=False) as streams:
            async with ClientSession(*streams, read_timeout_seconds=10) as client:
                await client.initialize()
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                self.assertTrue(tools["open_low_poly_director"].annotations.read_only_hint)
                self.assertTrue(tools["get_low_poly_director_state"].annotations.read_only_hint)
                self.assertFalse(tools["start_low_poly_project"].annotations.read_only_hint)
                self.assertFalse(tools["configure_low_poly_project"].annotations.read_only_hint)
                setup = await client.call_tool("open_low_poly_director", {"new_project": True})
                self.assertFalse(setup.is_error)
                setup_state = setup.structured_content or json.loads(next(item.text for item in setup.content if item.type == "text"))
                self.assertTrue(setup_state["project_setup"])
                self.assertFalse((self.folder / ".projects.json").exists())
                created = await client.call_tool("start_low_poly_project", {
                    "project": "prova", "parent_folder": str(self.folder),
                })
                self.assertFalse(created.is_error, created.content)
                state = created.structured_content or json.loads(next(item.text for item in created.content if item.type == "text"))
                self.assertTrue(state["project_location"]["configured"])
                self.assertTrue((self.folder / "prova").is_dir())

    async def test_take_discovery_and_hash_with_full_and_filtered_http_registries(self):
        server = chat_http.server
        original = server.mcp
        reduced = type(original)("extreme-filtrado", instructions=server.director_instructions(timeline=False),
                                 tools=[t for t in original._tool_manager.list_tools() if "timeline" not in t.name])
        limited = create_app(HTTPSettings(token=TOKEN), connection=reduced)
        data = {"project": "estacao", "basis": {"kind": "new", "scene": {"name": "estacao"}},
                "record": {"request": "Só a luz.", "brief": {"action": "plan"}},
                "operations": [{"type": "light", "preset": "overcast"}], "preserve": []}
        expected = server.plan_low_poly_take(**data)["plan_hash"]
        async def check(http, timeline):
            http.headers["Authorization"] = "Bearer " + TOKEN
            async with streamable_http_client("http://localhost:8000/mcp", http_client=http,
                                              terminate_on_close=False) as streams:
                async with ClientSession(*streams, read_timeout_seconds=10) as client:
                    initialized = await client.initialize()
                    names = {tool.name for tool in (await client.list_tools()).tools}
                    self.assertEqual("save_low_poly_timeline" in names, timeline)
                    self.assertIn("plan_low_poly_take", names)
                    self.assertIn("apply_low_poly_take", names)
                    self.assertTrue({"check_low_poly_take", "rehearse_low_poly_take"} <= names)
                    result = await client.call_tool("get_low_poly_capabilities", {})
                    self.assertFalse(result.is_error, result.content)
                    payload = result.structured_content or json.loads(result.content[0].text)
                    caps = payload["cinema"]
                    self.assertEqual(caps["apply"], "apply_low_poly_take")
                    self.assertEqual(caps["timeline"], timeline)
                    self.assertEqual("roll_cut" in caps["operations"], timeline)
                    for args in (data, dict(reversed(data.items()))):
                        planned = await client.call_tool("plan_low_poly_take", args)
                        self.assertFalse(planned.is_error, planned.content)
                        self.assertEqual(json.loads(planned.content[0].text), planned.structured_content)
                        self.assertEqual(planned.structured_content["plan_hash"], expected)
                        self.assertEqual(planned.structured_content["cinema"], caps)
                    if not timeline:
                        self.assertNotIn("save_low_poly_timeline", initialized.instructions)
                        self.assertNotIn("save_low_poly_timeline", json.dumps(payload))
                        cut = dict(data, basis={"kind": "timeline", "expected_version": 7},
                                   record={"request": "Atrase o corte.", "brief": {"action": "revise"}},
                                   operations=[{"type": "roll_cut", "before_clip": 3, "output_frame": 97}])
                        answer = await client.call_tool("plan_low_poly_take", cut)
                        self.assertFalse(answer.is_error, answer.content)
                        blocked = answer.structured_content
                        self.assertEqual(blocked["project"], "estacao")
                        self.assertEqual(blocked["status"], "blocked")
                        self.assertFalse(blocked["applied"] or blocked["plan_hash"] or blocked["diff"])
                        self.assertIn("Montagem indisponível", blocked["issues"][0]["message"])
                        self.assertNotIn("save_low_poly_timeline", json.dumps(blocked))

        async with limited.router.lifespan_context(limited):
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=limited), base_url="http://localhost:8000") as other:
                await asyncio.gather(check(self.http, True), check(other, False))
        self.assertTrue(server.get_low_poly_capabilities()["cinema"]["timeline"])
        self.assertFalse((self.folder / "estacao").exists())

    async def test_take_jobs_are_scoped_to_authenticated_app_and_filtered_registry(self):
        server = chat_http.server
        tools = server.mcp._tool_manager.list_tools()
        filtered = type(server.mcp)("limited", tools=[t for t in tools if t.name != "rehearse_low_poly_take"])
        other = create_app(HTTPSettings(token="z"*40),connection=filtered)
        self.http.headers["Authorization"] = "Bearer " + TOKEN
        async def call(client,name,args):
            result = await client.call_tool(name,args)
            self.assertFalse(result.is_error)
            if name == "get_low_poly_capabilities":
                return result.structured_content or json.loads(result.content[0].text)
            self.assertEqual(json.loads(result.content[0].text),result.structured_content)
            return result.structured_content
        async with streamable_http_client("http://localhost:8000/mcp",http_client=self.http,terminate_on_close=False) as streams:
            async with ClientSession(*streams,read_timeout_seconds=15) as client:
                await client.initialize()
                res = await call(client,"check_low_poly_take",dict(project="test",images=False,
                    target=dict(kind="revision",scene_id="scene",revision=self.revision.name)))
                get = dict(job_id=res["job_id"],project="test")
                for _ in range(50):
                    public = await call(client,"get_low_poly_take_job",get)
                    if public["status"]=="succeeded":
                        break
                    await asyncio.sleep(.02)
                self.assertEqual(public["result"]["technical"],"not_run")
                self.assertNotIn(TOKEN,json.dumps(public))
        async with other.router.lifespan_context(other):
            async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=other),base_url="http://localhost:8000") as http:
                http.headers["Authorization"] = "Bearer " + "z"*40
                async with streamable_http_client("http://localhost:8000/mcp",http_client=http,terminate_on_close=False) as streams:
                    async with ClientSession(*streams,read_timeout_seconds=15) as client:
                        await client.initialize()
                        caps = (await call(client,"get_low_poly_capabilities",{}))["cinema"]
                        self.assertIsNone(caps["rehearsal"])
                        self.assertTrue(caps["alternative"])
                        self.assertEqual(caps["check"],"check_low_poly_take")
                        for name in ("get_low_poly_take_job","cancel_low_poly_take_job"):
                            self.assertEqual((await call(client,name,get))["error"]["code"],"JOB_UNAVAILABLE")

    async def test_signed_download_is_file_scoped_expiring_and_keeps_token_out_of_url(self):
        url=sign_download("http://localhost:8000",TOKEN,"test","scene",self.revision.name,"viewer-html")
        self.assertNotIn(TOKEN,url)
        response=await self.http.get(url)
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.content,(self.revision/"scene.html").read_bytes())
        self.assertEqual(response.headers["content-type"].split(";")[0],"text/html")
        self.assertIn('attachment; filename="scene.html"',response.headers["content-disposition"])
        self.assertEqual(response.headers["cache-control"],"private, no-store")
        self.assertEqual(response.headers["x-content-type-options"],"nosniff")
        head=await self.http.head(url)
        self.assertEqual(head.status_code,200)
        self.assertEqual(head.content,b"")
        self.assertEqual(head.headers["content-length"],str(len(response.content)))
        for invalid in (url.replace("viewer-html","scene-json"),url.replace("/test/","/other/"),url+"&expires=0",url+"&anything=1",
                        url.replace("/files/","/mcp/"),url.replace("/viewer-html?","/../viewer-html?")):
            failed=await self.http.get(invalid)
            self.assertEqual(failed.status_code,401,invalid)
        expired=sign_download("http://localhost:8000",TOKEN,"test","scene",self.revision.name,"viewer-html",now=1)
        self.assertEqual((await self.http.get(expired)).status_code,401)
        self.assertEqual((await self.http.get(url.replace("/scene/","/scene%2Felse/"))).status_code,401)

    async def test_signed_download_can_open_a_cold_compact_revision(self):
        revision = "abcdef000001"
        source = b'{"name":"scene"}'
        store = RevisionStore(self.folder / "test" / ".history")
        store.commit("test", "scene", revision, {"scene.json": source, "revision.json": b"{}"})
        self.assertFalse(self.revision.with_name(revision).exists())
        url = sign_download("http://localhost:8000", TOKEN, "test", "scene", revision, "scene-json")
        response = await self.http.get(url)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.content, source)
        self.assertFalse(self.revision.with_name(revision).exists())

    async def test_authenticated_download_still_rejects_symlink_escape(self):
        external=self.folder/"private";external.write_bytes(b"private")
        (self.revision/"scene.html").unlink();(self.revision/"scene.html").symlink_to(external)
        url=sign_download("http://localhost:8000",TOKEN,"test","scene",self.revision.name,"viewer-html")
        response=await self.http.get(url)
        self.assertEqual(response.status_code,404)
        self.assertNotIn("private",response.text)

    async def test_credentials_and_attacker_header_values_are_not_logged(self):
        with self.assertNoLogs("mcp.server.transport_security",level=logging.WARNING):
            response=await self.http.get("/mcp",headers={"Authorization":"Bearer "+TOKEN,"Host":"evil.example"})
        self.assertEqual(response.status_code,421)
