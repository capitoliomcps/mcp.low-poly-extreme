"""Cross-scene provenance using the actual capture script and both revision stores."""
import asyncio
import json

import pytest

import server


def invoke(name, **args):
    response = asyncio.run(server.mcp.call_tool(name, args))
    return response.structured_content or json.loads(response.content[0].text)


@pytest.mark.parametrize("compact", ["0", "1"])
def test_changed_origin_never_updates_a_saved_cut(tmp_path, monkeypatch, compact):
    monkeypatch.setenv("LOW_POLY_WORKSPACE_DIR", str(tmp_path))
    monkeypatch.setenv("LOW_POLY_COMPACT_HISTORY", compact)
    original = invoke("create_low_poly_scene", scene={
        "name": "base", "insertion_appearance": "color",
        "animation": {"frames": 120, "fps": 24, "speed_windows": [{"start": 0, "end": 5, "rate": .5}]},
        "objects": [{"kind": "cube", "id": "a", "color": "#226699",
                     "keyframes": [{"frame": 61, "location": [6, 0, 0]}]}],
    })
    ids = dict(scene_id=original["scene_id"], base_revision=original["revision"])
    cut = invoke("continue_low_poly_scene", **ids, frame=101, timeline="scene", mode="motion")
    assert cut["summary"]["source_frame"] == 51
    assert cut["summary"]["frames"] == 20

    def entry():
        catalog = invoke("list_low_poly_scene_catalog", project="default")
        return next(item for item in catalog["scenes"] if item["scene_id"] == cut["scene_id"])

    assert entry()["origin_status"] == "current"
    invoke("revise_low_poly_scene", **ids, changes={"sky_color": "#335577"})
    after = entry()
    assert after["origin_status"] == "changed"
    assert after["origin"]["revision"] == original["revision"]
    assert after["head_revision"] == cut["revision"]
    saved = server.get_low_poly_scene(cut["scene_id"], cut["revision"])["scene"]
    assert saved["objects"][0]["location"] == pytest.approx([5, 0, 0])

    audit = invoke("audit_low_poly_continuity", scene_id=cut["scene_id"])
    assert audit["source_changed"] and not audit["changed_objects"]
    invoke("revise_low_poly_scene", scene_id=cut["scene_id"], base_revision=cut["revision"],
           upsert_objects=[{"id":"a","color":"#993300"}])
    assert invoke("audit_low_poly_continuity", scene_id=cut["scene_id"])["changed_objects"] == {"a":["color"]}
    empty = invoke("continue_low_poly_scene", **ids, frame=101, object_ids=[])
    assert not server.get_low_poly_scene(empty["scene_id"], empty["revision"])["scene"]["objects"]
