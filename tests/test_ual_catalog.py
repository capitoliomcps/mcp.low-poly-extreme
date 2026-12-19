"""The offline index is metadata, never an extension of actor.motion."""
from collections import Counter
from base64 import b64decode
import json
from pathlib import Path
import runpy

import pytest
import server
from scene_spec import SceneObject, SceneSpec, UNIVERSAL_MOTIONS
from scripts import ual_catalog, ual_pilot

ROOT = Path(__file__).resolve().parents[1]
INDEXER = runpy.run_path(str(ROOT / "scripts/index-ual.py"))
INDEX = json.loads(ual_catalog.INDEX.read_text(encoding="utf-8"))
query = server.list_low_poly_character_motions


def test_one_entry_per_acting_identity_and_separate_technical_poses():
    entries = INDEX["entries"]
    raw = entries + INDEX["technical"]
    assert Counter(e["library"] for e in raw) == {"ual1": 120, "ual2": 43}
    assert Counter(e["library"] for e in entries) == {"ual1": 119, "ual2": 42}
    assert len({e["id"] for e in raw}) == 163
    assert Counter(e["kind"] for e in entries) == {"action": 92, "cycle": 66, "aim_pose": 3}
    assert Counter(e["state"] for e in entries) == {"packaged": 28, "cataloged": 133}
    assert Counter(e["batch"] for e in entries) == {1: 37, 2: 44, 3: 45, 4: 35}
    assert Counter(e["batch"] for e in entries if e["state"] == "cataloged") == {1: 21, 2: 37, 3: 40, 4: 35}
    assert len({s for e in entries for s in e["rehearsals"]}) == 26
    assert all(e["rehearsals"] for e in entries)
    assert sum(len(e["rehearsals"]) for e in entries) > 161
    assert {e["name"] for e in INDEX["technical"]} == {"A_TPose"}
    assert ual_catalog.discover(library="all")["items"] == entries

    # Only the filtered MCP response adds playback metadata to the static index.
    items = query(library="all")["items"]
    assert [{k: v for k, v in item.items() if k != "directed"} for item in items] == entries
    directed = {item["id"]: item["directed"] for item in items if "directed" in item}
    assert directed == {
        "ual1/Dance_Loop": dict(channel="upper_body", duration_s=1.0, repeat=["once", "loop"]),
        "ual1/Idle_Loop": dict(channel="upper_body", duration_s=2.5, repeat=["once", "loop"]),
        "ual2/Idle_No_Loop": dict(channel="upper_body", duration_s=2.5, repeat=["once"]),
        "ual2/Idle_Rail_Call": dict(channel="body", duration_s=2.5, repeat=["once"]),
        "ual2/Idle_Rail_Loop": dict(channel="body", duration_s=2.5, repeat=["once", "loop"]),
        "ual2/Yes": dict(channel="upper_body", duration_s=2.5, repeat=["once"]),
    }
    assert all(type(spec["duration_s"]) is float for spec in directed.values())


def test_both_variants_provenance_and_embedded_channels():
    package, clips = INDEXER["read_clips"](INDEXER["ASSETS"], INDEXER["PACKAGE"])
    assert package == INDEX["package"]
    assert set(clips) == UNIVERSAL_MOTIONS
    pilot = INDEX["pilot"]
    manifest = ual_pilot.verified_pilot(INDEXER["ASSETS"], INDEX)
    assert pilot["distribution"] == manifest["distribution"] == "bundled"
    assert pilot["license"] == manifest["license"] == "CC0-1.0"
    info, extras = INDEXER["read_clips"](INDEXER["ASSETS"], (pilot["file"], pilot["expected_sha256"]))
    assert info["status"] == pilot["status"] == "verified"
    assert set(extras) == {"Idle_No_Loop", "Idle_Rail_Call", "Idle_Rail_Loop", "Yes"}
    assert not clips.keys() & extras.keys()
    ids = set()
    for e in INDEX["entries"] + INDEX["technical"]:
        assert e["hz"] == 30 and e["duration_s"] == pytest.approx((e["samples"] - 1) / 30, abs=1e-5)
        assert set(e["variants"]) == {"in_place", "rm"}
        for mode, variant in e["variants"].items():
            source = INDEX["sources"][e["library"]][mode]
            assert source["sha256"] == INDEXER["SOURCES"][e["library"]][mode][1]
            assert variant["id"] == f"{e['id']}:{mode}:{source['sha256']}"
            assert variant["source_status"] == "verified"
            assert len(bytes.fromhex(variant["channels_sha256"])) == 32
            ids.add(variant["id"])
        assert e["variants"]["in_place"]["channels_sha256"] == e["in_place_sha256"]
        assert e["variants"]["rm"]["state"] == "cataloged"
        if e["state"] == "packaged":
            embedded = (clips if e["library"] == "ual1" else extras)[e["name"]]
            assert e["in_place_sha256"] == embedded["channels_sha256"]
    assert len(ids) == 326


def test_only_legacy_names_are_scene_motions(monkeypatch):
    monkeypatch.setattr(server, "pro_motions", lambda: ["A_TPose", "BackFlip"])
    included = json.loads((ROOT / "web/assets/universal-motions.json").read_text())
    assert query() == {
        "included": included, "local_pro_available": True, "local_pro_count": 2,
        "local_pro_motions": ["A_TPose", "BackFlip"], "recommended_model": "universal_pro",
        "model_ids": ["universal_pro", "universal_female"],
        "note": "motion aceita os clipes incluídos no produto; os demais clipes Pro podem ser selecionados no importador.",
    }
    for model in query()["model_ids"]:
        for name in included:
            actor = SceneObject(id="ator", kind="actor", actor={"model": model, "motion": name})
            assert actor.actor.motion == name
    for name in ("Yes", "ual2/Yes", "Idle_No_Loop", "Idle_Rail_Call", "Idle_Rail_Loop",
                 "A_TPose", "ual1/Walk_Loop", "Crouch_Bwd_R_Loop"):
        with pytest.raises(ValueError):
            SceneObject(id="ator", kind="actor", actor={"motion": name})


def test_filtered_queries_open_only_index(monkeypatch):
    opened = []
    original = Path.open

    def audit(path, *args, **kwargs):
        opened.append(path)
        assert path == ual_catalog.INDEX
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", audit)
    monkeypatch.setattr(server, "pro_motions", lambda: pytest.fail("legacy GLB discovery"))
    result = query(library=2, family="balcao e apoio", gesture="GRADE", body="universal_female", state="packaged")
    assert {e["name"] for e in result["items"]} == {"Idle_Rail_Call", "Idle_Rail_Loop"}
    for e in result["items"]:
        assert e["models"] == {"universal_female": {"validated_contexts": [], "supports": None, "accents": None}}
    assert result["pilot_status"] == "verified"
    assert query(state="packaged")["total"] == 28
    assert query(library=1, state="packaged")["total"] == 24
    assert query(body="universal_pro", state="validated")["total"] == 0
    assert query(body="unknown")["total"] == 0
    assert query(library="ual2", gesture="Walk_Loop")["total"] == 0
    assert query(library="ual2", gesture="Idle_Loop")["total"] == 0
    assert query(gesture="Idle_Loop", state="review")["total"] == 0
    assert opened


def test_duplicate_name_and_qualified_variant_resolution():
    result = query(gesture="A_TPose")
    assert result["ambiguous"] and result["total"] == 2
    assert {e["id"] for e in result["items"]} == {"ual1/A_TPose", "ual2/A_TPose"}
    assert all(e["state"] == "technical" for e in result["items"])
    assert query(gesture="ual2/A_TPose")["total"] == 1
    assert query(gesture="ual2:Yes")["items"][0]["id"] == "ual2/Yes"
    assert not query(gesture="A_TPose", library="ual1")["ambiguous"]
    walk, = query(gesture="Walk_Loop")["items"]
    assert walk["id"] == "ual1/Walk_Loop" and walk["state"] == "packaged"
    rm = walk["variants"]["rm"]
    only, = query(gesture=rm["id"])["items"]
    assert only["variants"] == {"rm": rm} and only["state"] == "cataloged"
    assert not query(gesture=rm["id"] + "0")["items"]
    assert not query(gesture=rm["id"], state="packaged")["items"]


def test_review_and_isolation_are_independent_of_legacy_availability():
    assert {e["name"] for e in query(state="review")["items"]} == {
        "Walk_Formal_Loop", "Crawl_Fwd_Loop", "Spell_Double_Shoot_Loop", "Zombie_Idle_Loop"}
    assert query(gesture="Walk_Formal_Loop", state="packaged")["total"] == 1
    item, = query(state="isolated")["items"]
    assert item["id"] == "ual1/Crouch_Bwd_R_Loop" and item["planner"] == "isolated"
    assert item["samples"] == 73 and item["root_rm"]["max_step_m"] == 1.39064
    assert item["root_rm"]["jump_samples"] == [11, 12]
    assert item["study_only"] == {"start_s": 0.4, "end_exclusive_s": 2.4}
    poses = query(gesture="Pistol_Aim")["items"]
    assert len(poses) == 3 and all(e["kind"] == "aim_pose" for e in poses)


@pytest.mark.parametrize("status", ["missing", "hash_mismatch"])
def test_source_loss_never_promotes_or_substitutes_an_alias(tmp_path, monkeypatch, status):
    source = INDEXER["SOURCES"]["ual2"]["in_place"]
    if status == "hash_mismatch":
        path = tmp_path / source[0]
        path.parent.mkdir(parents=True)
        path.write_bytes(b"changed")
    info, clips = INDEXER["read_clips"](tmp_path, source)
    assert info["status"] == status and not clips
    catalog = json.loads(ual_catalog.INDEX.read_text())
    item = next(e for e in catalog["entries"] if e["name"] == "Yes")
    variant = INDEXER["reconcile"](item, "in_place", info, None)
    item["variants"]["in_place"] = variant
    path = tmp_path / "index.json"
    path.write_text(json.dumps(catalog))
    monkeypatch.setattr(ual_catalog, "INDEX", path)
    found, = query(gesture="Yes", state=status)["items"]
    assert found["id"] == "ual2/Yes" and found["state"] == "cataloged"
    assert variant["state"] == "cataloged" and variant["channels_sha256"] is None
    assert variant["id"] == "ual2/Yes:in_place:" + source[1]


def test_pilot_provider_and_distribution_guards(tmp_path, monkeypatch):
    assets = INDEXER["ASSETS"]
    payload = server.get_low_poly_universal_asset("pilot")
    assert len(payload.model_dump_json()) < 10 * 1024 * 1024
    assert b64decode(payload.structured_content["data_base64"]) == ual_pilot.read_pilot(assets)
    local = tmp_path / "web/assets"
    local.mkdir(parents=True)
    monkeypatch.setattr(server, "APP_DIR", tmp_path)
    (local / "ual-pilot.json").write_bytes((assets / "ual-pilot.json").read_bytes())
    with pytest.raises(server.Refusal, match="ual2"):
        server.get_low_poly_universal_asset("pilot")
    (local / INDEX["pilot"]["file"]).write_bytes(b"changed")
    with pytest.raises(ValueError, match="SHA-256"):
        server.get_low_poly_universal_asset("pilot")
    (local / "ual-pilot.json").write_text("{}")
    with pytest.raises(ValueError, match="autorização"):
        server.get_low_poly_universal_asset("pilot")
    assert INDEXER["pilot_clips"](tmp_path, local) == ({"status": "permission_unconfirmed"}, {})
    assert INDEXER["pilot_clips"](tmp_path, assets) == ({"status": "permission_unconfirmed"}, {})
    selector = runpy.run_path(str(ROOT / "scripts/select-universal-motions.py"))
    (tmp_path / "License.txt").write_text("unknown")
    with pytest.raises(ValueError, match="License.txt"):
        selector["pilot"](tmp_path, tmp_path.parent)
    with pytest.raises(ValueError, match="fora"):
        selector["pilot"](tmp_path, tmp_path)


def test_legacy_cache_never_reads_optional_package(monkeypatch):
    original = Path.read_bytes
    opened = []

    def audit(path):
        opened.append(path.name)
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", audit)
    scene = SceneSpec.model_validate_json((ROOT / "examples/manequim-pro.json").read_text())
    server.depth_engine_hash(scene)
    assert "universal-animation-1.glb" in opened and INDEX["pilot"]["file"] not in opened
    with pytest.raises(ValueError, match="clip"):
        SceneSpec.model_validate({**scene.model_dump(), "direction": {"version": "direction/1",
                                  "performances": [{"actor": "ator", "root": "trajectory", "clip": "ual2/Yes"}]}})


def test_inventory_digest_and_duplicate_key_are_checked(tmp_path):
    item = next(e for e in INDEX["entries"] if e["name"] == "Walk_Loop")
    clip = {k: item[k] for k in ("index", "samples", "duration_s")}
    clip["channels_sha256"] = "0" * 64
    variant = INDEXER["reconcile"](item, "in_place", INDEX["sources"]["ual1"]["in_place"], clip)
    assert variant["source_status"] == "hash_mismatch" and variant["state"] == "cataloged"
    path = tmp_path / "map.csv"
    path.write_text("Biblioteca;Clipe\n1;Walk_Loop\n1;Walk_Loop\n")
    with pytest.raises(ValueError, match="repetida"):
        INDEXER["read_csv"](path, "Biblioteca", "Clipe")


def test_incomplete_install_does_not_offer_missing_pilot(monkeypatch, tmp_path):
    assets = INDEXER["ASSETS"]
    for name in ("ual-catalog.json", "ual-pilot.json"):
        (tmp_path / name).write_bytes((assets / name).read_bytes())
    monkeypatch.setattr(ual_catalog, "INDEX", tmp_path / "ual-catalog.json")
    assert query(library=2, state="packaged")["total"] == 0
    assert query(library=2)["pilot_status"] == "missing"
    assert query(library=1, state="packaged")["total"] == 24
    (tmp_path / INDEX["pilot"]["file"]).symlink_to(assets / INDEX["pilot"]["file"])
    assert query(library=2)["pilot_status"] == "missing"
    assert not query(library=2, state="packaged")["items"]
