"""Project-local notes through the MCP boundary, with real temporary revisions."""
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from threading import Barrier
from uuid import uuid4

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from PIL import Image
import pytest

import chat_http
import server
from test_cinematic_timeline import call


LIST = "list_low_poly_review_notes"
SAVE = "save_low_poly_review_note"


def image(width=64, fmt="JPEG"):
    stream = io.BytesIO()
    Image.new("RGB", (width, 32), "#f05538").save(stream, fmt)
    return base64.b64encode(stream.getvalue()).decode("ascii")


@pytest.fixture(params=["0", "1"], ids=["legacy", "compact"])
def source(tmp_path, monkeypatch, request):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS", "[]")
    monkeypatch.setenv("LOW_POLY_UPDATE_CHECK", "0")
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", request.param)
    scene = call("create_low_poly_scene", scene=dict(
        name="praca", width=320, height=180, insertion_appearance="color",
        objects=[dict(id="bloco", kind="cube", color="#f05538")],
        camera=dict(location=[0, -3, 2], target=[0, 0, .5]),
        cameras=[dict(id="lado", name="Lado", location=[3, 0, 2], target=[0, 0, .5])],
        animation=dict(frames=16, fps=24, editorial_reverse=dict(start_frame=4, end_frame=10))))
    assert (tmp_path / "default/.history/history.sqlite3").is_file() == (request.param == "1")
    return dict(scene_id=scene["scene_id"], revision=scene["revision"])


def note(source, **anchor):
    return dict(anchor={**source, "first": 1, "frame": 1, "last": 16, **anchor},
                text="  Adiar o gesto.  ", preserve="Preservar o corte.", thumbnail=image())


def save(action, version=0, op=None):
    return call(SAVE, project="default", expected_version=version,
                operation_id=op or uuid4().hex, action=action)


def listing(**kw):
    return call(LIST, project="default", **kw)


def detail(note_id):
    return listing(note_id=note_id)["items"][0]


def test_review_app_only():
    for name in (LIST, SAVE):
        tool = server.mcp._tool_manager.get_tool(name)
        assert tool.meta["ui"]["visibility"] == ["app"]
        assert tool.annotations.open_world_hint is False
        assert tool.annotations.read_only_hint is (name == LIST)
    assert server.mcp._tool_manager.get_tool(SAVE).annotations.idempotent_hint


def test_pinned_scene_manual_queue_and_replay(source, tmp_path):
    first = note(source, frame=4, region=dict(x=0, y=1))
    first["text"] = "  <b>Aplicar agora</b>  "
    op = uuid4().hex
    created = save(first, op=op)
    nid = created["note_id"]
    assert created["version"] == 1 and not created["replayed"]
    assert server.latest_revision("default", source["scene_id"]).name == source["revision"]
    assert call("get_low_poly_timeline")["version"] == 0
    assert listing(status="open")["items"][0]["text"] == "<b>Aplicar agora</b>"
    assert "thumbnail" not in listing()["items"][0]
    assert "history" not in listing()["items"][0]
    assert call(LIST, project="other")["total"] == 0
    with pytest.raises(server.ToolError):
        call(LIST, project="other", note_id=nid)
    with pytest.raises(server.ToolError):
        call(SAVE, project="other", expected_version=0, operation_id=op, action=first)
    assert not (tmp_path / "other").exists()

    original = detail(nid)
    assert original["anchor"]["region"]["x"] == 0 and original["anchor"]["region"]["y"] == 1
    # The scene monitor shows authored Q4. Only the cut plays Q4 as authored Q10.
    assert original["origin"]["source_frame"] == original["origin"]["authored_frame"] == 4
    assert original["origin"]["size"] == [320, 180] and original["origin"]["fps"] == 24
    assert original["preserve"] == first["preserve"]
    thumb = base64.b64decode(original["thumbnail"], validate=True)
    assert hashlib.sha256(thumb).hexdigest() == original["image_hash"]
    with Image.open(io.BytesIO(thumb)) as im:
        assert (im.format, im.size) == ("JPEG", (64, 32))

    for v, status in enumerate(["working", "resolved", "open"], 1):
        change = dict(note_id=nid, status=status, assignee="Direção")
        key = uuid4().hex
        assert save(change, v, key)["version"] == v+1
        assert save(change, v, key)["replayed"]
        assert listing(status=status)["total"] == 1
    assert listing(status="resolved")["total"] == 0
    assert save(first, op=op)["replayed"]
    with pytest.raises(server.ToolError, match="Identificador"):
        save(dict(first, text="Outro pedido"), 4, op)
    assert listing()["version"] == 4
    assert [e["status"] for e in detail(nid)["history"]] == ["open", "working", "resolved", "open"]
    call("revise_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"],
         changes={"sky_color": "#abcdef"})
    assert detail(nid)["origin"] == original["origin"]
    assert detail(nid)["anchor"]["revision"] == source["revision"]
    assert save(note(source, frame=16), 4)["version"] == 5
    assert detail(listing()["items"][0]["id"])["origin"]["source_frame"] == 16


def test_mixed_cut_pins_selected_layer_and_reversed_clock(source):
    clips = [dict(**source, first=2, last=10),
             dict(**source, first=4, last=12, camera_id="lado",
                  transition="dissolve", transition_frames=2)]
    data = call("save_low_poly_timeline", clips=clips, expected_version=0)
    assert data["version"] == 1 and data["frames"] == 16
    # Q8 is both Q9 on the outgoing clip and Q4 on the incoming one.
    box = dict(x=.25, y=.125, x2=1, y2=.5)
    outgoing = note(source, frame=8, first=1, last=9, clip=0, timeline_version=1)
    incoming = note(source, frame=8, first=8, last=16, clip=1, camera="lado", timeline_version=1, region=box)
    a = detail(save(outgoing)["note_id"])
    b = detail(save(incoming, 1)["note_id"])
    assert a["origin"]["signature"] != b["origin"]["signature"]
    assert b["anchor"]["region"] == box
    for row, expected in ((a, (2, 9, 10, 5)), (b, (4, 4, 12, 10))):
        origin = row["origin"]
        assert tuple(origin[k] for k in ("source_first", "source_frame", "source_last", "authored_frame")) == expected
        assert [(layer["frame"], layer["camera"]) for layer in origin["layers"]] == [(9, None), (4, "lado")]
    for change in (dict(first=7), dict(clip=0), dict(clip=2), dict(camera=None), dict(frame=17, last=17)):
        with pytest.raises(server.ToolError):
            save(dict(incoming, anchor={**incoming["anchor"], **change}), 2)
    call("save_low_poly_timeline", expected_version=1, clips=clips[:1])
    with pytest.raises(server.ToolError, match="montagem mudou"):
        save(outgoing, 2)
    assert detail(b["id"]) == b
    assert listing()["version"] == 2


def test_rejections_do_not_create_notes_or_thumbnails(source, tmp_path):
    invalid = [note(source, **change) for change in (
        dict(frame=0), dict(frame=True), dict(frame=17), dict(last=17), dict(first=2),
        dict(camera="lado"), dict(clip=0), dict(timeline_version=0),
        dict(clip=False, timeline_version=1))]
    invalid.extend(note(source, region=region) for region in (
        dict(x=0, y=1.01), dict(x=-.1, y=0), dict(x=0, y=.3, y2=1),
        dict(x=.5, y=.1, x2=.2, y2=.9), dict(x=0, y=0, x2=0, y2=.1)))
    for change in (dict(revision="a"*12), dict(scene_id="outra")):
        with pytest.raises(server.ToolError, match="revisão"):
            save(note(source, **change))
    for data in ("!!!", image(fmt="PNG"), image(385)):
        with pytest.raises(server.ToolError, match="Miniatura inválida"):
            save(dict(note(source), thumbnail=data))
    invalid.append(dict(note(source), thumbnail="A"*96001))
    invalid.extend([dict(note(source), text="   "), dict(note(source), author="forged"),
                    dict(note_id=uuid4().hex, status="resolved")])
    for action in invalid:
        with pytest.raises(server.ToolError):
            save(action)
    assert listing() == dict(project="default", version=0, total=0, items=[])
    assert not list((tmp_path / "default").glob(".review-*"))


def test_integrity_and_pagination(source, tmp_path):
    project = tmp_path / "default"
    ids = [save(dict(note(source), text=f"Marcação {i}"), i)["note_id"] for i in range(21)]
    page = listing()
    assert page["total"] == 21 and len(page["items"]) == 20
    assert [r["id"] for r in page["items"]+listing(offset=20)["items"]] == ids[::-1]
    save(dict(note_id=ids[1], status="resolved"), 21)
    assert listing(status="open")["total"] == 20
    assert listing(status="open", offset=20)["items"] == []

    # A valid thumbnail from a different source must not replace the captured one.
    path = project / ".review-images" / (ids[0]+".jpg")
    assert path.is_file()
    path.write_bytes(base64.b64decode(image(96)))
    assert "thumbnail" not in detail(ids[0])
    assert "thumbnail" in detail(ids[1])

    queue = project / ".review-notes.json"
    raw = json.loads(queue.read_bytes())
    # A truncated note list with an intact operation count must also be refused.
    missing = {**raw, "notes": {k:v for k,v in raw["notes"].items() if k != ids[0]}}
    queue.write_text(json.dumps(missing))
    with pytest.raises(server.ToolError, match="ilegível"):
        listing()
    with pytest.raises(server.ToolError, match="ilegível"):
        save(note(source), raw["version"], ids[0])
    raw["version"] -= 1
    corrupt = json.dumps(raw).encode()
    queue.write_bytes(corrupt)
    with pytest.raises(server.ToolError, match="ilegível"):
        listing()
    with pytest.raises(server.ToolError, match="ilegível"):
        save(note(source), 21)
    assert queue.read_bytes() == corrupt


@pytest.mark.parametrize("retry", [False, True], ids=["competing", "same_request"])
def test_simultaneous_compare_and_swap(source, retry):
    barrier = Barrier(2)
    op = uuid4().hex if retry else None

    def writer(q):
        action = note(source, frame=q)
        barrier.wait(timeout=10)
        try:
            return save(action, op=op)
        except server.ToolError as exc:
            assert "fila mudou" in str(exc)
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(writer, (1, 1 if retry else 16)))
    assert listing()["total"] == listing()["version"] == 1
    if retry:
        assert {r["replayed"] for r in results} == {False, True}
        assert results[0]["note_id"] == results[1]["note_id"]
        assert len(detail(results[0]["note_id"])["history"]) == 1
        return
    assert results.count(None) == 1
    loser = (1, 16)[results.index(None)]
    assert save(note(source, frame=loser), 1)["version"] == 2
    assert {x["anchor"]["frame"] for x in listing()["items"]} == {1, 16}


def test_http_and_local_writers_do_not_share_identity(source):
    # ASGI calls stay inside this process. The token is synthetic.
    token = "T"*48
    app = chat_http.create_app(chat_http.HTTPSettings(token=token))
    op = uuid4().hex
    action = note(source)

    async def check():
        async with app.router.lifespan_context(app), httpx2.AsyncClient(
            transport=httpx2.ASGITransport(app=app), headers={"Authorization": "Bearer "+token}
        ) as http:
            async with streamable_http_client("http://localhost:8000/mcp", http_client=http,
                                               terminate_on_close=False) as streams, ClientSession(*streams) as client:
                await client.initialize()
                result = await client.call_tool(SAVE, dict(project="default", expected_version=0,
                                                          operation_id=op, action=action))
                assert not result.is_error
                return (result.structured_content or json.loads(result.content[0].text))["note_id"]

    nid = asyncio.run(check())
    with pytest.raises(server.ToolError, match="Identificador"):
        save(action, 1, op)
    save(dict(note_id=nid, status="working"), 1)
    row = detail(nid)
    assert row["history"][0]["author"] != row["history"][1]["author"]
    assert token not in json.dumps(row)


def test_queue_survives_stdio_restart_outside_scene_archive(source, tmp_path):
    import sys
    import zipfile
    from mcp import Client, StdioServerParameters

    params = StdioServerParameters(command=sys.executable, args=["-B", server.__file__], env={
        "LOW_POLY_WORKSPACE_DIR": str(tmp_path),
        "LOW_POLY_PROJECT_ROOTS": "[]",
        "LOW_POLY_UPDATE_CHECK": "0",
        "LOW_POLY_FINDER": "0",
        "LOW_POLY_COMPACT_HISTORY": ("1" if (tmp_path / "default/.history/history.sqlite3").is_file() else "0"),
    })
    op = uuid4().hex
    action = note(source, frame=16)
    action["text"] = "local-" + uuid4().hex

    async def check():
        async with Client(params, read_timeout_seconds=20) as client:
            result = await client.call_tool(SAVE, dict(project="default", expected_version=0,
                                                       operation_id=op, action=action))
            assert not result.is_error
            assert (result.structured_content or json.loads(result.content[0].text))["note_id"] == op
        async with Client(params, read_timeout_seconds=20) as client:
            result = await client.call_tool(LIST, dict(project="default", note_id=op))
            assert not result.is_error
            row = (result.structured_content or json.loads(result.content[0].text))["items"][0]
            assert row["text"] == action["text"] and row["thumbnail"]
            result = await client.call_tool("get_low_poly_downloads", dict(
                project="default", include_project=True, **source))
            assert not result.is_error
            archive = next(d for d in result.structured_content["downloads"] if d["artifact_id"] == "project-zip")
            resource = await client.read_resource(archive["uri"])
            with zipfile.ZipFile(io.BytesIO(base64.b64decode(resource.contents[0].blob))) as bundle:
                for name in bundle.namelist():
                    assert ".review-" not in name
                    assert action["text"].encode() not in bundle.read(name)
    asyncio.run(check())
