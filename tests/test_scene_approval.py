import asyncio
import json
import threading

import pytest

import scene_catalog
import server
from camera_moves import CardStore
from scene_spec import SceneSpec

PROTECTED = "aprovada na revisão"


def call(action, **kwargs):
    response = asyncio.run(server.mcp.call_tool(action, kwargs))
    return response.structured_content or json.loads(response.content[0].text)


def create(name):
    spec = SceneSpec(name=name, insertion_appearance="color",
                     objects=[dict(id="peca", kind="cube", color="#aaaaaa", location=[2, 0, 0])])
    return asyncio.run(server.create_low_poly_scene(spec))


def revise(scene, color="#123456"):
    return asyncio.run(server.revise_low_poly_scene(scene["scene_id"], scene["revision"],
                                                    upsert_objects=[server.ObjectChanges(id="peca", color=color)]))


def head(scene_id):
    return server.latest_revision("default", scene_id).name


@pytest.fixture(params=["0", "1"], ids=["legacy", "compact"])
def workspace(request, tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", request.param)


def test_an_approved_scene_is_pinned_until_explicitly_unlocked(workspace, monkeypatch):
    scene = create("final")
    ids = dict(scene_id=scene["scene_id"])
    with pytest.raises(Exception, match="Informe em base_revision"):
        call("approve_low_poly_scene", **ids)
    approved = call("approve_low_poly_scene", **ids, base_revision=scene["revision"], expected_version=0)
    assert approved["version"] == 1
    assert approved["scene"]["approved_revision"] == approved["scene"]["head_revision"] == scene["revision"]
    assert call("approve_low_poly_scene", **ids, base_revision=scene["revision"])["version"] == 1, "idempotent"
    light = server.get_low_poly_director_state(panel_format=True)["scenes"][0]
    assert light["approved_revision"] == scene["revision"] and light["approved_at"]

    built, original = [], server.run_node
    with monkeypatch.context() as patch:
        patch.setattr(server, "run_node", lambda script, *args, timeout: built.append(script)
                      or original(script, *args, timeout=timeout))
        with pytest.raises(Exception, match=PROTECTED):
            revise(scene)
    assert built == [], "refused before the build starts"
    assert head(scene["scene_id"]) == scene["revision"], "no revision was published"

    # Copies stay allowed, unapproved and free to edit.
    copy = call("duplicate_low_poly_scene", **ids)
    lights = {item["scene_id"]: item for item in copy["catalog"]["scenes"]}
    assert lights[scene["scene_id"]]["approved_revision"] == scene["revision"]
    assert "approved_revision" not in lights[copy["scene_id"]]
    revise(copy)

    with pytest.raises(Exception, match="O catálogo de cenas mudou"):
        call("approve_low_poly_scene", **ids, approved=False, expected_version=0)
    unlocked = call("approve_low_poly_scene", **ids, approved=False)
    assert "approved_revision" not in unlocked["scene"]
    assert call("approve_low_poly_scene", **ids, approved=False)["version"] == unlocked["version"], "idempotent"
    later = revise(scene)
    with pytest.raises(Exception, match="recebeu outra revisão"):
        call("approve_low_poly_scene", **ids, base_revision=scene["revision"])
    again = call("approve_low_poly_scene", **ids, base_revision=later["revision"])
    assert again["scene"]["approved_revision"] == later["revision"]
    with pytest.raises(Exception, match="Cena não encontrada"):
        call("approve_low_poly_scene", scene_id="inexistente", base_revision=scene["revision"])


def test_an_approval_during_a_build_stops_its_publication(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    scene = create("corrida")
    original = server.run_node

    def run_node(script, *args, timeout):
        if script == "build-preview.mjs":  # the approval lands after the early check, while the revision builds
            scene_catalog.approve(server, "default", scene["scene_id"], scene["revision"])
        return original(script, *args, timeout=timeout)
    monkeypatch.setattr(server, "run_node", run_node)
    with pytest.raises(Exception, match=PROTECTED):
        revise(scene)
    assert head(scene["scene_id"]) == scene["revision"]


def test_an_unreadable_catalog_refuses_new_revisions(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    scene = create("ilegivel")
    server.workspace_path("default", scene_catalog.FILE).write_text("{quebrado")
    with pytest.raises(Exception, match="ilegível"):
        revise(scene)
    assert head(scene["scene_id"]) == scene["revision"]


def test_an_approved_scene_keeps_its_cards_and_saved_trajectories(workspace):
    scene = create("cartoes")
    ids = dict(scene_id=scene["scene_id"])
    card = server.add_camera_card(**ids, text="Câmera sobe devagar", start=0, end=1)["card"]
    saved = server.save_low_poly_trajectory(**ids, name="ida", target="camera", from_scene=True)["saved"]
    call("approve_low_poly_scene", **ids, base_revision=scene["revision"])
    folder = server.workspace_path("default", scene["scene_id"])
    stores = ("camera-cards.json", "trajectories.json")
    before = [(folder / name).read_bytes() for name in stores]
    for attempt in (
        lambda: server.add_camera_card(**ids, text="Outro card", start=1, end=2),
        lambda: server.update_camera_card(**ids, card_id=card["id"], enabled=False),
        lambda: server.remove_camera_card(**ids, card_id=card["id"]),
        lambda: server.save_low_poly_trajectory(**ids, name="volta", target="camera", from_scene=True),
        lambda: server.remove_low_poly_trajectory(**ids, entry_id=saved["id"]),
    ):
        with pytest.raises(Exception, match=PROTECTED):
            attempt()
    assert [(folder / name).read_bytes() for name in stores] == before, "nothing was written"
    cards = server.get_camera_cards(**ids)["camera_cards"]["cards"]
    assert [item["id"] for item in cards] == [card["id"]], "reading stays open"

    call("approve_low_poly_scene", **ids, approved=False)
    assert server.update_camera_card(**ids, card_id=card["id"], enabled=False)["card"]["enabled"] is False
    server.remove_low_poly_trajectory(**ids, entry_id=saved["id"])


def test_an_approval_waits_for_a_card_write_in_flight(tmp_path, monkeypatch):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    scene = create("espera")
    approval = threading.Thread(target=scene_catalog.approve, args=(server, "default", scene["scene_id"], scene["revision"]))
    original = CardStore.add

    def add(self, **kwargs):
        approval.start()
        approval.join(0.5)
        assert approval.is_alive(), "the approval waits for the write that already passed the check"
        return original(self, **kwargs)
    monkeypatch.setattr(CardStore, "add", add)
    server.add_camera_card(scene_id=scene["scene_id"], text="Último card", start=0, end=1)
    approval.join(30)
    approved = call("list_low_poly_scene_catalog")["scenes"][0]
    assert approved["approved_revision"] == scene["revision"]
