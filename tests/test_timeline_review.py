"""Exercise the actual encoded film, not a renderer stub or a visual judgement."""
import asyncio
import base64
import io
import json
from pathlib import Path
import subprocess
import sys
import wave

import httpx2
from mcp import ClientSession
from mcp.client import Client
from mcp.client.stdio import StdioServerParameters
from mcp.client.streamable_http import streamable_http_client
from mcp.server.mcpserver.exceptions import ResourceError
from mcp.shared.exceptions import MCPError
from PIL import Image
import pytest

import chat_http
from direction_method import director_instructions, directing_notes
import server
import timeline_review as review
from test_cinematic_timeline import call
from test_timeline_audio import edit, ingest, save, wav


TOOL = "review_low_poly_timeline"


def request(**args):
    return asyncio.run(server.mcp.call_tool(TOOL, args))


def read(uri):
    return list(asyncio.run(server.mcp.read_resource(uri)))[0].content


def test_discovery_and_scope(monkeypatch):
    tool = server.mcp._tool_manager.get_tool(TOOL)
    assert tool.annotations.read_only_hint and tool.annotations.open_world_hint is False
    assert not tool.parameters["additionalProperties"]
    assert server.get_low_poly_capabilities()["cinema"]["review_timeline"]
    for action in ("revise", "export", "inspect"):
        assert TOOL in " ".join(directing_notes(action))
        assert TOOL not in " ".join(directing_notes(action, timeline=False))
    for marker in ("pergunta da cena", "dois pontos de vista", "com e sem som", "primeira tentativa",
                   "ponto mais fraco", "palavra final", "resources/read"):
        assert marker in director_instructions()

    args = dict(project="default", index_sha256="a"*64, first=1, last=2)
    uri = review.MOVIE_URI.format(**args)
    manager = server.mcp._tool_manager
    original = manager.list_tools()
    for name in ("get_low_poly_timeline", "get_low_poly_timeline_delivery", TOOL):
        visible = [t for t in original if t.name != name]
        monkeypatch.setattr(manager, "list_tools", lambda: visible)
        assert not server.get_low_poly_capabilities()["cinema"]["review_timeline"]
        with pytest.raises(server.ToolError, match="indisponível"):
            request(**args)
        with pytest.raises(ResourceError, match="indisponível"):
            read(uri)


def test_http_cannot_read_movie_or_excerpt():
    # In-process ASGI transport only, no socket.
    token = "a"*48
    app = chat_http.create_app(chat_http.HTTPSettings(token=token))
    args = dict(project="default", index_sha256="a"*64, first=1, last=2)

    async def check():
        async with app.router.lifespan_context(app), httpx2.AsyncClient(
                transport=httpx2.ASGITransport(app=app), headers={"Authorization": "Bearer "+token}) as http:
            async with streamable_http_client("http://localhost:8000/mcp", http_client=http,
                                              terminate_on_close=False) as streams, ClientSession(*streams) as client:
                await client.initialize()
                caps = await client.call_tool("get_low_poly_capabilities", {})
                assert not caps.is_error
                assert not (caps.structured_content or json.loads(caps.content[0].text))["cinema"]["review_timeline"]
                result = await client.call_tool(TOOL, args)
                assert result.is_error and "cliente local" in result.content[0].text
                with pytest.raises(MCPError, match="cliente local"):
                    await client.read_resource(review.MOVIE_URI.format(**args))

    asyncio.run(check())


def test_film_and_audio_through_stdio(edit, tmp_path, monkeypatch):
    # A transition pixel and non-constant samples distinguish the film from
    # either source clip and from a WAV excerpt starting at zero.
    edit[1].update(transition="black", transition_frames=1)
    data = bytearray(wav(1))
    for q in range(12):
        data[44+q*8000:44+(q+1)*8000] = bytes([0, 3*q, 0, 20-q])*2000
    audio_id = ingest(bytes(data))["id"]
    save(edit, 0, audio_id=audio_id)
    receipt = call("export_low_poly_timeline_guides", expected_version=1)
    save([], 1)
    args = dict(project="default", index_sha256=receipt["index_sha256"], first=3, last=6)
    uri = review.MOVIE_URI.format(**args)
    movie = Path(receipt["file"])
    original = movie.read_bytes()
    stdio = StdioServerParameters(command=sys.executable, args=["-B", str(Path(server.__file__))],
                                  env={"LOW_POLY_WORKSPACE_DIR": str(tmp_path), "LOW_POLY_PROJECT_ROOTS": "[]",
                                       "LOW_POLY_UPDATE_CHECK": "0", "LOW_POLY_COMPACT_HISTORY": "0"})

    async def check():
        async with Client(stdio, read_timeout_seconds=30) as client:
            result = await client.call_tool(TOOL, args)
            assert not result.is_error, result.content[0]
            blob = (await client.read_resource(uri)).contents[0]
            assert blob.mime_type == "video/mp4" and base64.b64decode(blob.blob) == original
            return result

    result = asyncio.run(check())
    assert [x.type for x in result.content] == ["text"] + ["image"]*4 + ["audio"]
    text = result.content[0].text
    assert all(x not in text for x in (str(tmp_path), "base64", "file://", ".wav", ".html"))
    meta = json.loads(text)
    assert meta == result.structured_content and meta["version"] == 1 and meta["movie_uri"] == uri
    assert meta["image_frames"] == [3, 4, 5, 6] and meta["fps"] == 24
    assert [(x["start_frame"], x["end_frame"], x["transition"]) for x in meta["shots"]] == [
        (1, 4, "cut"), (4, 7, "black")]
    rgb = subprocess.check_output(["ffmpeg", "-v", "error", "-i", movie, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    size = 320*180*3
    for q, item in zip(meta["image_frames"], result.content[1:-1], strict=True):
        expected = io.BytesIO()
        Image.frombytes("RGB", (320, 180), rgb[(q-1)*size:q*size]).save(expected, "JPEG", quality=85)
        assert item.mime_type == "image/jpeg" and base64.b64decode(item.data) == expected.getvalue()
    assert meta["audio"] == dict(present=True, included=True, start_sample=4000,
                                 end_sample_exclusive=12000, sample_rate=48000)
    pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-i", movie, "-f", "s16le", "-"])
    assert result.content[-1].mime_type == "audio/wav"
    with wave.open(io.BytesIO(base64.b64decode(result.content[-1].data))) as track:
        assert (track.getnchannels(), track.getsampwidth(), track.getframerate()) == (2, 2, 48000)
        assert track.readframes(track.getnframes()) == pcm[4000*4:12000*4] != data[44+4000*4:44+12000*4]
    images = request(**args, mode="images", samples=2)
    assert [x.type for x in images.content] == ["text", "image", "image"]
    assert not images.structured_content["audio"]["included"] and images.structured_content["image_frames"] == [3, 6]
    monkeypatch.setenv("LOW_POLY_FFMPEG", str(tmp_path/"missing"))
    with pytest.raises(server.ToolError, match="FFmpeg") as rejected:
        request(**args)
    assert str(tmp_path) not in str(rejected.value)
    text = request(**args, mode="text")
    assert len(text.content) == 1 and not text.structured_content["image_frames"]
    assert text.structured_content["shots"] == meta["shots"]
    for target in (movie, movie.parent/"shot-001.mp4", server.workspace_path("default", ".timeline-audio", audio_id+".wav")):
        before = target.read_bytes()
        target.write_bytes(before+b"x")
        with pytest.raises(server.ToolError, match="divergente"):
            request(**args, mode="text")
        with pytest.raises(ResourceError, match="divergente"):
            read(uri)
        target.write_bytes(before)
    twin = tmp_path/"copy.mp4"
    twin.write_bytes(original)
    movie.unlink()
    movie.symlink_to(twin)
    with pytest.raises(ResourceError, match="divergente"):
        read(uri)


def test_silent_limits_and_validation(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    result = call("create_low_poly_scene", scene=dict(name="short", width=800, height=450,
                  animation=dict(frames=10, fps=1), insertion_appearance="color",
                  objects=[dict(id="box", kind="cube", color="#114488")]))
    ref = {k: result[k] for k in ("scene_id", "revision")}
    save([dict(**ref, first=a, last=b) for a,b in [(1, 3), (4, 6), (7, 10)]], 0)
    receipt = call("export_low_poly_timeline", expected_version=1)
    args = dict(project="default", index_sha256=receipt["index_sha256"], first=1, last=8)
    uri = review.MOVIE_URI.format(**args)
    answer = request(**args, samples=6)
    assert answer.structured_content["audio"] == dict(present=False, included=False)
    assert answer.structured_content["image_frames"] == [1, 3, 4, 6, 7, 8]
    assert len(answer.content) == 7
    assert Image.open(io.BytesIO(base64.b64decode(answer.content[1].data))).size == (640, 360)
    single = request(**(args | dict(first=5, last=5))).structured_content
    assert len(single["shots"]) == 3 and single["image_frames"] == [5]
    for change in (dict(project="other"), dict(index_sha256="0"*64), dict(index_sha256="../x"),
                   dict(path="/tmp/private.mp4"), dict(first=0), dict(first=9), dict(last=9), dict(last=11),
                   dict(samples=13), dict(first=True), dict(mode="video")):
        with pytest.raises(server.ToolError) as rejected:
            request(**(args | change))
        assert "/tmp/private.mp4" not in str(rejected.value)
    with pytest.raises(ResourceError):
        read(uri.replace("default", "other"))
    monkeypatch.setattr(review, "RESOURCE_LIMIT", 1024)
    assert request(**args, mode="text").structured_content["movie_uri"] is None
    with pytest.raises(ResourceError, match="limite"):
        read(uri)
    monkeypatch.setattr(review, "DECODE_LIMIT", 1024)
    with pytest.raises(server.ToolError, match="limite"):
        request(**args)


def test_adjacent_excerpts_on_fractional_sample_clock(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    scene = call("create_low_poly_scene", scene=dict(name="time", width=320, height=180,
                 animation=dict(frames=12, fps=29), insertion_appearance="color",
                 objects=[dict(id="box", kind="cube", color="#aa2244")]))
    ref = {k: scene[k] for k in ("scene_id", "revision")}
    save([dict(**ref, first=1, last=12)], 0, audio_id=ingest(wav(3))["id"])
    receipt = call("export_low_poly_timeline", expected_version=1)
    pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-i", receipt["file"], "-f", "s16le", "-"])

    def extract(first, last):
        result = request(project="default", index_sha256=receipt["index_sha256"],
                         first=first, last=last, samples=12)
        assert result.structured_content["image_frames"] == list(range(first, last+1))
        with wave.open(io.BytesIO(base64.b64decode(result.content[-1].data))) as track:
            assert track.getnframes() == last*48000//29 - (first-1)*48000//29
            return track.readframes(track.getnframes())

    assert extract(1, 5) + extract(6, 12) == extract(1, 12) == pcm[:(12*48000//29)*4]


@pytest.mark.parametrize("editing,reviewing", [(False, True), (True, False)])
def test_review_guidance_is_independent_of_editing(monkeypatch, editing, reviewing):
    manager = server.mcp._tool_manager
    excluded = {TOOL} if editing else {"save_low_poly_timeline", "append_low_poly_timeline_version"}
    visible = [tool for tool in manager.list_tools() if tool.name not in excluded]
    monkeypatch.setattr(manager, "list_tools", lambda: visible)
    caps = call("get_low_poly_capabilities")
    assert caps["cinema"]["timeline"] is editing
    assert caps["cinema"]["review_timeline"] is reviewing
    guide = json.dumps(caps["creative_direction"])
    assert (TOOL in guide) is reviewing
    if not editing:
        assert all(name not in guide for name in excluded)
    for action in ("inspect", "revise", "export"):
        brief = dict(action=action, intent="Conferir o corte.", change="Ajustar a luz.",
                     preserve="Manter o gesto.", check="Conferir a entrada.")
        result = call("plan_low_poly_direction", request="Reveja a entrada.", brief=brief)
        assert (TOOL in " ".join(result["directing_notes"])) is reviewing
    partial = call("plan_low_poly_direction", request="Planeje a entrada.",
                   brief=dict(action="plan", intent="Revelar a porta.", staging="Ela entra.",
                              form="Uma fresta.", cinematography="Contraluz."))
    assert partial["step"] == "review"
    assert (TOOL in " ".join(partial["guide"]["actions"])) is reviewing
    assert (TOOL in director_instructions(timeline=editing, review_timeline=reviewing)) is reviewing
