import asyncio
import json

import pytest

import scene_catalog
import server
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
