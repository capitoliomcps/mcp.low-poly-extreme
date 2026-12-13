import asyncio
import hashlib
import json

import pytest

import scene_catalog
import server
from camera_moves import CardStore
from scene_spec import SceneSpec

def call(action, **kwargs):
    response = asyncio.run(server.mcp.call_tool(action, kwargs))
    return response.structured_content or json.loads(response.content[0].text)


def create(name, color="#aaaaaa", **fields):
    spec = SceneSpec(name=name, insertion_appearance="color",
                     objects=[dict(id="peca", kind="cube", color=color, location=[2, 0, 0])], **fields)
    return asyncio.run(server.create_low_poly_scene(spec))


def order(state):
    return [item["scene_id"] for item in state["scenes"]]


@pytest.fixture(params=["0", "1"], ids=["legacy", "compact"])
def workspace(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", request.param)
    return request.param


def test_titles_order_and_archive_never_touch_revisions(workspace):
    a, b, c = create("primeira"), create("segunda"), create("terceira")
    ids = [a["scene_id"], b["scene_id"], c["scene_id"]]
    listing = call("list_low_poly_scene_catalog")
    assert (listing["version"], listing["total"], listing["next_offset"]) == (0, 3, None)
    assert [item["scene_id"] for item in listing["scenes"]] == ids, "new scenes follow creation order"
    first = listing["scenes"][0]
    assert first["title"] == first["name"] == "primeira"
    assert (first["position"], first["archived"], first["revision_count"]) == (1, False, 1)
    assert first["head_revision"] == a["revision"]
    state = server.get_low_poly_director_state(panel_format=True)
    assert order(state) == ids and state["scenes_version"] == 0 and state["archived_scene_count"] == 0
    etag = state["scenes_etag"]

    renamed = call("rename_low_poly_scene", scene_id=b["scene_id"], title="  Ponte   ao amanhecer ", expected_version=0)
    assert (renamed["version"], renamed["scene"]["title"], renamed["scene"]["name"]) == (1, "Ponte ao amanhecer", "segunda")
    assert call("rename_low_poly_scene", scene_id=b["scene_id"], title="Ponte ao amanhecer")["version"] == 1, \
        "an unchanged title does not bump the version"
    with pytest.raises(Exception, match="O catálogo de cenas mudou"):
        call("rename_low_poly_scene", scene_id=b["scene_id"], title="Outra", expected_version=0)
    with pytest.raises(Exception, match="quebras de linha"):
        call("rename_low_poly_scene", scene_id=b["scene_id"], title="duas\nlinhas")
    reset = call("rename_low_poly_scene", scene_id=b["scene_id"], title="")
    assert (reset["version"], reset["scene"]["title"]) == (2, "segunda")

    moved = call("reorder_low_poly_scenes", scene_ids=[c["scene_id"]], expected_version=2)
    assert (moved["version"], order(moved)) == (3, [ids[2], ids[0], ids[1]])
    assert call("reorder_low_poly_scenes", scene_ids=[c["scene_id"]])["version"] == 3
    with pytest.raises(Exception, match="uma única vez"):
        call("reorder_low_poly_scenes", scene_ids=[a["scene_id"], a["scene_id"]])
    with pytest.raises(Exception, match="Cena não encontrada"):
        call("reorder_low_poly_scenes", scene_ids=["inexistente"])

    archived = call("archive_low_poly_scene", scene_id=a["scene_id"])
    assert (archived["version"], archived["archived_scene_count"]) == (4, 1)
    assert order(archived) == [ids[2], ids[1]]
    assert (archived["scene"]["archived"], archived["scene"]["position"]) == (True, None)
    with pytest.raises(Exception, match="Desarquive"):
        call("reorder_low_poly_scenes", scene_ids=[a["scene_id"]])
    every = call("list_low_poly_scene_catalog", include_archived=True)
    assert [(item["scene_id"], item["position"]) for item in every["scenes"]] == [
        (ids[2], 1), (ids[1], 2), (ids[0], None)]
    assert call("list_low_poly_scene_catalog", limit=1)["next_offset"] == 1

    # An archived scene stays editable by id, but never becomes the monitor's unpinned scene.
    revised = asyncio.run(server.revise_low_poly_scene(a["scene_id"], a["revision"],
                                                       upsert_objects=[server.ObjectChanges(id="peca", color="#123456")]))
    unpinned = server.get_low_poly_director_state(panel_format=True)
    assert unpinned["scene_id"] == c["scene_id"]
    assert unpinned["scenes_etag"] not in (etag, archived["etag"]), "a new head anywhere changes the etag"
    pinned = server.get_low_poly_director_state(scene_id=a["scene_id"])
    assert pinned["revision"] == revised["revision"]

    restored = call("archive_low_poly_scene", scene_id=a["scene_id"], archived=False)
    assert order(restored) == [ids[2], ids[1], ids[0]], "an unarchived scene returns at the end"
    for scene in ids:
        call("archive_low_poly_scene", scene_id=scene)
    empty = server.get_low_poly_director_state()
    assert (empty["scene_id"], empty["scenes"], empty["archived_scene_count"]) == (None, [], 3)
    # Nothing was deleted: every revision is still listed.
    assert sum(len(scene["revisions"]) for scene in server.list_low_poly_scenes()["scenes"]) == 4


def test_duplicate_publishes_an_independent_copy(workspace):
    source = create("original", "#aaaaaa")
    later = asyncio.run(server.revise_low_poly_scene(source["scene_id"], source["revision"],
                                                     upsert_objects=[server.ObjectChanges(id="peca", color="#ffffff")]))
    folder = server.workspace_path("default", source["scene_id"])
    _, card = CardStore(folder).add(text="Câmera sobe devagar", start=0, end=1, duration=5)
    other = create("vizinha")

    copy = call("duplicate_low_poly_scene", scene_id=source["scene_id"], base_revision=source["revision"])
    assert copy["scene_id"] not in (source["scene_id"], other["scene_id"])
    assert copy["source"] == {"scene_id": source["scene_id"], "revision": source["revision"]}
    assert copy["title"] == "original (cópia)"
    spec = server.get_low_poly_scene(copy["scene_id"], copy["revision"])["scene"]
    assert spec["objects"][0]["color"] == "#aaaaaa", "the copy starts from the chosen revision, not the head"
    assert order(copy["catalog"]) == [source["scene_id"], copy["scene_id"], other["scene_id"]]
    assert [entry.id for entry in CardStore(server.workspace_path("default", copy["scene_id"])).read().cards] == [card.id]
    assert server.latest_revision("default", source["scene_id"]).name == later["revision"], "the source is unchanged"

    # The copy has its own revision chain: editing it never touches the source.
    edited = asyncio.run(server.revise_low_poly_scene(copy["scene_id"], copy["revision"],
                                                      upsert_objects=[server.ObjectChanges(id="peca", color="#00ff00")]))
    assert server.latest_revision("default", copy["scene_id"]).name == edited["revision"]
    assert server.latest_revision("default", source["scene_id"]).name == later["revision"]

    named = call("duplicate_low_poly_scene", scene_id=source["scene_id"], title="Variação B", copy_request="a"*32)
    assert any(s.get("copy_request") == "a"*32 and s["scene_id"] == named["scene_id"]
               for s in server.director_state("default", source["scene_id"])["scenes"])
    assert named["title"] == "Variação B"
    assert server.get_low_poly_scene(named["scene_id"], named["revision"])["scene"]["objects"][0]["color"] == "#ffffff"
    with pytest.raises(Exception, match="Cena não encontrada"):
        call("duplicate_low_poly_scene", scene_id="inexistente")
    with pytest.raises(Exception, match="Revisão não encontrada"):
        call("duplicate_low_poly_scene", scene_id=source["scene_id"], base_revision="0123456789ab")


def test_duplicate_reuses_the_frozen_physics_poses(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", "0")
    spec = SceneSpec(name="queda", preset="studio", physics_drop="caixa", insertion_appearance="color",
                     objects=[dict(id="caixa", kind="cube", color="#c08040", location=[0, 0, 2])])
    source = asyncio.run(server.create_low_poly_scene(spec))
    revision = server.revision_path("default", source["scene_id"], source["revision"])
    poses_file = revision / "physics-poses.json"
    track = json.loads(poses_file.read_text())
    # A pose track that a fresh simulation would not produce: the copy must carry it, not re-simulate.
    track["poses"][-1][1] += 0.125
    poses_file.write_text(json.dumps(track))
    metadata = json.loads((revision / "revision.json").read_text())
    metadata["physics"]["poses_sha256"] = hashlib.sha256(poses_file.read_bytes()).hexdigest()
    (revision / "revision.json").write_text(json.dumps(metadata))

    copy = call("duplicate_low_poly_scene", scene_id=source["scene_id"])
    copied = server.revision_path("default", copy["scene_id"], copy["revision"]) / "physics-poses.json"
    assert json.loads(copied.read_text()) == track


def test_catalog_keeps_keys_written_by_a_later_version(workspace):
    scene = create("futura")
    path = server.workspace_path("default", scene_catalog.FILE)
    path.write_text(json.dumps({"version": 2, "order": [], "titles": {}, "archived": [], "pins": {"x": 1}}))
    call("rename_low_poly_scene", scene_id=scene["scene_id"], title="Com título")
    saved = json.loads(path.read_text())
    assert (saved["version"], saved["pins"], saved["titles"]) == (3, {"x": 1}, {scene["scene_id"]: "Com título"})


def test_unreadable_catalog_keeps_reading_and_refuses_to_write(workspace):
    scene = create("unica")
    server.workspace_path("default", scene_catalog.FILE).write_text("{quebrado")
    assert [item["scene_id"] for item in call("list_low_poly_scene_catalog")["scenes"]] == [scene["scene_id"]]
    assert server.get_low_poly_director_state()["scene_id"] == scene["scene_id"]
    with pytest.raises(Exception, match="ilegível"):
        call("rename_low_poly_scene", scene_id=scene["scene_id"], title="Nova")
