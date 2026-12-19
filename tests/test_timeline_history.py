"""The existing timeline/audio fixture exercises a disposable local MCP, no assistant."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json

import pytest

import cinematic_timeline as timeline
import server
from test_timeline_audio import edit, ingest, wav
from test_cinematic_timeline import call

APPEND = "append_low_poly_timeline_version"
READ = "get_low_poly_timeline_version"
HEAD = "get_low_poly_timeline"
SAVE = "save_low_poly_timeline"
FLAG = "LOW_POLY_DISPOSABLE_TIMELINE"


def registry():
    mcp = server.MCPServer("temporary")
    timeline.register(mcp,server)
    return mcp


def invoke(mcp, name, **args):
    result = asyncio.run(mcp.call_tool(name,dict(project="default") | args))
    return result.structured_content or json.loads(result.content[0].text)


@pytest.fixture
def enabled(tmp_path,monkeypatch,request):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    (tmp_path/"default").mkdir()
    folder = server.workspace_path("default")
    monkeypatch.setenv(FLAG,str(folder))
    identity = timeline.prepare_disposable(server)
    monkeypatch.setenv("LOW_POLY_TIMELINE_ID",identity)
    assert invoke(registry(),HEAD)["history_id"]==identity
    request.getfixturevalue("edit")
    mcp = registry()
    assert server.take_plan.capabilities(mcp)["timeline_append"] == APPEND
    return mcp, folder


def test_profiles_and_legacy(enabled,edit,monkeypatch):
    mcp, folder = enabled
    manager = mcp._tool_manager
    tools = manager.list_tools()
    assert not manager.get_tool(APPEND).annotations.read_only_hint
    assert manager.get_tool(SAVE).annotations.destructive_hint
    monkeypatch.setattr(manager,"list_tools",lambda:[t for t in tools if t.name != SAVE])
    assert server.take_plan.capabilities(mcp)["timeline"]
    assert not server.take_plan.capabilities(mcp)["timeline_replace"]
    monkeypatch.setattr(manager,"list_tools",lambda:[t for t in tools if t.name not in (SAVE,READ)])
    assert not server.take_plan.capabilities(mcp)["timeline"]
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=0,clips=edit)
    monkeypatch.delenv(FLAG)
    assert not registry()._tool_manager.get_tool(APPEND)
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=0,clips=edit)
    with pytest.raises(server.ToolError):
        call(SAVE,expected_version=0,clips=edit)
    assert timeline.next_writer(server,"default") is None
    assert timeline.next_writer(server,"other") == SAVE
    monkeypatch.setenv(FLAG,str(folder))
    monkeypatch.setenv("LOW_POLY_TIMELINE_ID","0"*32)
    assert not registry()._tool_manager.get_tool(APPEND)
    monkeypatch.delenv(FLAG)



def test_versions_and_receipts(enabled,edit,monkeypatch):
    mcp, folder = enabled
    audio = ingest(wav(4))
    args = dict(expected_version=0,clips=edit)
    for change in (dict(project="other"),dict(clips=[]),dict(remove_audio=True),dict(expected_version=1),
                   dict(clips=edit*51),dict(clips=[dict(edit[0],last=99)])):
        with pytest.raises(server.ToolError):
            invoke(mcp,APPEND,**(args|change))
    assert not (folder/timeline._HISTORY).exists()
    one = invoke(mcp,APPEND,**args)
    two = invoke(mcp,APPEND,clips=edit,expected_version=1,audio_id=audio["id"])
    assert two["history"]["parent_sha256"] == one["history"]["sha256"]
    movie = invoke(mcp,"export_low_poly_timeline",expected_version=2)
    assert movie["shots"] == 2
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=2,clips=edit[:1],audio_id="0"*64)
    three = invoke(mcp,APPEND,expected_version=2,clips=edit[::-1])
    assert three["audio"] == audio and three["history"]["parent_sha256"] == two["history"]["sha256"]
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=3,clips=edit[::-1])
    assert not (folder/".timeline.json").exists()
    monkeypatch.delenv(FLAG)
    fresh = registry()
    assert not fresh._tool_manager.get_tool(APPEND)
    for row in (one,two,three):
        assert row == invoke(fresh,READ,version=row["version"])
    assert invoke(fresh,HEAD) == three
    for name,inputs in [(SAVE,dict(expected_version=3,clips=[])),(READ,dict(version=4)),
                        ("export_low_poly_timeline",dict(expected_version=2))]:
        with pytest.raises(server.ToolError):
            invoke(fresh,name,**inputs)
    delivery = invoke(fresh,"get_low_poly_timeline_delivery",index_sha256=movie["index_sha256"])
    assert delivery["version"] == 2 and not delivery["guides"]
    guides = invoke(fresh,"export_low_poly_timeline_guides",expected_version=3)
    assert invoke(fresh,"get_low_poly_timeline_delivery",index_sha256=guides["index_sha256"])["guides"]


def test_lock_and_chain(enabled,edit,monkeypatch):
    mcp,folder = enabled
    def run(clips):
        try:
            return invoke(mcp,APPEND,clips=clips,expected_version=0)
        except server.ToolError as exc:
            assert "versão" in str(exc)
    with ThreadPoolExecutor(max_workers=2) as pool:
        rows = list(pool.map(run,[edit,edit[:1]]))
    first, = [r for r in rows if r]
    assert first == invoke(mcp,READ,version=1)
    files = folder/timeline._HISTORY
    original, = files.iterdir()
    data = original.read_bytes()
    with monkeypatch.context() as patch:
        def fail(*args):
            raise OSError
        patch.setattr(timeline.os,"link",fail)
        with pytest.raises(server.ToolError):
            invoke(mcp,APPEND,expected_version=1,clips=edit[::-1])
    assert first == invoke(mcp,HEAD)
    invoke(mcp,APPEND,expected_version=1,clips=edit[::-1])
    assert original.read_bytes() == data
    moved = original.rename(folder/"moved")
    for change in ("gap","tampered","linked","mixed"):
        if change=="tampered":
            original.write_bytes(data.replace(b'"first": 1',b'"first": 2'))
        if change=="linked":
            original.unlink()
            original.symlink_to(moved)
        if change=="mixed":
            original.unlink()
            moved.rename(original)
            (folder/".timeline.json").write_text("{}")
        with pytest.raises(server.ToolError):
            invoke(mcp,HEAD)
        with pytest.raises(server.ToolError):
            invoke(mcp,READ,version=2)
        with pytest.raises(server.ToolError):
            invoke(mcp,APPEND,expected_version=2,clips=edit)

def test_confirmed_tip_and_origin(enabled,edit):
    mcp,folder = enabled
    invoke(mcp,APPEND,expected_version=0,clips=edit)
    two = invoke(mcp,APPEND,expected_version=1,clips=edit[::-1])
    target = folder/timeline._HISTORY/"000000000002.json"
    moved = target.rename(folder/"moved")
    with pytest.raises(server.ToolError):
        invoke(mcp,HEAD)
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=1,clips=edit[:1])
    moved.rename(target)
    assert invoke(mcp,HEAD)==two
    path = server.revision_path("default",edit[0]["scene_id"],edit[0]["revision"])/"scene.json"
    data = json.loads(path.read_bytes())
    data["objects"][0]["location"][0] += 1
    path.write_text(json.dumps(data))
    with pytest.raises(server.ToolError):
        invoke(mcp,READ,version=1)
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=2,clips=edit[:1])


def test_interruption_after_publication(enabled,edit,monkeypatch):
    mcp,folder = enabled
    with monkeypatch.context() as patch:
        publish = timeline._publish
        def interrupt(base,path,data):
            if path.parent.name==timeline._SEALS:
                raise OSError
            publish(base,path,data)
        patch.setattr(timeline,"_publish",interrupt)
        with pytest.raises(server.ToolError):
            invoke(mcp,APPEND,expected_version=0,clips=edit)
    original, = (folder/timeline._HISTORY).iterdir()
    inode = original.stat().st_ino
    with pytest.raises(server.ToolError):
        invoke(mcp,HEAD)
    with pytest.raises(server.ToolError):
        invoke(mcp,APPEND,expected_version=0,clips=edit[:1])
    row = invoke(registry(),APPEND,expected_version=0,clips=edit)
    assert row == invoke(registry(),READ,version=1) and original.stat().st_ino==inode


def test_reject_nonempty_keep_ordinary_and_h1_read_only(edit,monkeypatch):
    folder = server.workspace_path("default")
    monkeypatch.setenv(FLAG,str(folder))
    with pytest.raises(server.Refusal):
        timeline.prepare_disposable(server)
    assert not registry()._tool_manager.get_tool(APPEND)
    clips = [timeline.Clip.model_validate(c) for c in edit]
    legacy = timeline._entry("default",1,None,clips,None)
    (folder/timeline._HISTORY).mkdir()
    (folder/timeline._HISTORY/"000000000001.json").write_text(json.dumps(legacy))
    assert invoke(registry(),HEAD)==invoke(registry(),READ,version=1)
    assert timeline.next_writer(server,"default") is None
    with pytest.raises(server.ToolError):
        call(SAVE,expected_version=1,clips=edit)


def test_writer_for_project_and_registry(enabled,monkeypatch):
    mcp,folder = enabled
    with monkeypatch.context() as patch:
        patch.setattr(server,"mcp",mcp)
        assert timeline.next_writer(server,"default")==APPEND
        assert timeline.next_writer(server,"other")==SAVE
        tools=mcp._tool_manager.list_tools()
        patch.setattr(mcp._tool_manager,"list_tools",lambda:[t for t in tools if t.name!=SAVE])
        assert timeline.next_writer(server,"other") is None
        assert timeline.next_writer(server,"default")==APPEND
    monkeypatch.delenv("LOW_POLY_TIMELINE_ID")
    assert timeline.next_writer(server,"default") is None

def test_interrupted_genesis_is_project_local(tmp_path,monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR",str(tmp_path))
    monkeypatch.setenv("LOW_POLY_PROJECT_ROOTS","[]")
    folder = tmp_path/"default"
    folder.mkdir()
    monkeypatch.setenv(FLAG,str(folder))
    with monkeypatch.context() as patch:
        def interrupt(*args):
            raise OSError
        patch.setattr(timeline,"_publish",interrupt)
        with pytest.raises(OSError):
            timeline.prepare_disposable(server)
    assert not list(folder.iterdir())
    (folder/timeline._SEALS).mkdir()
    mcp = registry()
    assert not mcp._tool_manager.get_tool(APPEND)
    assert invoke(mcp,HEAD,project="other")["version"] == 0
    with pytest.raises(server.ToolError):
        invoke(mcp,HEAD)
    with pytest.raises(server.ToolError):
        invoke(mcp,SAVE,expected_version=0,clips=[])
    assert not (folder/".timeline.json").exists()
    with pytest.raises(server.Refusal):
        timeline.prepare_disposable(server)
